<script lang="ts">
  import { onMount } from 'svelte';
  import {
    closeSettingsUiState,
    consumeJoinInviteUiState,
    launchStartupInvite,
    openSettingsUiState,
    openStartupInviteUiState,
    setJoinOpenUiState,
    type StartupInviteUiState
  } from './lib/appStartup.ts';
  import { createAppWiring } from './lib/appWiring.ts';
  import { activePantry } from './lib/store';
  import { activeRepository } from './lib/repository/activeRepository';
  import {
    getAppLaunchAuth,
    isRetryableRestoreError,
    readSavedSignInIdentifier,
    restoreRetryDelayMs,
    startAppLaunchAuth,
    type LaunchAuthHandle,
    type LaunchAuthState
  } from './lib/atproto/init';
  import { createSpaceService, type CreatedSpace, type SpaceService } from './lib/atproto/space';
  import type { AuthSessionService } from './lib/atproto/oauth';
  import type { JoinApprovalContext } from './lib/atproto/invite';
  import type { ActiveRepositoryStatus } from './lib/repository/activeRepository';
  import {
    createAppHouseholdSyncService,
    createAppSyncTriggers,
    createSharedSyncRuntime,
    type AppSyncTriggers
  } from './lib/sync/appTriggers';
  import {
    formatLastSync,
    LOCAL_ONLY_HOUSEHOLD_SYNC,
    type HouseholdSyncService,
    type HouseholdSyncSnapshot
  } from './lib/sync/status';
  import { scanQueue } from './lib/scanQueue';
  import { classifyPullRefreshCycle, type PullRefreshOutcome } from './lib/pullToRefresh';
  import { toasts } from './lib/toast';
  import type { ScanMode } from './lib/types';
  import Icon from './components/Icon.svelte';
  import ItemSheet from './components/ItemSheet.svelte';
  import AdjustSheet from './components/AdjustSheet.svelte';
  import SettingsSheet from './components/SettingsSheet.svelte';
  import Sheet from './components/Sheet.svelte';
  import ToastHost from './components/ToastHost.svelte';
  import PantryView from './views/PantryView.svelte';
  import InsightsView from './views/InsightsView.svelte';
  import ScannerView from './views/ScannerView.svelte';

  let view: 'pantry' | 'insights' = 'pantry';
  let scanMode: ScanMode | null = null;
  let selectedItemId: string | null = null;
  let settingsOpen = false;
  let joinOpen = false;
  let joinInviteHref: string | null = null;
  let shopMenuOpen = false;
  let pickingShopping = false;
  let manualAdd: { open: boolean; name: string } = { open: false, name: '' };
  let manualKey = 0;

  let launchAuthHandle: LaunchAuthHandle | null = null;
  let launchAuthReady: Promise<unknown> | null = null;
  let authState: LaunchAuthState = {
    phase: 'local-only',
    source: null,
    session: null,
    error: null,
    did: null
  };
  let authService: AuthSessionService | null = null;
  let spaceService: SpaceService | null = null;
  let savedSignInIdentifier: string | null = null;
  let restoreRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let restoreRetryAttempt = 0;
  let syncStatus: ActiveRepositoryStatus = activeRepository.getStatus();
  let appSyncTriggers: AppSyncTriggers | null = null;
  let syncSnapshot: HouseholdSyncSnapshot = { ...LOCAL_ONLY_HOUSEHOLD_SYNC };

  let syncService: HouseholdSyncService = activeRepository.createSyncService();
  const seedService = activeRepository.seedService;
  const leaveService = activeRepository.createLeaveService({
    createNewSpace: async () => {
      ensureSettingsServices();
      if (!spaceService || !spaceAgent) {
        throw new Error('Sign in to your AT Protocol account before creating a new household Space.');
      }
      return await spaceService.createSpace(spaceAgent, {});
    }
  });

  $: sessionProfile = authState.phase === 'signed-in' ? authState.session : null;
  $: spaceAgent =
    sessionProfile && sessionProfile.hasPantryScope && authService
      ? {
          did: sessionProfile.did,
          fetchHandler: (path: `/${string}`, init: RequestInit) => authService!.fetch(path, init)
        }
      : null;
  $: sharedSpaceUri = syncStatus.mode === 'shared' ? syncStatus.spaceUri : null;
  $: sharedSeedService = syncStatus.mode === 'shared' ? seedService : null;
  $: sharedLeaveService = syncStatus.mode === 'shared' ? leaveService : null;
  $: signInAccountDid =
    syncStatus.accountDid ??
    syncSnapshot.accountDid ??
    authState.session?.did ??
    authState.did ??
    savedSignInIdentifier;

  function currentInviteUiState(): StartupInviteUiState {
    return { settingsOpen, joinOpen, joinInviteHref };
  }

  function applyInviteUiState(next: StartupInviteUiState): void {
    settingsOpen = next.settingsOpen;
    joinOpen = next.joinOpen;
    joinInviteHref = next.joinInviteHref;
  }

  function closeSettings(): void {
    applyInviteUiState(closeSettingsUiState(currentInviteUiState()));
  }

  function handleJoinClosed(): void {
    applyInviteUiState(setJoinOpenUiState(currentInviteUiState(), false));
  }

  function clearRestoreRetry(): void {
    if (restoreRetryTimer !== null) {
      clearTimeout(restoreRetryTimer);
      restoreRetryTimer = null;
    }
  }

  function scheduleRestoreRetry(state: LaunchAuthState): void {
    if (
      state.phase === 'failed' &&
      state.source === 'restore' &&
      isRetryableRestoreError(state.error)
    ) {
      if (restoreRetryTimer !== null) return;
      const delay = restoreRetryDelayMs(restoreRetryAttempt);
      if (delay === null) return;
      restoreRetryAttempt += 1;
      restoreRetryTimer = setTimeout(() => {
        restoreRetryTimer = null;
        void appWiring.retryFailedRestore();
      }, delay);
      return;
    }
    if (state.phase !== 'failed') restoreRetryAttempt = 0;
    if (state.phase !== 'initializing') clearRestoreRetry();
  }

  function retryRestoreNow(): void {
    const state = launchAuthHandle?.getState() ?? authState;
    if (
      state.phase !== 'failed' ||
      state.source !== 'restore' ||
      !isRetryableRestoreError(state.error)
    ) {
      return;
    }
    restoreRetryAttempt = 0;
    clearRestoreRetry();
    void appWiring.retryFailedRestore();
  }

  function ensureSettingsServices(): AuthSessionService {
    if (!authService) {
      const handle = launchAuthHandle ?? getAppLaunchAuth() ?? startAppLaunchAuth();
      launchAuthHandle = handle;
      authService = handle.getService();
    }
    if (!spaceService) spaceService = createSpaceService();
    return authService;
  }

  const appWiring = createAppWiring({
    repository: activeRepository,
    getLaunchAuthHandle: () => launchAuthHandle,
    getAuthService: () => authService,
    ensureAuthService: () => ensureSettingsServices(),
    getSyncSnapshot: () => syncSnapshot,
    getAuthState: () => authState,
    ensureSpaceService: () => {
      ensureSettingsServices();
      return spaceService;
    }
  });

  onMount(() => {
    const initialHref = typeof window !== 'undefined' ? window.location.href : null;
    const handle = getAppLaunchAuth() ?? startAppLaunchAuth();
    launchAuthHandle = handle;
    launchAuthReady = handle.ready;
    savedSignInIdentifier = readSavedSignInIdentifier();
    launchStartupInvite({
      locationHref: initialHref,
      handle,
      replaceUrl: (url) => {
        if (typeof window !== 'undefined') window.history.replaceState(null, '', url);
      },
      open: (plan) => {
        ensureSettingsServices();
        applyInviteUiState(openStartupInviteUiState(currentInviteUiState(), plan));
      }
    });
    appSyncTriggers = createAppSyncTriggers({
      repository: activeRepository,
      createRuntime: ({ scope, repository }) => {
        const store = activeRepository.getSharedStore();
        if (!store) return null;
        return createSharedSyncRuntime({
          scope,
          repository,
          store,
          auth: handle.getService()
        });
      }
    });
    syncService = createAppHouseholdSyncService({
      triggers: appSyncTriggers,
      connect: () => handleConnectSync()
    });
    syncSnapshot = appSyncTriggers.getSnapshot();
    const unsubscribeSnapshot = appSyncTriggers.subscribe((snapshot) => {
      syncSnapshot = snapshot;
    });
    const unsubscribeAuth = handle.subscribe((state) => {
      authState = state;
      scheduleRestoreRetry(state);
      void appWiring.applyAuthState(state);
    });
    const unsubscribeStatus = activeRepository.status.subscribe((status) => {
      syncStatus = status;
    });
    const handleOnline = () => {
      retryRestoreNow();
      void appWiring.reconnectHouseholdSpace();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') retryRestoreNow();
    };
    const handleForeground = () => {
      retryRestoreNow();
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('focus', handleForeground);
    window.addEventListener('pageshow', handleForeground);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('focus', handleForeground);
      window.removeEventListener('pageshow', handleForeground);
      document.removeEventListener('visibilitychange', handleVisibility);
      clearRestoreRetry();
      unsubscribeAuth();
      unsubscribeStatus();
      unsubscribeSnapshot();
      appSyncTriggers?.dispose();
      appSyncTriggers = null;
    };
  });

  async function handleRefreshSync(): Promise<HouseholdSyncSnapshot> {
    await appSyncTriggers?.refreshNow();
    return appSyncTriggers?.getSnapshot() ?? syncSnapshot;
  }

  async function handlePantryPullRefresh(): Promise<PullRefreshOutcome> {
    const triggers = appSyncTriggers;
    if (!triggers || triggers.mode !== 'shared') return 'inactive';
    return classifyPullRefreshCycle(await triggers.refreshNow());
  }

  function openSettings() {
    ensureSettingsServices();
    applyInviteUiState(openSettingsUiState(currentInviteUiState()));
  }

  function startScan(mode: ScanMode) {
    selectedItemId = null;
    closeSettings();
    shopMenuOpen = false;
    manualAdd = { open: false, name: '' };
    scanMode = mode;
  }

  function startShoppingPlan() {
    shopMenuOpen = false;
    if (view !== 'pantry') {
      view = 'pantry';
      window.scrollTo({ top: 0 });
    }
    pickingShopping = true;
  }

  function openManual(name = '') {
    manualKey += 1;
    manualAdd = { open: true, name };
  }

  async function loadDemo() {
    try {
      await activePantry.loadDemo();
      toasts.push({ text: 'Sample pantry loaded', detail: 'Clear it anytime from Settings.' }, 3500);
    } catch {
      toasts.push({
        text: 'Could not load sample pantry',
        detail: 'Sample data is only available in local-only mode right now.'
      });
    }
  }

  async function handleConnectSync() {
    await appWiring.connectSync();
  }

  async function handleSignInSync(identifier: string) {
    await appWiring.signIn(identifier);
  }

  async function handleSpaceCreated(space: CreatedSpace) {
    await appWiring.onSpaceCreated(space);
  }

  async function handleJoinApproved(context: JoinApprovalContext) {
    applyInviteUiState(consumeJoinInviteUiState(currentInviteUiState()));
    await appWiring.onJoinApproved(context);
  }

  async function handleSignOut() {
    await appWiring.signOut();
  }

  function handleManualSaved(text: string, detail: string | undefined, undoMovementId: string | undefined) {
    manualAdd = { open: false, name: '' };
    toasts.push({ text, detail, undoMovementId });
  }
</script>

<svelte:head>
  <title>Pantry · Scan & track</title>
</svelte:head>

<div class="app-shell">
  <aside class="side-nav" aria-label="Pantry and scan actions">
    <button type="button" class="side-brand" on:click={() => { view = 'pantry'; scanMode = null; }}>
      <img class="logo-badge" src="/icon.svg?v=3" alt="" width="42" height="42" />
      <span><strong>Pantry</strong><small>Scan & track</small></span>
    </button>

    <nav class="side-links" aria-label="Pantry">
      <button type="button" class:active={view === 'pantry'} aria-current={view === 'pantry' ? 'page' : undefined} on:click={() => { view = 'pantry'; scanMode = null; }}>
        <Icon name="home" size={20} /><span>My pantry</span>
      </button>
    </nav>

    <div class="side-links side-scan-links" role="group" aria-label="Pantry actions">
      <button type="button" class:active={scanMode === 'add'} on:click={() => startScan('add')}>
        <Icon name="plus" size={20} /><span>Put away</span>
        {#if $scanQueue.items.length > 0}<span class="rail-queue-badge">{$scanQueue.items.length}</span>{/if}
      </button>
      <button type="button" class:active={scanMode === 'use'} on:click={() => startScan('use')}>
        <Icon name="minus" size={20} /><span>Use an item</span>
      </button>
      <button type="button" class:active={shopMenuOpen} aria-haspopup="dialog" aria-expanded={shopMenuOpen} on:click={() => (shopMenuOpen = true)}>
        <Icon name="cart" size={20} /><span>Shop</span>
      </button>
    </div>

    <div class="side-bottom">
      <button type="button" class="side-settings" on:click={openSettings}>
        <Icon name="settings" size={19} /><span>Settings & backup</span>
      </button>
      <div class="local-card">
        <span class="status-dot-green"></span>
        {#if syncStatus.hydrating}
          <p><strong>Loading household pantry</strong><br />Reading cached items on this device</p>
        {:else if syncSnapshot.mode === 'shared'}
          {#if syncSnapshot.errorKind || syncSnapshot.error || (syncSnapshot.failedOutboxCount ?? 0) > 0}
            <p><strong>Household sync issue</strong><br />Changes stay queued · Works offline</p>
          {:else}
            <p><strong>Household sync on</strong><br />Saved offline · {formatLastSync(syncSnapshot.lastSyncAt)}</p>
          {/if}
        {:else if syncSnapshot.mode === 'signed-out'}
          <p><strong>Local-only fallback</strong><br />Works offline · Sign in to sync</p>
        {:else}
          <p><strong>Saved on this device</strong><br />Works offline · No account</p>
        {/if}
      </div>
    </div>
  </aside>

  <main class="main-area">
    {#if view === 'pantry'}
      <PantryView
        onStartScan={startScan}
        onManualAdd={openManual}
        onOpenItem={(id) => (selectedItemId = id)}
        onOpenSettings={openSettings}
        onLoadDemo={loadDemo}
        bind:pickMode={pickingShopping}
        signedIn={authState.phase === 'signed-in'}
        syncMode={syncStatus.mode}
        onPullRefresh={handlePantryPullRefresh}
      />
    {:else}
      <InsightsView
        onStartScan={() => startScan('use')}
        onBack={() => { view = 'pantry'; window.scrollTo({ top: 0 }); }}
      />
    {/if}
  </main>

  {#if view === 'pantry' && !pickingShopping}
    <div class="scan-dock" role="group" aria-label="Pantry actions">
      <button type="button" class="dock-btn dock-add" aria-label={$scanQueue.items.length > 0 ? `Put away — ${$scanQueue.items.length} queued products to review` : 'Put away — scan items to add'} on:click={() => startScan('add')}>
        {#if $scanQueue.items.length > 0}<span class="dock-queue-badge">{$scanQueue.items.length}</span>{/if}
        <span class="dock-medallion"><Icon name="plus" size={19} strokeWidth={2.6} /></span>
        <span class="dock-label">Put away</span>
      </button>
      <button type="button" class="dock-btn dock-use" aria-label="Use an item — scan as you take it out" on:click={() => startScan('use')}>
        <span class="dock-medallion"><Icon name="minus" size={19} strokeWidth={2.6} /></span>
        <span class="dock-label">Use</span>
      </button>
      <button type="button" class="dock-btn dock-shop" aria-label="Shop — plan a shopping list or check stock at the store" aria-haspopup="dialog" aria-expanded={shopMenuOpen} on:click={() => (shopMenuOpen = true)}>
        <span class="dock-medallion"><Icon name="cart" size={19} strokeWidth={2.3} /></span>
        <span class="dock-label">Shop</span>
      </button>
    </div>
  {/if}
</div>

{#if shopMenuOpen}
  <Sheet title="Shop" subtitle="Plan your shopping list or check stock in the store" className="shop-menu-sheet" onClose={() => (shopMenuOpen = false)}>
    <div class="shop-options">
      <button type="button" class="shop-option" on:click={startShoppingPlan}>
        <span class="shop-option-icon"><Icon name="check" size={22} strokeWidth={2.5} /></span>
        <span class="shop-option-copy">
          <strong>Plan</strong>
          <small>Pick items from your pantry for the shopping list</small>
        </span>
        <Icon name="chevron-right" size={18} />
      </button>
      <button type="button" class="shop-option" on:click={() => startScan('check')}>
        <span class="shop-option-icon"><Icon name="barcode" size={22} /></span>
        <span class="shop-option-copy">
          <strong>Check</strong>
          <small>Scan barcodes at the store to see what's at home</small>
        </span>
        <Icon name="chevron-right" size={18} />
      </button>
    </div>
  </Sheet>
{/if}

{#if selectedItemId}
  <ItemSheet itemId={selectedItemId} onClose={() => (selectedItemId = null)} />
{/if}

{#if manualAdd.open}
  {#key manualKey}
    <AdjustSheet
      barcode=""
      isManual={true}
      initialName={manualAdd.name}
      initialMode="add"
      lookupState="done"
      onClose={() => (manualAdd = { open: false, name: '' })}
      onSaved={handleManualSaved}
    />
  {/key}
{/if}

{#if settingsOpen}
  <SettingsSheet
    onClose={closeSettings}
    onOpenInsights={() => {
      closeSettings();
      pickingShopping = false;
      view = 'insights';
      window.scrollTo({ top: 0 });
    }}
    syncMode={syncStatus.mode}
    {syncService}
    onConnectSync={handleConnectSync}
    onSignIn={handleSignInSync}
    {signInAccountDid}
    onRefreshSync={handleRefreshSync}
    {spaceService}
    {spaceAgent}
    spaceUri={sharedSpaceUri}
    {authService}
    authReady={launchAuthReady}
    onSpaceCreated={handleSpaceCreated}
    onJoinApproved={handleJoinApproved}
    onJoinClosed={handleJoinClosed}
    onMembersChanged={async () => {
      await activeRepository.refresh();
    }}
    seedService={sharedSeedService}
    leaveService={sharedLeaveService}
    onSignOut={handleSignOut}
    bind:joinOpen
    {joinInviteHref}
  />
{/if}

{#if scanMode}
  <ScannerView initialMode={scanMode} onExit={() => (scanMode = null)} />
{/if}

<ToastHost />

<style>
  .main-area { min-height: 100dvh; }
  .scan-dock {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 40;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
    background: rgba(255, 255, 255, 0.94);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    box-shadow: 0 -8px 26px rgba(27, 79, 114, 0.09);
    padding: 10px 12px calc(10px + env(safe-area-inset-bottom, 0px));
  }
  .dock-btn {
    height: 68px;
    border: 0;
    border-radius: 18px;
    font: inherit;
    font-size: 0.83rem;
    font-weight: 800;
    letter-spacing: -0.01em;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    cursor: pointer;
    white-space: nowrap;
    position: relative;
    transition: transform 130ms ease, box-shadow 130ms ease, filter 130ms ease;
  }
  .dock-btn:focus-visible { outline: 2px solid var(--petrol); outline-offset: 3px; }
  .dock-medallion {
    width: 31px;
    height: 31px;
    border-radius: 10px;
    display: grid;
    place-items: center;
    transition: transform 130ms ease, background 130ms ease;
  }
  .dock-add {
    background-color: var(--petrol);
    background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.14) 0%, rgba(255, 255, 255, 0.03) 48%, rgba(9, 32, 48, 0.08) 100%);
    color: #fff;
    box-shadow: 0 6px 14px -5px rgba(27, 79, 114, 0.5), inset 0 1px 1px rgba(255, 255, 255, 0.26), inset 0 -3px 5px rgba(10, 35, 52, 0.28);
  }
  .dock-add .dock-medallion { background: rgba(255, 255, 255, 0.18); color: #fff; }
  .dock-queue-badge { position: absolute; top: 6px; right: 10px; min-width: 21px; height: 20px; padding: 0 6px; border-radius: 999px; background: #f7c948; color: #4f3000; font-size: 0.72rem; font-weight: 800; display: grid; place-items: center; font-variant-numeric: tabular-nums; box-shadow: 0 0 0 2px var(--petrol); }
  .rail-queue-badge { margin-left: auto; min-width: 23px; height: 23px; padding: 0 7px; border-radius: 999px; background: #f7c948; color: #4f3000; font-size: 0.75rem; font-weight: 800; display: grid; place-items: center; font-variant-numeric: tabular-nums; }
  .dock-use {
    background-color: var(--coral);
    background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.14) 0%, rgba(255, 255, 255, 0.03) 48%, rgba(80, 16, 8, 0.08) 100%);
    color: #fff;
    box-shadow: 0 6px 14px -5px rgba(200, 60, 42, 0.46), inset 0 1px 1px rgba(255, 255, 255, 0.26), inset 0 -3px 5px rgba(102, 24, 14, 0.28);
  }
  .dock-use .dock-medallion { background: rgba(255, 255, 255, 0.2); color: #fff; }
  .dock-shop {
    background-color: var(--ice);
    background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.62) 0%, rgba(255, 255, 255, 0.14) 100%);
    color: var(--petrol);
    box-shadow: 0 6px 14px -6px rgba(27, 79, 114, 0.24), inset 0 1px 1px rgba(255, 255, 255, 0.8), inset 0 -3px 5px rgba(27, 79, 114, 0.12);
  }
  .dock-shop .dock-medallion { background: #fff; color: var(--petrol); box-shadow: 0 2px 5px rgba(27, 79, 114, 0.12); }
  .shop-options { display: flex; flex-direction: column; gap: 10px; }
  .shop-option { width: 100%; display: flex; align-items: center; gap: 13px; min-height: 78px; padding: 14px; border: 0; border-radius: 18px; background: var(--ice-soft); color: var(--ink); font: inherit; text-align: left; cursor: pointer; }
  .shop-option:hover { background: var(--ice); }
  .shop-option-icon { width: 46px; height: 46px; border-radius: 14px; background: #fff; color: var(--petrol); display: grid; place-items: center; flex-shrink: 0; box-shadow: 0 2px 6px rgba(27, 79, 114, 0.08); }
  .shop-option-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; color: var(--ink); }
  .shop-option-copy strong { font-size: 1.05rem; font-weight: 800; color: var(--ink); }
  .shop-option-copy small { font-size: 0.84rem; color: var(--muted); line-height: 1.35; }
  .shop-option > :global(svg:last-child) { color: var(--petrol); flex-shrink: 0; }

  @media (hover: hover) {
    .dock-btn:hover { filter: brightness(1.05); }
    .dock-btn:hover .dock-medallion { transform: translateY(-1px); }
  }
  .dock-btn:active {
    transform: translateY(2px);
  }
  .dock-add:active {
    box-shadow: 0 2px 6px -3px rgba(27, 79, 114, 0.45), inset 0 2px 5px rgba(10, 35, 52, 0.28);
  }
  .dock-use:active {
    box-shadow: 0 2px 6px -3px rgba(200, 60, 42, 0.42), inset 0 2px 5px rgba(102, 24, 14, 0.28);
  }
  .dock-shop:active {
    box-shadow: 0 2px 6px -4px rgba(27, 79, 114, 0.2), inset 0 2px 5px rgba(27, 79, 114, 0.16);
  }
  @media (prefers-reduced-motion: reduce) {
    .dock-btn, .dock-medallion { transition: none; }
    .dock-btn:active { transform: none; }
  }
  .side-nav { display: none; }

  @media (min-width: 960px) {
    .scan-dock { display: none; }
    .main-area { margin-left: 248px; min-width: 0; }
    .side-nav {
      position: fixed;
      left: 0;
      top: 0;
      bottom: 0;
      width: 248px;
      background: #ffffff;
      border-right: 1px solid #dfe8ee;
      padding: 28px 18px 22px;
      display: flex;
      flex-direction: column;
      z-index: 30;
    }
    .side-brand { display: flex; align-items: center; gap: 11px; border: 0; background: none; font: inherit; text-align: left; padding: 0 8px; cursor: pointer; margin-bottom: 34px; }
    .logo-badge { width: 42px; height: 42px; border-radius: 12px; display: block; flex-shrink: 0; box-shadow: 0 2px 7px rgba(27,79,114,0.16); }
    .side-brand > span:last-child { display: flex; flex-direction: column; }
    .side-brand strong { font-size: 1.2rem; letter-spacing: -0.03em; }
    .side-brand small { color: var(--muted); font-size: 0.76rem; }
    .side-links { display: flex; flex-direction: column; gap: 6px; }
    .side-scan-links { margin-top: 12px; padding-top: 14px; border-top: 1px solid var(--line-soft); }
    .side-links button, .side-settings { position: relative; display: flex; align-items: center; gap: 12px; min-height: 48px; border-radius: 13px; border: 0; background: transparent; color: var(--ink-soft); font: inherit; font-weight: 650; font-size: 0.92rem; padding: 0 14px; cursor: pointer; text-align: left; }
    .side-links button:hover, .side-settings:hover { background: #eef5f9; }
    .side-links button.active { background: #e6f0f5; color: #1b4f72; font-weight: 800; box-shadow: none; }
    .side-bottom { margin-top: auto; display: flex; flex-direction: column; gap: 12px; }
    .local-card { background: #eef5f9; border-radius: 14px; padding: 12px; display: flex; gap: 9px; align-items: flex-start; }
    .status-dot-green { width: 8px; height: 8px; border-radius: 50%; background: #2b7bb9; margin-top: 5px; flex-shrink: 0; }
    .local-card p { margin: 0; font-size: 0.74rem; color: var(--muted); line-height: 1.45; }
    .local-card strong { color: var(--ink-soft); font-size: 0.77rem; }
  }
</style>
