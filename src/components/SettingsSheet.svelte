<script lang="ts">
  import { activePantry, pantry, sanitizeData } from '../lib/store';
  import { scanQueue } from '../lib/scanQueue';
  import { activeShoppingList } from '../lib/shoppingList';
  import { APP_COMMIT, DATA_PROFILE } from '../lib/profile';
  import { describeSettingsCopy } from '../lib/settingsCopy.ts';
  import { toasts } from '../lib/toast';
  import Icon from './Icon.svelte';
  import Sheet from './Sheet.svelte';
  import HouseholdSyncSection from './HouseholdSyncSection.svelte';
  import type {
    HouseholdSyncMode,
    HouseholdSyncService,
    HouseholdSyncSnapshot
  } from '../lib/sync/status';
  import type {
    CreatedSpace,
    SpaceAgentLike,
    SpaceService
  } from '../lib/atproto/space';
  import type { AuthSessionService } from '../lib/atproto/oauth.ts';
  import type { JoinApprovalCheck, JoinApprovalContext } from '../lib/atproto/invite.ts';
  import type { SeedSource } from '../lib/sync/seed';
  import type { SeedChoiceService } from '../lib/sync/seedChoice';
  import type { JsonDownloader, LeaveSyncService } from '../lib/sync/exitUi';

  export let onClose: () => void;
  export let onOpenInsights: () => void = () => {};
  // Optional household sync wiring; absent props keep Settings inert local-only.
  export let syncMode: HouseholdSyncMode = 'local-only';
  export let syncService: HouseholdSyncService | null = null;
  export let syncSnapshot: HouseholdSyncSnapshot | null = null;
  export let onConnectSync: (() => void | Promise<void>) | null = null;
  export let onSignIn: ((identifier: string) => void | Promise<void>) | null = null;
  export let signInAccountDid: string | null = null;
  export let onRefreshSync: (() => unknown | Promise<unknown>) | null = null;
  // Optional authority Space flow wiring; absent props render the inert placeholder.
  export let spaceService: SpaceService | null = null;
  export let spaceAgent: SpaceAgentLike | null = null;
  export let spaceUri: string | null = null;
  export let spaceOnline: boolean | null = null;
  export let inviteBaseUrl: string | null = null;
  export let onSpaceCreated: ((space: CreatedSpace) => void | Promise<void>) | null = null;
  export let onMembersChanged: (() => void | Promise<void>) | null = null;
  // Optional member join flow wiring; absent props keep the join trigger inert.
  export let authService: AuthSessionService | null = null;
  export let authReady: Promise<unknown> | null = null;
  export let joinOpen = false;
  export let joinInviteHref: string | null = null;
  export let joinCheckApproval: JoinApprovalCheck | null = null;
  export let onJoinApproved: ((context: JoinApprovalContext) => void | Promise<void>) | null = null;
  export let onJoinClosed: (() => void) | null = null;
  // Optional seed/merge choice wiring; absent service leaves the dialog inert.
  export let seedService: SeedChoiceService | null = null;
  export let seedLocalItems: SeedSource | null = null;
  export let seedOnline: boolean | null = null;
  export let seedOperationId: string | null = null;
  export let seedOpen = false;
  // Optional leave/sign-out exit wiring; absent props keep the exit flow inert.
  export let leaveService: LeaveSyncService | null = null;
  export let onSignOut: (() => void | Promise<void>) | null = null;
  export let leavePdsHost: string | null = null;
  export let leaveDownload: JsonDownloader | null = null;
  export let reseedOperationId: string | null = null;
  export let leaveOpen = false;
  let importInput: HTMLInputElement;
  let confirmClear = false;
  $: sharedMode = syncMode === 'shared';
  $: origin = typeof window !== 'undefined' ? window.location.origin : '';
  $: copy = describeSettingsCopy({ sharedMode, dataProfile: DATA_PROFILE, origin, spaceUri });

  function exportData() {
    const snapshot = JSON.parse(JSON.stringify($activePantry));
    snapshot.exportedAt = new Date().toISOString();
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const date = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `pantry-${DATA_PROFILE}-backup-${date}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toasts.push({ text: 'Backup downloaded' }, 2400);
  }

  async function importData(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const parsed = sanitizeData(JSON.parse(await file.text()));
      if (!parsed) throw new Error('Invalid pantry file');
      await activePantry.importData(parsed);
      toasts.push(
        {
          text: copy.importSuccessTitle(parsed.items.length),
          ...(copy.importSuccessDetail ? { detail: copy.importSuccessDetail } : {})
        },
        sharedMode ? 4200 : 3000
      );
      onClose();
    } catch {
      toasts.push({ text: "Couldn't import that file", detail: 'Choose a Pantry JSON backup.' });
    } finally {
      input.value = '';
    }
  }

  async function loadDemo() {
    try {
      await activePantry.loadDemo();
      toasts.push({ text: 'Sample pantry loaded', detail: 'Clear it anytime in Settings.' });
      onClose();
    } catch {
      toasts.push({ text: 'Could not load sample pantry' }, 2600);
    }
  }

  async function clearAll() {
    try {
      await activePantry.replaceData({ version: 1, items: [], movements: [] });
      scanQueue.clear();
      await activeShoppingList.clear();
      toasts.push({ text: 'Pantry, scan queue, and shopping list cleared' });
      onClose();
    } catch {
      toasts.push({ text: 'Could not clear pantry data' }, 2600);
    }
  }
</script>

<Sheet title="Pantry settings" subtitle={copy.subtitle} onClose={onClose}>
  <button type="button" class="insights-entry" on:click={onOpenInsights}>
    <span class="insights-entry-icon"><Icon name="chart" size={20} /></span>
    <span class="insights-entry-copy">
      <strong>Usage & activity</strong>
      <small>Weekly pace, totals, and item history</small>
    </span>
    <Icon name="chevron-right" size={18} />
  </button>

  <div class="storage-card" class:dev={DATA_PROFILE === 'dev'}>
    <div class="storage-card-top">
      <strong>{DATA_PROFILE === 'dev' ? 'Development data' : 'Personal pantry data'}</strong>
      <span>{DATA_PROFILE === 'dev' ? 'DEV PROFILE' : 'PROD PROFILE'}</span>
    </div>
    <dl>
      <div><dt>Stored in</dt><dd>{copy.storedIn}</dd></div>
      <div><dt>Origin</dt><dd>{origin}</dd></div>
      <div><dt>App commit</dt><dd class="mono">{APP_COMMIT}</dd></div>
      {#if sharedMode && spaceUri}
        <div><dt>Space</dt><dd>{spaceUri}</dd></div>
      {/if}
      <div><dt>{copy.storageKeyLabel}</dt><dd>{copy.storageKeyValue}</dd></div>
    </dl>
    <p>{copy.storageNote}</p>
    {#if typeof window !== 'undefined' && window.location.protocol === 'https:' && (window.location.port === '8443' || window.location.port === '5174')}
      <a class="cert-link" href="/lan-root-ca.crt">Download local root certificate</a>
    {/if}
  </div>

  <div class="privacy-card">
    <div class="privacy-icon"><Icon name="archive" size={21} /></div>
    <div>
      <strong>{copy.privacyTitle}</strong>
      <p>{copy.privacyNote}</p>
    </div>
  </div>

  <HouseholdSyncSection
    service={syncService}
    snapshot={syncSnapshot}
    onConnect={onConnectSync}
    {onSignIn}
    {signInAccountDid}
    onRefresh={onRefreshSync}
    {spaceService}
    {spaceAgent}
    {spaceUri}
    {spaceOnline}
    {inviteBaseUrl}
    {onSpaceCreated}
    {onMembersChanged}
    {authService}
    {authReady}
    bind:joinOpen
    {joinInviteHref}
    {joinCheckApproval}
    {onJoinApproved}
    {onJoinClosed}
    {seedService}
    seedLocalItems={seedLocalItems ?? $pantry}
    {seedOnline}
    {seedOperationId}
    bind:seedOpen
    {leaveService}
    {onSignOut}
    {leavePdsHost}
    {leaveDownload}
    {reseedOperationId}
    bind:leaveOpen
  />

  <h3>Backup & restore</h3>
  <p class="section-note">{copy.backupNote}</p>
  <div class="button-stack">
    <button type="button" class="setting-action" on:click={exportData}>
      <Icon name="download" size={20} />
      <span><strong>Export backup</strong><small>{copy.exportDetail}</small></span>
      <Icon name="chevron-right" size={18} />
    </button>
    <button type="button" class="setting-action" on:click={() => importInput.click()}>
      <Icon name="upload" size={20} />
      <span><strong>{copy.importLabel}</strong><small>{copy.importDetail}</small></span>
      <Icon name="chevron-right" size={18} />
    </button>
    <input bind:this={importInput} type="file" accept="application/json,.json" on:change={importData} hidden />
  </div>

  {#if !sharedMode}
    <h3 class="spaced">Try or reset</h3>
    <div class="button-stack">
      {#if $activePantry.items.length === 0}
        <button type="button" class="setting-action" on:click={() => void loadDemo()}>
          <Icon name="sparkles" size={20} />
          <span><strong>Load sample pantry</strong><small>Explore the app with realistic example data</small></span>
          <Icon name="chevron-right" size={18} />
        </button>
      {/if}
      {#if confirmClear}
        <div class="clear-confirm">
          <strong>Clear pantry data and pending scans?</strong>
          <span>This cannot be undone unless you have a backup.</span>
          <div>
            <button type="button" class="secondary-btn small" on:click={() => (confirmClear = false)}>Cancel</button>
            <button type="button" class="danger-btn small" on:click={() => void clearAll()}>Clear everything</button>
          </div>
        </div>
      {:else if $activePantry.items.length > 0 || $scanQueue.items.length > 0}
        <button type="button" class="setting-action danger-action" on:click={() => (confirmClear = true)}>
          <Icon name="trash" size={20} />
          <span><strong>Clear {DATA_PROFILE === 'dev' ? 'development' : 'personal'} pantry data</strong><small>Clears stock, history, and pending scans on this origin</small></span>
        </button>
      {/if}
    </div>
  {/if}

  <p class="footer-note">Product data © Open Food Facts contributors and sibling Open* Facts projects (ODbL). Product images © their respective owners (CC BY-SA). Not affiliated with any brand.</p>
</Sheet>

<style>
  .insights-entry { width: 100%; display: flex; align-items: center; gap: 12px; border: 0; background: #e6f0f5; color: var(--ink); border-radius: 16px; padding: 13px 14px; font: inherit; cursor: pointer; text-align: left; margin-bottom: 16px; min-height: 64px; }
  .insights-entry:hover { background: #dceaf3; }
  .insights-entry-icon { width: 38px; height: 38px; border-radius: 11px; background: #fff; color: var(--petrol); display: grid; place-items: center; flex-shrink: 0; }
  .insights-entry-copy { flex: 1; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .insights-entry-copy strong { font-size: 0.93rem; font-weight: 750; color: var(--ink); }
  .insights-entry-copy small { font-size: 0.77rem; color: var(--muted); line-height: 1.35; }
  .insights-entry > :last-child { color: var(--petrol); flex-shrink: 0; }
  .storage-card { background: #eef5f9; border: 0; border-radius: 16px; padding: 14px; margin-bottom: 12px; }
  .storage-card.dev { background: #fff7e4; border-color: #f0dfb6; }
  .storage-card-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .storage-card-top strong { font-size: 0.93rem; }
  .storage-card-top span { font-size: 0.65rem; font-weight: 800; letter-spacing: 0.08em; padding: 4px 7px; border-radius: 7px; background: #dceaf3; color: var(--petrol); }
  .storage-card.dev .storage-card-top span { background: #f7e4b5; color: #75500c; }
  dl { margin: 10px 0; display: flex; flex-direction: column; gap: 5px; }
  dl > div { display: flex; gap: 10px; font-size: 0.77rem; }
  dt { width: 74px; flex-shrink: 0; color: var(--muted); }
  dd { margin: 0; color: var(--ink-soft); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.73rem; overflow-wrap: anywhere; }
  .storage-card p { margin: 0; font-size: 0.76rem; color: var(--muted); line-height: 1.45; }
  .cert-link { display: inline-block; margin-top: 10px; color: var(--green); font-size: 0.8rem; font-weight: 700; }
  .privacy-card { display: flex; gap: 12px; background: #eef5f9; border-radius: 16px; padding: 14px; }
  .privacy-icon { width: 40px; height: 40px; border-radius: 12px; background: #dceaf3; color: var(--petrol); display: grid; place-items: center; flex-shrink: 0; }
  .privacy-card strong { font-size: 0.92rem; }
  .privacy-card p { margin: 4px 0 0; font-size: 0.8rem; color: var(--muted); line-height: 1.45; }
  h3 { margin: 22px 0 4px; font-size: 0.92rem; }
  h3.spaced { margin-top: 26px; }
  .section-note { margin: 0 0 10px; color: var(--muted); font-size: 0.8rem; line-height: 1.4; }
  .button-stack { display: flex; flex-direction: column; gap: 8px; }
  .setting-action { width: 100%; display: flex; align-items: center; gap: 12px; border: 0; background: #f0f5f8; border-radius: 14px; padding: 12px 14px; color: var(--ink); font: inherit; cursor: pointer; text-align: left; min-height: 62px; }
  .setting-action > :first-child { color: var(--green); flex-shrink: 0; }
  .setting-action span { flex: 1; display: flex; flex-direction: column; gap: 2px; }
  .setting-action strong { font-size: 0.9rem; }
  .setting-action small { font-size: 0.76rem; color: var(--muted); }
  .setting-action > :last-child:not(:first-child) { color: #a5ada7; }
  .danger-action strong, .danger-action > :first-child { color: var(--danger); }
  .clear-confirm { background: #fff0ed; border-radius: 14px; padding: 14px; display: flex; flex-direction: column; gap: 5px; }
  .clear-confirm strong { font-size: 0.9rem; }
  .clear-confirm span { font-size: 0.78rem; color: var(--muted); }
  .clear-confirm > div { display: flex; gap: 8px; margin-top: 8px; }
  .small { min-height: 38px; padding: 7px 13px; font-size: 0.84rem; }
  .footer-note { text-align: center; font-size: 0.72rem; color: var(--muted); margin: 24px 0 4px; }
</style>
