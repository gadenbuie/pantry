<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import type { AuthSessionService } from '../lib/atproto/oauth.ts';
  import {
    createReSeedOperationId,
    describeLeaveSync,
    describeLeaveSyncError,
    describeReSeedSuccess,
    downloadJsonFile,
    leaveSyncActionState,
    prepareFoldedBackupDownload,
    prepareOwnRecordsDownload,
    type JsonDownloader,
    type LeaveSyncAction,
    type LeaveSyncErrorView,
    type LeaveSyncMode,
    type LeaveSyncService,
    type PreparedDownload,
    type ReSeedSuccessView
  } from '../lib/sync/exitUi';

  /**
   * Leave/sign-out and exit flow. Export and re-seed work goes through the
   * injectable `service`; sign-out goes through an injectable `onSignOut`
   * connector or `authService.signOut()`. With none supplied the component
   * renders an inert placeholder and never touches storage or the network.
   */
  export let service: LeaveSyncService | null = null;
  export let authService: AuthSessionService | null = null;
  export let onSignOut: (() => void | Promise<void>) | null = null;
  /** Optional hook called after sign-out/leave succeeds (e.g. parent status refresh). */
  export let onLeft: (() => void | Promise<void>) | null = null;
  export let onClose: (() => void) | null = null;
  /** Current household sync mode; defaults to shared when a session is mounted. */
  export let mode: LeaveSyncMode = 'shared';
  export let accountDid: string | null = null;
  export let spaceUri: string | null = null;
  export let pdsHost: string | null = null;
  /** Explicit connectivity flag; when null the component tracks browser online state. */
  export let online: boolean | null = null;
  /** Injectable downloader for tests/previews; defaults to the guarded browser helper. */
  export let download: JsonDownloader | null = null;
  /** Optional stable re-seed operation id override (reused on retry). */
  export let reseedOperationId: string | null = null;

  let destroyed = false;
  let browserOnline = true;
  let busyAction: LeaveSyncAction | null = null;
  let confirmLeave = false;
  let left = false;
  let status: { headline: string; detail: string; warning: string | null } | null = null;
  let errorView: LeaveSyncErrorView | null = null;
  let reSeedSuccess: ReSeedSuccessView | null = null;
  let runOperationId = reseedOperationId ?? createReSeedOperationId();
  let lastPropOperationId = reseedOperationId;

  $: if (reseedOperationId !== lastPropOperationId) {
    lastPropOperationId = reseedOperationId;
    if (reseedOperationId) runOperationId = reseedOperationId;
  }
  $: wired = Boolean(service || authService || onSignOut);
  $: hasService = Boolean(service);
  $: hasSignOut = Boolean(onSignOut || authService);
  $: currentDid = left ? null : accountDid ?? authService?.activeDid ?? null;
  $: signedIn = Boolean(currentDid);
  let effectiveMode: LeaveSyncMode = mode;
  $: effectiveMode = left ? 'local-only' : mode;
  $: effectiveOnline = online === null ? browserOnline : online !== false;
  $: view = describeLeaveSync({
    mode: effectiveMode,
    accountDid: currentDid,
    spaceUri,
    pdsHost,
    signedIn,
    hasSignOut
  });
  $: actions = leaveSyncActionState({
    hasService,
    hasSignOut,
    signedIn,
    mode: effectiveMode,
    busy: busyAction !== null
  });

  onMount(() => {
    browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const handleOnline = () => {
      browserOnline = true;
    };
    const handleOffline = () => {
      browserOnline = false;
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);
    }
    return () => {
      destroyed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      }
    };
  });

  function saveDownload(prepared: PreparedDownload): boolean {
    if (download) {
      try {
        return download(prepared.filename, prepared.json) === true;
      } catch {
        return false;
      }
    }
    return downloadJsonFile(prepared.filename, prepared.json);
  }

  function closeOrReset(): void {
    if (onClose) {
      onClose();
      return;
    }
    confirmLeave = false;
    errorView = null;
    status = null;
    reSeedSuccess = null;
  }

  async function handleBackup(): Promise<void> {
    if (!service || busyAction) return;
    busyAction = 'backup';
    errorView = null;
    status = null;
    reSeedSuccess = null;
    try {
      const backup = await service.exportFoldedBackup();
      if (destroyed) return;
      const prepared = prepareFoldedBackupDownload(backup);
      if (!prepared) {
        errorView = describeLeaveSyncError('backup', { code: 'invalid-input' }, { online: effectiveOnline });
        return;
      }
      if (!saveDownload(prepared)) {
        errorView = describeLeaveSyncError('backup', { code: 'unavailable' }, { online: effectiveOnline });
        return;
      }
      if (destroyed) return;
      status = { headline: prepared.summary, detail: prepared.filename, warning: prepared.warning };
    } catch (error) {
      if (!destroyed) errorView = describeLeaveSyncError('backup', error, { online: effectiveOnline });
    } finally {
      busyAction = null;
    }
  }

  async function handleOwnRecords(): Promise<void> {
    if (!service || busyAction) return;
    busyAction = 'own-records';
    errorView = null;
    status = null;
    reSeedSuccess = null;
    try {
      const backup = await service.exportOwnRecords();
      if (destroyed) return;
      const prepared = prepareOwnRecordsDownload(backup);
      if (!prepared) {
        errorView = describeLeaveSyncError('own-records', { code: 'invalid-input' }, { online: effectiveOnline });
        return;
      }
      if (!saveDownload(prepared)) {
        errorView = describeLeaveSyncError('own-records', { code: 'unavailable' }, { online: effectiveOnline });
        return;
      }
      if (destroyed) return;
      status = { headline: prepared.summary, detail: prepared.filename, warning: prepared.warning };
    } catch (error) {
      if (!destroyed) {
        errorView = describeLeaveSyncError('own-records', error, { online: effectiveOnline });
      }
    } finally {
      busyAction = null;
    }
  }

  function handleRequestLeave(): void {
    if (!actions.canRequestLeave || busyAction) return;
    confirmLeave = true;
    errorView = null;
    status = null;
    reSeedSuccess = null;
  }

  function handleCancelLeave(): void {
    if (busyAction) return;
    confirmLeave = false;
  }

  async function handleConfirmLeave(): Promise<void> {
    if (busyAction || confirmLeave === false) return;
    const run = onSignOut ?? (authService ? () => authService.signOut() : null);
    if (!run) {
      errorView = describeLeaveSyncError('leave', { code: 'unavailable' }, { online: effectiveOnline });
      return;
    }
    busyAction = 'leave';
    errorView = null;
    status = null;
    reSeedSuccess = null;
    try {
      await run();
      if (destroyed) return;
      left = true;
      confirmLeave = false;
      status = { headline: view.leftHeadline, detail: view.leftDetail, warning: null };
      if (onLeft) {
        try {
          await onLeft();
        } catch {
          // Parent refresh failures never turn a completed sign-out into an error trap.
        }
      }
    } catch (error) {
      if (!destroyed) errorView = describeLeaveSyncError('leave', error, { online: effectiveOnline });
    } finally {
      busyAction = null;
    }
  }

  async function handleReSeed(): Promise<void> {
    if (!service || busyAction) return;
    busyAction = 'reseed';
    errorView = null;
    status = null;
    reSeedSuccess = null;
    try {
      const result = await service.reSeedNewSpace({ operationId: runOperationId });
      if (destroyed) return;
      if (!result || typeof result !== 'object') {
        errorView = describeLeaveSyncError('reseed', null, { online: effectiveOnline });
        return;
      }
      if (!result.ok) {
        errorView = describeLeaveSyncError('reseed', result.error, { online: effectiveOnline });
        return;
      }
      reSeedSuccess = describeReSeedSuccess(result.value);
    } catch (error) {
      if (!destroyed) errorView = describeLeaveSyncError('reseed', error, { online: effectiveOnline });
    } finally {
      busyAction = null;
    }
  }
</script>

<section
  class="leave-sync"
  aria-labelledby="leave-sync-title"
  aria-busy={busyAction ? 'true' : undefined}
>
  <div class="flow-head">
    <div class="flow-heading">
      <h4 id="leave-sync-title">{view.title}</h4>
      <p class="flow-sub">{view.subtitle}</p>
    </div>
    {#if onClose}
      <button
        type="button"
        class="icon-btn subtle flow-close"
        aria-label="Close leave household sync"
        on:click={closeOrReset}
      >
        <Icon name="close" size={18} />
      </button>
    {/if}
  </div>

  {#if !wired}
    <div class="flow-card placeholder-card">
      <div class="placeholder-icon" aria-hidden="true"><Icon name="archive" size={20} /></div>
      <div>
        <strong>Leaving household sync isn’t connected on this device yet</strong>
        <p>
          Exporting a backup, signing out, and re-seeding a new Space need household sync connections.
          Your local pantry is unchanged and local-only mode still works.
        </p>
      </div>
    </div>
  {:else}
    <div class="flow-card summary-card">
      <div class="card-lead-row">
        <div class="status-icon" aria-hidden="true"><Icon name="archive" size={20} /></div>
        <div>
          <p class="card-lead">
            <strong>{left ? view.leftHeadline : 'Local-only continues after leaving'}</strong>
          </p>
          <p class="card-note">{view.localNote}</p>
        </div>
      </div>
      {#if currentDid || spaceUri || pdsHost}
        <dl class="exit-details">
          {#if currentDid}
            <div>
              <dt>Account DID</dt>
              <dd class="mono">{currentDid}</dd>
            </div>
          {/if}
          {#if spaceUri}
            <div>
              <dt>Household Space</dt>
              <dd class="mono">{spaceUri}</dd>
            </div>
          {/if}
          {#if pdsHost}
            <div>
              <dt>PDS host</dt>
              <dd class="mono">{pdsHost}</dd>
            </div>
          {/if}
        </dl>
      {/if}
      <p class="card-note"><strong>Privacy and your PDS:</strong> {view.pdsNote}</p>
      <p class="card-note"><strong>If the Space becomes unavailable:</strong> {view.recoveryNote}</p>
    </div>

    {#if errorView}
      <p class="flow-error error-card" role="alert">{errorView.message}</p>
    {/if}

    {#if status}
      <div class="flow-card status-card" role="status" aria-live="polite">
        <div class="card-lead-row">
          <div class="status-icon ok" aria-hidden="true"><Icon name="check-circle" size={20} /></div>
          <div>
            <p class="card-lead"><strong>{status.headline}</strong></p>
            <p class="card-note">{status.detail}</p>
            {#if status.warning}
              <p class="status-warn">{status.warning}</p>
            {/if}
          </div>
        </div>
      </div>
    {/if}

    {#if reSeedSuccess}
      <div class="flow-card status-card" role="status" aria-live="polite">
        <div class="card-lead-row">
          <div class="status-icon ok" aria-hidden="true"><Icon name="check-circle" size={20} /></div>
          <div>
            <p class="card-lead"><strong>{reSeedSuccess.headline}</strong></p>
            <p class="card-note">{reSeedSuccess.detail}</p>
          </div>
        </div>
        {#if reSeedSuccess.stats.length > 0}
          <ul class="result-stats" aria-label="Re-seed summary">
            {#each reSeedSuccess.stats as stat (stat)}
              <li>{stat}</li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}

    {#if effectiveOnline === false}
      <p class="flow-status warn" role="status">
        <Icon name="clock" size={16} />
        You’re offline. Backups and own-records exports still work from this device’s cached records;
        re-seeding a new Space may wait for a connection.
      </p>
    {/if}

    <div class="flow-card">
      <p class="card-lead"><strong>Download your copy first</strong></p>
      <p class="card-note">{view.backupNote}</p>
      <button
        type="button"
        class="secondary-btn full exit-action"
        on:click={handleBackup}
        disabled={!actions.canExportBackup}
        aria-describedby={hasService ? undefined : 'leave-exit-unavailable'}
      >
        <Icon name="download" size={18} />
        {busyAction === 'backup' ? 'Preparing household backup…' : 'Download household backup'}
      </button>
      <p class="card-note">{view.ownRecordsNote}</p>
      <button
        type="button"
        class="secondary-btn full exit-action"
        on:click={handleOwnRecords}
        disabled={!actions.canExportOwnRecords}
        aria-describedby={hasService ? undefined : 'leave-exit-unavailable'}
      >
        <Icon name="download" size={18} />
        {busyAction === 'own-records' ? 'Preparing own records…' : 'Download own records'}
      </button>
      {#if !hasService}
        <p id="leave-exit-unavailable" class="exit-note">
          Export actions aren’t connected on this device yet. Local-only mode is unchanged.
        </p>
      {/if}
    </div>

    <div class="flow-card">
      <p class="card-lead"><strong>Sign out and return to local-only</strong></p>
      <p class="card-note">{view.signOutNote}</p>
      {#if confirmLeave}
        <div class="confirm-card" role="group" aria-label="Confirm sign out and leave Space">
          <strong>{view.confirmTitle}</strong>
          <p>{view.confirmDetail}</p>
          <div class="flow-actions">
            <button
              type="button"
              class="secondary-btn"
              on:click={handleCancelLeave}
              disabled={busyAction !== null}
            >
              {view.cancelLabel}
            </button>
            <button
              type="button"
              class="danger-btn"
              on:click={handleConfirmLeave}
              disabled={busyAction !== null}
            >
              <Icon name="archive" size={18} />
              {busyAction === 'leave' ? 'Signing out…' : view.confirmLabel}
            </button>
          </div>
        </div>
      {:else}
        <button
          type="button"
          class="danger-btn full exit-action"
          on:click={handleRequestLeave}
          disabled={!actions.canRequestLeave}
        >
          <Icon name="archive" size={18} />
          {left ? view.leftHeadline : view.signOutLabel}
        </button>
      {/if}
      {#if actions.leaveNote}
        <p class="exit-note" role="status">{actions.leaveNote}</p>
      {/if}
    </div>

    <div class="flow-card">
      <p class="card-lead"><strong>Re-seed a new Space</strong></p>
      <p class="card-note">
        If the authority account leaves or the Space becomes unavailable, create a new Space and seed
        it from your current folded pantry view. Re-seeding writes only to the new Space; your local
        data and the old Space are left untouched.
      </p>
      <button
        type="button"
        class="secondary-btn full exit-action"
        on:click={handleReSeed}
        disabled={!actions.canReSeed}
      >
        <Icon name="refresh" size={18} />
        {busyAction === 'reseed' ? 'Re-seeding new Space…' : 'Re-seed a new Space'}
      </button>
    </div>
  {/if}
</section>

<style>
  .leave-sync {
    margin-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    color: var(--ink);
  }
  .flow-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
  }
  .flow-heading { min-width: 0; }
  h4 {
    margin: 0;
    font-size: 0.9rem;
    font-weight: 750;
    color: var(--ink);
  }
  .flow-sub {
    margin: 3px 0 0;
    font-size: 0.78rem;
    line-height: 1.4;
    color: var(--muted);
  }
  .flow-close {
    width: 44px;
    height: 44px;
    flex-shrink: 0;
  }
  .flow-card {
    background: #eef5f9;
    border: 0;
    border-radius: 16px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .placeholder-card { flex-direction: row; align-items: flex-start; gap: 12px; }
  .placeholder-card strong { display: block; font-size: 0.9rem; color: var(--ink); }
  .placeholder-card p { margin: 4px 0 0; font-size: 0.79rem; line-height: 1.45; color: var(--muted); }
  .placeholder-icon,
  .status-icon {
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: #dceaf3;
    color: var(--petrol);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .status-icon.ok { background: #dceaf3; color: var(--petrol); }
  .card-lead-row { display: flex; align-items: flex-start; gap: 12px; }
  .card-lead { margin: 0; font-size: 0.9rem; color: var(--ink); }
  .card-note { margin: 0; font-size: 0.79rem; line-height: 1.45; color: var(--muted); }
  .card-note strong { color: var(--ink-soft); }
  .exit-details {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    background: #ffffff;
    border-radius: 12px;
    padding: 10px 12px;
  }
  .exit-details > div { display: flex; align-items: baseline; gap: 10px; font-size: 0.77rem; }
  .exit-details dt { width: 104px; flex-shrink: 0; color: var(--muted); }
  .exit-details dd { margin: 0; min-width: 0; color: var(--ink); overflow-wrap: anywhere; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.73rem; }
  .exit-action { min-height: 48px; width: 100%; }
  .exit-note { margin: 0; font-size: 0.78rem; line-height: 1.4; color: var(--muted); }
  .confirm-card {
    background: #fff0ed;
    border: 0;
    border-radius: 14px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .confirm-card strong { font-size: 0.9rem; color: var(--ink); }
  .confirm-card p { margin: 0; font-size: 0.79rem; line-height: 1.45; color: var(--ink-soft); }
  .flow-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 6px;
  }
  .flow-actions > button { flex: 1 1 140px; min-height: 48px; }
  .flow-status {
    margin: 0;
    display: flex;
    align-items: flex-start;
    gap: 6px;
    font-size: 0.79rem;
    line-height: 1.4;
    color: var(--ink-soft);
  }
  .flow-status.warn {
    color: #5c3b05;
    background: #fff2cf;
    border-radius: 12px;
    padding: 9px 11px;
  }
  .flow-error {
    margin: 0;
    font-size: 0.79rem;
    line-height: 1.4;
    color: #9e3526;
  }
  .error-card {
    background: #fff0ed;
    border: 0;
    border-radius: 14px;
    padding: 12px 14px;
    color: #9e3526;
  }
  .status-card { background: #eef5f9; }
  .status-warn {
    margin: 6px 0 0;
    font-size: 0.77rem;
    line-height: 1.4;
    color: #5c3b05;
    background: #fff2cf;
    border-radius: 10px;
    padding: 8px 10px;
  }
  .result-stats {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .result-stats li {
    background: #ffffff;
    color: var(--petrol);
    border-radius: 999px;
    padding: 4px 9px;
    font-size: 0.72rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  @media (max-width: 360px) {
    .exit-details > div { flex-direction: column; gap: 1px; }
    .exit-details dt { width: auto; }
  }
</style>
