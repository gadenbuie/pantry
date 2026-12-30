<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import {
    LOCAL_ONLY_HOUSEHOLD_SYNC,
    describeHouseholdSyncStatus,
    isHouseholdSyncSnapshot,
    resolveHouseholdSyncRefresh,
    type HouseholdSyncService,
    type HouseholdSyncSnapshot
  } from '../lib/sync/status';
  import CreateSpaceFlow from './CreateSpaceFlow.svelte';
  import JoinSpaceFlow from './JoinSpaceFlow.svelte';
  import SeedChoiceDialog from './SeedChoiceDialog.svelte';
  import LeaveSyncSheet from './LeaveSyncSheet.svelte';
  import type { SeedSource } from '../lib/sync/seed';
  import type { SeedChoiceRole, SeedChoiceService } from '../lib/sync/seedChoice';
  import { countSeedSource } from '../lib/sync/seedChoice';
  import {
    parseSpaceUri,
    type CreatedSpace,
    type SpaceAgentLike,
    type SpaceService
  } from '../lib/atproto/space';
  import type { AuthSessionService } from '../lib/atproto/oauth.ts';
  import type { JoinApprovalCheck, JoinApprovalContext } from '../lib/atproto/invite.ts';
  import type { JsonDownloader, LeaveSyncService } from '../lib/sync/exitUi';

  /**
   * Injectable service/hook boundary. With no service or hooks this section is
   * inert local-only: it reads no network, launches no OAuth flow, and never
   * touches pantry data.
   */
  export let service: HouseholdSyncService | null = null;
  /** Direct snapshot for previews/tests or parent-owned state when no service is supplied. */
  export let snapshot: HouseholdSyncSnapshot | null = null;
  /** Opt-in connect/sign-in entry hook; defaults to `service.connect`. */
  export let onConnect: (() => void | Promise<void>) | null = null;
  /** Start the full-page AT Protocol OAuth sign-in for a handle or DID. */
  export let onSignIn: ((identifier: string) => void | Promise<void>) | null = null;
  /** Known account DID to prefill when re-authenticating. */
  export let signInAccountDid: string | null = null;
  /** Manual refresh hook; defaults to `service.refresh`. */
  export let onRefresh: (() => unknown | Promise<unknown>) | null = null;
  /** Injectable clock for deterministic last-sync text; defaults to now. */
  export let now: number | null = null;
  /**
   * Optional authority flow wiring (Space lifecycle service + signed-in agent).
   * Without both the setup trigger stays an inert placeholder and no Space calls happen.
   */
  export let spaceService: SpaceService | null = null;
  export let spaceAgent: SpaceAgentLike | null = null;
  export let spaceUri: string | null = null;
  export let spaceOnline: boolean | null = null;
  export let inviteBaseUrl: string | null = null;
  export let onSpaceCreated: ((space: CreatedSpace) => void | Promise<void>) | null = null;
  export let onMembersChanged: (() => void | Promise<void>) | null = null;
  /** Open state for the authority Space flow; bindable for parent-controlled mounts. */
  export let authorityOpen = false;
  /**
   * Optional member join wiring (injectable OAuth session boundary for sign-in
   * and a deep-link/manual invite). Without either the join trigger stays an
   * inert placeholder and no OAuth or Space calls happen.
   */
  export let authService: AuthSessionService | null = null;
  /** Resolves once launch OAuth callback/restore handling settles. */
  export let authReady: Promise<unknown> | null = null;
  /** Open state for the member join flow; bindable for parent-controlled mounts. */
  export let joinOpen = false;
  export let joinInviteHref: string | null = null;
  export let joinCheckApproval: JoinApprovalCheck | null = null;
  export let onJoinApproved: ((context: JoinApprovalContext) => void | Promise<void>) | null = null;
  /** Notifies the parent when the one-shot join flow closes/toggles off. */
  export let onJoinClosed: (() => void) | null = null;
  /**
   * Optional seed/merge choice wiring mounted after Space creation or join
   * approval. With no seedService/local items the dialog stays an inert
   * placeholder (or is skipped when there are no local items to move).
   */
  export let seedService: SeedChoiceService | null = null;
  export let seedLocalItems: SeedSource = [];
  export let seedOnline: boolean | null = null;
  export let seedOperationId: string | null = null;
  /** Open state for the seed/merge choice; bindable so Settings can reopen it. */
  export let seedOpen = false;
  /**
   * Optional leave/sign-out exit wiring (backup/own-records export and new-Space
   * re-seed service, plus a sign-out connector or auth session). Without any
   * wiring the leave trigger stays an inert placeholder and performs no work.
   */
  export let leaveService: LeaveSyncService | null = null;
  export let onSignOut: (() => void | Promise<void>) | null = null;
  export let leavePdsHost: string | null = null;
  export let leaveDownload: JsonDownloader | null = null;
  export let reseedOperationId: string | null = null;
  /** Open state for the leave/sign-out flow; bindable for parent-controlled mounts. */
  export let leaveOpen = false;

  let current: HouseholdSyncSnapshot = { ...LOCAL_ONLY_HOUSEHOLD_SYNC };
  let refreshing = false;
  let connecting = false;
  let connectError: string | null = null;
  let signInIdentifier = '';
  let signInError: string | null = null;
  let lastSignInPrefill: string | null = null;
  let mounted = false;
  let destroyed = false;
  let activeService: HouseholdSyncService | null = null;
  let unsubscribeService: (() => void) | null = null;
  let seedRole: SeedChoiceRole | null = null;
  let seedOfferedKey: string | null = null;
  $: canSetupSpace = Boolean(spaceService && spaceAgent);
  $: canJoin = Boolean(authService || joinInviteHref);
  $: joinLabel = joinOpen ? 'Hide household join' : 'Join a household Space';
  $: canSeed = Boolean(seedService);
  $: seedLabel = seedOpen ? 'Hide seed/merge choice' : 'Seed/merge local items';
  $: seedDialogRole = seedRole ?? inferSeedRole();
  $: if (!seedOpen && seedRole !== null) seedRole = null;
  $: canLeave = Boolean(leaveService || authService || onSignOut);
  $: leaveLabel = leaveOpen ? 'Hide leave or sign out' : 'Leave or sign out';
  $: setupLabel = authorityOpen
    ? 'Hide household Space setup'
    : spaceUri
      ? 'Manage household Space'
      : 'Create private household Space';

  let lastJoinInviteHref: string | null = null;
  $: if (joinInviteHref !== lastJoinInviteHref) {
    lastJoinInviteHref = joinInviteHref;
    if (joinInviteHref !== null) joinOpen = true;
  }

  $: if (!service && snapshot) current = snapshot;
  $: view = describeHouseholdSyncStatus(
    { ...current, busy: current.busy === true || refreshing },
    now ?? Date.now()
  );
  $: hasSignIn = typeof onSignIn === 'function';
  $: canConnect = hasSignIn || typeof onConnect === 'function' || typeof service?.connect === 'function';
  $: hasRefresh = typeof onRefresh === 'function' || typeof service?.refresh === 'function';
  $: knownSignInDid = signInAccountDid ?? view.accountDid ?? null;
  $: if (knownSignInDid && knownSignInDid !== lastSignInPrefill) {
    const previous = lastSignInPrefill;
    lastSignInPrefill = knownSignInDid;
    if (!signInIdentifier.trim() || signInIdentifier === previous) {
      signInIdentifier = knownSignInDid;
    }
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error && error.message ? error.message : 'Something went wrong.';
  }

  function detachService(): void {
    if (unsubscribeService) {
      const unsubscribe = unsubscribeService;
      unsubscribeService = null;
      unsubscribe();
    }
    activeService = null;
  }

  function attachService(next: HouseholdSyncService | null): void {
    if (next === activeService) return;
    detachService();
    if (destroyed) return;
    if (!next) {
      current = snapshot ? { ...snapshot } : { ...LOCAL_ONLY_HOUSEHOLD_SYNC };
      return;
    }
    activeService = next;
    if (typeof next.subscribe === 'function') {
      const unsubscribe = next.subscribe(() => {
        if (!destroyed && activeService === next) void reload(next);
      });
      if (typeof unsubscribe === 'function') unsubscribeService = unsubscribe;
    }
    void reload(next);
  }

  async function reload(
    target: HouseholdSyncService | null = service
  ): Promise<HouseholdSyncSnapshot | null> {
    if (!target) return null;
    try {
      const next = await target.load();
      const loaded = isHouseholdSyncSnapshot(next) ? next : null;
      if (!destroyed && activeService === target && loaded) current = loaded;
      return loaded;
    } catch (error) {
      if (!destroyed && activeService === target) {
        current = { ...current, errorKind: current.errorKind ?? 'unknown', error: errorMessage(error) };
      }
      return null;
    }
  }

  onMount(() => {
    mounted = true;
    attachService(service);
    return () => {
      destroyed = true;
      mounted = false;
      detachService();
    };
  });

  $: if (mounted && !destroyed && service !== activeService) {
    attachService(service);
  }

  async function handleRefresh() {
    if (refreshing || !hasRefresh) return;
    refreshing = true;
    try {
      let result: unknown = null;
      if (onRefresh) {
        result = await onRefresh();
      } else if (service?.refresh) {
        result = await service.refresh();
      }
      if (destroyed) return;
      const refreshed = isHouseholdSyncSnapshot(result) ? result : null;
      const loaded = refreshed ? null : await reload();
      if (destroyed) return;
      current = resolveHouseholdSyncRefresh(current, refreshed, loaded);
    } catch (error) {
      if (!destroyed) {
        current = { ...current, busy: false, errorKind: 'unknown', error: errorMessage(error) };
      }
    } finally {
      refreshing = false;
    }
  }

  async function handleConnect() {
    if (connecting) return;
    connecting = true;
    connectError = null;
    try {
      if (onConnect) await onConnect();
      else if (service?.connect) await service.connect();
      else return;
      if (!destroyed) await reload();
    } catch (error) {
      if (!destroyed) connectError = errorMessage(error);
    } finally {
      connecting = false;
    }
  }

  async function handleSignInSubmit() {
    if (connecting) return;
    signInError = null;
    connectError = null;
    const value = signInIdentifier.trim();
    if (!value) {
      signInError = 'Enter your AT Protocol handle or DID, like alice.bsky.social.';
      return;
    }
    if (value.length > 512 || /\s/.test(value)) {
      signInError = 'Enter an AT Protocol handle or DID without spaces.';
      return;
    }
    if (!hasSignIn || !onSignIn) {
      await handleConnect();
      return;
    }
    connecting = true;
    try {
      await onSignIn(value);
      if (!destroyed) await reload();
    } catch (error) {
      if (!destroyed) connectError = errorMessage(error);
    } finally {
      connecting = false;
    }
  }

  function inferSeedRole(): SeedChoiceRole {
    if (!spaceAgent || !spaceUri) return 'authority';
    try {
      return parseSpaceUri(spaceUri).authority === spaceAgent.did ? 'authority' : 'member';
    } catch {
      return 'authority';
    }
  }

  function offerSeedChoice(role: SeedChoiceRole, key: string): void {
    if (countSeedSource(seedLocalItems).items <= 0) return;
    if (key && seedOfferedKey === key) return;
    if (key) seedOfferedKey = key;
    seedRole = role;
    seedOpen = true;
  }

  function closeSeedChoice(): void {
    seedOpen = false;
    seedRole = null;
  }

  async function handleSpaceCreated(space: CreatedSpace): Promise<void> {
    if (onSpaceCreated) await onSpaceCreated(space);
    offerSeedChoice('authority', space?.uri ?? '');
  }

  async function handleJoinApproved(context: JoinApprovalContext): Promise<void> {
    const authorityReconnect = context?.did === context?.invite?.authority;
    if (onJoinApproved) await onJoinApproved(context);
    if (!authorityReconnect) {
      offerSeedChoice('member', `${context?.invite?.spaceUri ?? ''}|${context?.did ?? ''}`);
    }
  }

  async function handleLeft(): Promise<void> {
    if (service) await reload();
  }

  function setJoinOpen(open: boolean): void {
    if (!open && joinOpen && onJoinClosed) onJoinClosed();
    joinOpen = open;
  }
</script>

<section class="household-sync" aria-labelledby="household-sync-title">
  <div class="sync-head">
    <h3 id="household-sync-title">Household sync</h3>
    <span class="sync-badge {view.tone}">{view.badge}</span>
  </div>
  <p class="section-note">
    Optional shared pantry across household phones using AT Protocol. Local-only stays offline and needs no account.
  </p>

  {#if view.mode === 'shared'}
    <div class="sync-card" aria-live="polite">
      <div class="sync-summary">
        <div
          class="sync-icon"
          class:warn={view.tone === 'warn'}
          class:error={view.tone === 'error'}
          aria-hidden="true"
        >
          <Icon
            name={view.tone === 'error' ? 'alert' : view.tone === 'warn' ? 'clock' : 'check-circle'}
            size={21}
          />
        </div>
        <div class="sync-copy">
          <strong>{view.headline}</strong>
          <p>{view.detail}</p>
        </div>
      </div>

      <dl class="sync-details">
        <div>
          <dt>Account DID</dt>
          <dd class="mono">{view.accountDid ?? 'Not signed in'}</dd>
        </div>
        <div>
          <dt>Household Space</dt>
          <dd class="mono">{view.spaceUri ?? 'Not connected'}</dd>
        </div>
        <div>
          <dt>Last sync</dt>
          <dd>{view.lastSyncLabel}</dd>
        </div>
        <div>
          <dt>Waiting to sync</dt>
          <dd>{view.pendingLabel}</dd>
        </div>
        {#if view.hasFailedOutbox}
          <div>
            <dt>Needs attention</dt>
            <dd>{view.failedLabel}</dd>
          </div>
        {/if}
      </dl>

      {#if current.error && view.tone === 'error'}
        <p class="sync-error-detail">{current.error}</p>
      {/if}

      {#if view.showRefresh}
        <button
          type="button"
          class="secondary-btn full refresh-btn"
          on:click={handleRefresh}
          disabled={!view.canRefresh || refreshing || !hasRefresh}
        >
          <Icon name="refresh" size={18} />
          {refreshing || current.busy ? 'Refreshing…' : 'Refresh now'}
        </button>
      {/if}
    </div>
  {:else}
    <div class="local-card" aria-live="polite">
      <div
        class="sync-icon"
        class:warn={view.tone === 'warn'}
        class:error={view.tone === 'error'}
        aria-hidden="true"
      >
        <Icon
          name={view.tone === 'error'
            ? 'alert'
            : view.tone === 'warn'
              ? 'clock'
              : view.signedInNoSpace
                ? 'check-circle'
                : 'archive'}
          size={21}
        />
      </div>
      <div class="sync-copy">
        <strong>{view.headline}</strong>
        <p>{view.detail}</p>
      </div>
    </div>
  {/if}

  {#if (view.mode !== 'shared' && !view.signedInNoSpace) || view.needsSignIn}
    <div class="connect-block">
      {#if hasSignIn}
        <form class="connect-form" on:submit|preventDefault={handleSignInSubmit}>
          <label class="field-label" for="household-signin-identifier">Handle or DID</label>
          <input
            id="household-signin-identifier"
            class="text-input mono"
            type="text"
            inputmode="text"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            placeholder="alice.bsky.social"
            bind:value={signInIdentifier}
            disabled={connecting}
            aria-invalid={signInError ? 'true' : undefined}
            aria-describedby={signInError
              ? 'household-signin-help household-signin-error'
              : 'household-signin-help'}
          />
          <p id="household-signin-help" class="connect-note">
            Sign in with your own AT Protocol account (for example a Bluesky handle or DID). Sign-in
            opens your provider and returns to this Pantry address; only Pantry’s account and
            household Space permissions are requested. Local-only mode stays available if it fails.
          </p>
          {#if signInError}
            <p id="household-signin-error" class="connect-error" role="alert">{signInError}</p>
          {/if}
          <button
            type="submit"
            class="primary-btn full connect-btn"
            disabled={!canConnect || connecting}
            aria-label={connecting
              ? 'Connecting to household sync'
              : view.needsSignIn
                ? 'Sign in again for household sync'
                : 'Sign in for household sync'}
            aria-describedby={canConnect ? undefined : 'household-sync-unavailable'}
          >
            <Icon name="share" size={18} />
            {connecting
              ? 'Opening account sign-in…'
              : view.needsSignIn
                ? 'Sign in again'
                : 'Sign in'}
          </button>
        </form>
      {:else}
        <button
          type="button"
          class="primary-btn full connect-btn"
          on:click={handleConnect}
          disabled={!canConnect || connecting}
          aria-label={connecting
            ? 'Connecting to household sync'
            : view.needsSignIn
              ? 'Sign in again for household sync'
              : 'Connect account for household sync'}
          aria-describedby={canConnect ? undefined : 'household-sync-unavailable'}
        >
          <Icon name="share" size={18} />
          {connecting ? 'Connecting…' : view.needsSignIn ? 'Sign in again' : 'Connect account'}
        </button>
      {/if}
      {#if !canConnect}
        <p id="household-sync-unavailable" class="connect-note">
          Account sign-in and household setup aren’t connected on this device yet. Local-only mode is unchanged.
        </p>
      {/if}
      {#if connectError}
        <p class="connect-error" role="alert">
          Couldn’t connect: {connectError} Your local pantry is unchanged.
        </p>
      {/if}
    </div>
  {/if}

  <div class="space-setup-block">
    <button
      type="button"
      class="secondary-btn full space-setup-btn"
      on:click={() => (authorityOpen = !authorityOpen)}
      disabled={!canSetupSpace}
      aria-expanded={canSetupSpace ? authorityOpen : undefined}
      aria-controls={canSetupSpace && authorityOpen ? 'household-authority-flow' : undefined}
      aria-describedby={canSetupSpace ? undefined : 'household-space-unavailable'}
    >
      <Icon name="archive" size={18} />
      {setupLabel}
    </button>
    {#if !canSetupSpace}
      <p id="household-space-unavailable" class="space-setup-note">
        Household Space setup isn’t connected on this device yet. Local-only mode is unchanged.
      </p>
    {/if}
  </div>

  <div class="join-block">
    <button
      type="button"
      class="secondary-btn full join-btn"
      on:click={() => setJoinOpen(!joinOpen)}
      disabled={!canJoin}
      aria-expanded={canJoin ? joinOpen : undefined}
      aria-controls={canJoin && joinOpen ? 'household-join-flow' : undefined}
      aria-describedby={canJoin ? undefined : 'household-join-unavailable'}
    >
      <Icon name="share" size={18} />
      {joinLabel}
    </button>
    {#if !canJoin}
      <p id="household-join-unavailable" class="join-note">
        Joining a household Space isn’t connected on this device yet. Local-only mode is unchanged.
      </p>
    {/if}
  </div>

  <div class="seed-block">
    <button
      type="button"
      class="secondary-btn full seed-btn"
      on:click={() => (seedOpen = !seedOpen)}
      disabled={!canSeed}
      aria-expanded={canSeed ? seedOpen : undefined}
      aria-controls={canSeed && seedOpen ? 'household-seed-choice' : undefined}
      aria-describedby={canSeed ? undefined : 'household-seed-unavailable'}
    >
      <Icon name="archive" size={18} />
      {seedLabel}
    </button>
    {#if !canSeed}
      <p id="household-seed-unavailable" class="seed-note">
        Seed/merge choice isn’t connected on this device yet. Local-only mode is unchanged.
      </p>
    {/if}
  </div>

  <div class="leave-block">
    <button
      type="button"
      class="secondary-btn full leave-btn"
      on:click={() => (leaveOpen = !leaveOpen)}
      disabled={!canLeave}
      aria-expanded={canLeave ? leaveOpen : undefined}
      aria-controls={canLeave && leaveOpen ? 'household-leave-flow' : undefined}
      aria-describedby={canLeave ? undefined : 'household-leave-unavailable'}
    >
      <Icon name="archive" size={18} />
      {leaveLabel}
    </button>
    {#if !canLeave}
      <p id="household-leave-unavailable" class="leave-note">
        Leaving household sync isn’t connected on this device yet. Local-only mode is unchanged.
      </p>
    {/if}
  </div>

  <!-- Authority flow mount (4.1.2), join flow mount (4.1.3), seed/merge choice (4.1.4), and leave/exit mount (4.1.5). -->
  <div class="sync-flows" id={authorityOpen ? 'household-authority-flow' : undefined}>
    {#if authorityOpen}
      <CreateSpaceFlow
        {spaceService}
        agent={spaceAgent}
        {spaceUri}
        online={spaceOnline}
        baseUrl={inviteBaseUrl}
        onSpaceCreated={handleSpaceCreated}
        {onMembersChanged}
        onClose={() => (authorityOpen = false)}
      />
    {/if}
    {#if joinOpen}
      <div id="household-join-flow">
        <JoinSpaceFlow
          {authService}
          {authReady}
          {spaceService}
          inviteHref={joinInviteHref}
          baseUrl={inviteBaseUrl}
          online={spaceOnline}
          checkApproval={joinCheckApproval}
          onApproved={handleJoinApproved}
          onClose={() => setJoinOpen(false)}
        />
      </div>
    {/if}
    {#if seedOpen}
      <div
        class="seed-flow"
        id={canSeed && seedOpen ? 'household-seed-choice' : undefined}
      >
        {#key `${seedDialogRole}|${seedOfferedKey ?? ''}`}
          <SeedChoiceDialog
            role={seedDialogRole}
            localItems={seedLocalItems}
            service={seedService}
            online={seedOnline}
            operationId={seedOperationId}
            onClose={closeSeedChoice}
          />
        {/key}
      </div>
    {/if}
    {#if leaveOpen}
      <div id="household-leave-flow">
        <LeaveSyncSheet
          service={leaveService}
          {authService}
          {onSignOut}
          onLeft={handleLeft}
          onClose={() => (leaveOpen = false)}
          mode={view.mode}
          accountDid={view.accountDid}
          spaceUri={view.spaceUri ?? spaceUri}
          pdsHost={leavePdsHost}
          online={spaceOnline}
          download={leaveDownload}
          {reseedOperationId}
        />
      </div>
    {/if}
    <slot name="join" />
    <slot name="seed" />
    <slot name="leave" />
  </div>

  <div class="sync-privacy">
    <div class="privacy-icon" aria-hidden="true">
      <Icon name="archive" size={21} />
    </div>
    <div>
      <strong>Privacy and your PDS</strong>
      <p>
        Synced records — items, stock changes, and shopping picks — are stored in the household Space on
        each member’s own PDS (personal data server). The PDS host can read them; there is no end-to-end
        encryption in v1. Your household can choose which PDS provider to use.
      </p>
      <p>Local-only mode needs no account and keeps everything in this browser.</p>
    </div>
  </div>
</section>

<style>
  .household-sync { margin-top: 22px; }
  .sync-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 4px; }
  h3 { margin: 0; font-size: 0.92rem; color: var(--ink); }
  .sync-badge {
    font-size: 0.68rem;
    font-weight: 800;
    letter-spacing: 0.02em;
    padding: 4px 8px;
    border-radius: 999px;
    white-space: nowrap;
  }
  .sync-badge.local, .sync-badge.ok, .sync-badge.busy { background: #dceaf3; color: var(--petrol); }
  .sync-badge.warn { background: #fff2cf; color: #5c3b05; }
  .sync-badge.error { background: #fbe6e1; color: #9e3526; }
  .section-note { margin: 0 0 12px; color: var(--muted); font-size: 0.8rem; line-height: 1.4; }
  .sync-card, .local-card { background: #eef5f9; border: 0; border-radius: 16px; padding: 14px; }
  .sync-card { display: flex; flex-direction: column; gap: 12px; }
  .local-card { display: flex; align-items: flex-start; gap: 12px; }
  .sync-summary { display: flex; align-items: flex-start; gap: 12px; }
  .sync-icon {
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: #dceaf3;
    color: var(--petrol);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .sync-icon.warn { background: #f7e4b5; color: #75500c; }
  .sync-icon.error { background: #fbe1dc; color: #9e3526; }
  .sync-copy { min-width: 0; }
  .sync-copy strong { display: block; font-size: 0.92rem; color: var(--ink); }
  .sync-copy p { margin: 4px 0 0; font-size: 0.8rem; color: var(--muted); line-height: 1.45; overflow-wrap: anywhere; }
  .sync-details {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    background: #ffffff;
    border-radius: 12px;
    padding: 10px 12px;
  }
  .sync-details > div { display: flex; align-items: baseline; gap: 10px; font-size: 0.77rem; }
  .sync-details dt { width: 104px; flex-shrink: 0; color: var(--muted); }
  .sync-details dd { margin: 0; min-width: 0; color: var(--ink); overflow-wrap: anywhere; }
  .sync-details dd.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.73rem; }
  .refresh-btn { min-height: 48px; width: 100%; }
  .sync-error-detail { margin: 0; font-size: 0.78rem; line-height: 1.4; color: #9e3526; overflow-wrap: anywhere; }
  .connect-block { margin-top: 10px; }
  .connect-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
    background: #eef5f9;
    border-radius: 16px;
    padding: 14px;
  }
  .field-label {
    display: block;
    font-size: 0.8rem;
    font-weight: 650;
    color: var(--ink-soft);
  }
  .text-input {
    width: 100%;
    min-height: 48px;
    border: 0;
    border-radius: 13px;
    padding: 10px 13px;
    background: #ffffff;
    color: var(--ink);
    font-size: 1rem;
    appearance: none;
    -webkit-appearance: none;
    box-shadow: none;
    box-sizing: border-box;
  }
  .text-input:focus {
    outline: 2px solid var(--green);
    outline-offset: 2px;
  }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .connect-form .connect-note { margin: 0; }
  .connect-form .connect-error { margin: 0; }
  .connect-btn { min-height: 48px; }
  .connect-note, .connect-error { margin: 8px 2px 0; font-size: 0.78rem; line-height: 1.4; color: var(--muted); }
  .connect-error { color: #9e3526; }
  .space-setup-block { margin-top: 10px; }
  .space-setup-btn { min-height: 48px; width: 100%; }
  .space-setup-note { margin: 8px 2px 0; font-size: 0.78rem; line-height: 1.4; color: var(--muted); }
  .join-block { margin-top: 10px; }
  .join-btn { min-height: 48px; width: 100%; }
  .join-note { margin: 8px 2px 0; font-size: 0.78rem; line-height: 1.4; color: var(--muted); }
  .seed-block { margin-top: 10px; }
  .seed-btn { min-height: 48px; width: 100%; }
  .seed-note { margin: 8px 2px 0; font-size: 0.78rem; line-height: 1.4; color: var(--muted); }
  .leave-block { margin-top: 10px; }
  .leave-btn { min-height: 48px; width: 100%; }
  .leave-note { margin: 8px 2px 0; font-size: 0.78rem; line-height: 1.4; color: var(--muted); }
  .sync-flows { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
  .sync-flows:empty { display: none; }
  .sync-privacy {
    display: flex;
    gap: 12px;
    background: #eef5f9;
    border: 0;
    border-radius: 16px;
    padding: 14px;
    margin-top: 12px;
  }
  .privacy-icon {
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: #dceaf3;
    color: var(--petrol);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .sync-privacy strong { font-size: 0.92rem; color: var(--ink); }
  .sync-privacy p { margin: 4px 0 0; font-size: 0.8rem; color: var(--muted); line-height: 1.45; }
  @media (max-width: 360px) {
    .sync-details > div { flex-direction: column; gap: 1px; }
    .sync-details dt { width: auto; }
  }
</style>
