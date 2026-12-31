<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { activePantry } from '../lib/store';
  import { activeRepository } from '../lib/repository/activeRepository';
  import { pantryItemCount, resolvePantryViewPhase } from '../lib/pantryLoading';
  import { scanQueue } from '../lib/scanQueue';
  import { activeShoppingList, selectedShoppingItems } from '../lib/shoppingList';
  import { DATA_PROFILE, STORAGE_KEYS } from '../lib/profile';
  import {
    resolveInstallPrompt,
    type InstallPromptCopy
  } from '../lib/installPrompt';
  import { toasts } from '../lib/toast';
  import { filterAndSortItems, stockStatus } from '../lib/pantry';
  import {
    beginPullRefresh,
    completePullRefresh,
    createPullRefreshState,
    describePullRefresh,
    dismissPullRefresh,
    endPullRefresh,
    isPullRefreshActive,
    isPullRefreshSettled,
    movePullRefresh,
    PULL_REFRESH_RESULT_MS,
    type PullRefreshOutcome,
    type PullRefreshState
  } from '../lib/pullToRefresh';
  import type { HouseholdSyncMode } from '../lib/sync/status';
  import type { PantryFilter, PantryItem, PantrySort, ScanMode } from '../lib/types';
  import Icon from '../components/Icon.svelte';
  import ItemImage from '../components/ItemImage.svelte';
  import QueueReviewSheet from '../components/QueueReviewSheet.svelte';
  import ShoppingListSheet from '../components/ShoppingListSheet.svelte';
  import InstallPromptCard from '../components/InstallPromptCard.svelte';

  export let onStartScan: (mode: ScanMode) => void;
  export let onManualAdd: (initialName?: string) => void;
  export let onOpenItem: (id: string) => void;
  export let onOpenSettings: () => void;
  export let onLoadDemo: () => void;
  export let pickMode = false;
  export let signedIn = false;
  export let syncMode: HouseholdSyncMode = 'local-only';
  export let onPullRefresh: (() => Promise<PullRefreshOutcome>) | null = null;

  let query = '';
  let searchOpen = false;
  let filter: PantryFilter = 'all';
  let sort: PantrySort = 'name';
  let showShoppingList = false;
  let showQueueReview = false;
  let searchInput: HTMLInputElement;
  let stickySentinel: HTMLDivElement;
  let stickyControlsActive = false;
  let installPrompt: InstallPromptCopy | null = null;
  let pullState: PullRefreshState = createPullRefreshState();
  let pullRefreshView = describePullRefresh(pullState);
  let pullRefreshEnabled = false;
  let pullResultTimer: ReturnType<typeof setTimeout> | null = null;
  let pullOperation = 0;
  let pageElement: HTMLDivElement;
  let detachPullListeners: (() => void) | null = null;
  const activeStatus = activeRepository.status;
  const skeletonRows = [0, 1, 2, 3, 4, 5];

  function clearPullResultTimer(): void {
    if (pullResultTimer !== null) {
      clearTimeout(pullResultTimer);
      pullResultTimer = null;
    }
  }

  function resetPullRefreshState(): void {
    pullOperation += 1;
    clearPullResultTimer();
    pullState = createPullRefreshState();
  }

  function schedulePullResultDismiss(): void {
    clearPullResultTimer();
    const operation = pullOperation;
    pullResultTimer = setTimeout(() => {
      pullResultTimer = null;
      if (operation !== pullOperation) return;
      pullState = dismissPullRefresh(pullState);
    }, PULL_REFRESH_RESULT_MS);
  }

  async function runPullRefresh(): Promise<void> {
    clearPullResultTimer();
    const operation = pullOperation;
    let outcome: PullRefreshOutcome;
    try {
      outcome = onPullRefresh ? await onPullRefresh() : 'inactive';
    } catch {
      outcome = 'error';
    }
    if (operation !== pullOperation) return;
    pullState = completePullRefresh(pullState, outcome);
    schedulePullResultDismiss();
  }

  function isPullRefreshInputTarget(target: EventTarget | null): boolean {
    return (
      typeof Element !== 'undefined' &&
      target instanceof Element &&
      target.closest('input, textarea, select') !== null
    );
  }

  function syncPullRefreshClass(active: boolean): void {
    if (typeof document === 'undefined') return;
    document.documentElement.classList.toggle('pantry-pull-refresh', active);
  }

  function attachPullRefreshListeners(node: HTMLElement): () => void {
    const root = typeof document !== 'undefined' ? document.documentElement : null;

    function handleTouchStart(event: TouchEvent): void {
      const touches = Array.from(event.touches);
      if (touches.length > 1) {
        pullState = beginPullRefresh(pullState, {
          enabled: true,
          touches,
          scrollY: typeof window === 'undefined' ? 0 : window.scrollY
        });
        return;
      }
      if (isPullRefreshInputTarget(event.target)) return;
      if (isPullRefreshSettled(pullState.status)) clearPullResultTimer();
      pullState = beginPullRefresh(pullState, {
        enabled: true,
        touches,
        scrollY: typeof window === 'undefined' ? 0 : window.scrollY
      });
    }

    function handleTouchMove(event: TouchEvent): void {
      const result = movePullRefresh(pullState, {
        enabled: true,
        touches: Array.from(event.touches),
        scrollY: typeof window === 'undefined' ? 0 : window.scrollY
      });
      pullState = result.state;
      if (result.preventDefault && event.cancelable) event.preventDefault();
    }

    function handleTouchEnd(event: TouchEvent): void {
      const result = endPullRefresh(pullState, { cancelled: event.touches.length > 0 });
      pullState = result.state;
      if (result.shouldRefresh) void runPullRefresh();
    }

    function handleTouchCancel(): void {
      const result = endPullRefresh(pullState, { cancelled: true });
      pullState = result.state;
    }

    node.addEventListener('touchstart', handleTouchStart, { passive: true });
    node.addEventListener('touchmove', handleTouchMove, { passive: false });
    node.addEventListener('touchend', handleTouchEnd, { passive: true });
    node.addEventListener('touchcancel', handleTouchCancel, { passive: true });
    return () => {
      node.removeEventListener('touchstart', handleTouchStart);
      node.removeEventListener('touchmove', handleTouchMove);
      node.removeEventListener('touchend', handleTouchEnd);
      node.removeEventListener('touchcancel', handleTouchCancel);
      root?.classList.remove('pantry-pull-refresh');
    };
  }

  function syncPullRefreshListeners(node: HTMLDivElement | undefined, enabled: boolean): void {
    if (enabled && node && !detachPullListeners) {
      detachPullListeners = attachPullRefreshListeners(node);
      return;
    }
    if (!enabled && detachPullListeners) {
      const stop = detachPullListeners;
      detachPullListeners = null;
      stop();
      resetPullRefreshState();
    }
  }

  function readInstallPrompt(): InstallPromptCopy | null {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return null;
    let standalone = false;
    try {
      const mediaStandalone =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(display-mode: standalone)').matches === true;
      const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
      standalone = mediaStandalone || iosStandalone;
    } catch {
      // Fall back to non-standalone detection if media queries are unavailable.
    }
    let dismissed = false;
    try {
      dismissed = localStorage.getItem(STORAGE_KEYS.installPromptDismissed) === '1';
    } catch {
      // Ignore unavailable storage; the card may still show.
    }
    return resolveInstallPrompt({
      userAgent: navigator.userAgent,
      platform: (navigator as Navigator & { platform?: string }).platform ?? '',
      maxTouchPoints: navigator.maxTouchPoints,
      standalone,
      dismissed
    });
  }

  function dismissInstallPrompt(): void {
    try {
      localStorage.setItem(STORAGE_KEYS.installPromptDismissed, '1');
    } catch {
      // Dismissal is best-effort if storage is unavailable.
    }
    installPrompt = null;
  }

  onMount(() => {
    installPrompt = readInstallPrompt();
    const observer = stickySentinel
      ? new IntersectionObserver(
          ([entry]) => {
            stickyControlsActive = !entry.isIntersecting;
          },
          { threshold: 0, rootMargin: '-1px 0px 0px 0px' }
        )
      : null;
    if (stickySentinel) observer?.observe(stickySentinel);
    return () => {
      observer?.disconnect();
      if (detachPullListeners) {
        const stop = detachPullListeners;
        detachPullListeners = null;
        stop();
      }
      pullOperation += 1;
      clearPullResultTimer();
    };
  });

  $: allCount = pantryItemCount($activePantry);
  $: hydrating = $activeStatus.hydrating;
  $: viewPhase = resolvePantryViewPhase({ hydrating, itemCount: allCount });
  $: pullRefreshEnabled = syncMode === 'shared' && viewPhase !== 'loading';
  $: pullRefreshView = describePullRefresh(pullState);
  $: syncPullRefreshClass(pullRefreshEnabled && isPullRefreshActive(pullState.status));
  $: syncPullRefreshListeners(pageElement, pullRefreshEnabled);
  $: outCount = $activePantry.items.filter((item) => stockStatus(item) === 'out').length;
  $: lowCount = $activePantry.items.filter((item) => stockStatus(item) === 'low').length;
  $: needCount = outCount + lowCount;
  $: selectedIds = new Set($activeShoppingList);
  $: selectedItems = selectedShoppingItems($activePantry.items, $activeShoppingList);
  $: listCount = selectedItems.length;
  $: queueCount = $scanQueue.items.length;
  $: queuedUnits = $scanQueue.items.reduce((sum, item) => sum + item.count, 0);
  $: showInstallPrompt = Boolean(
    installPrompt &&
      viewPhase === 'empty' &&
      !signedIn &&
      queueCount === 0 &&
      listCount === 0
  );
  $: visibleItems = filterAndSortItems($activePantry.items, $activePantry.movements, { query, filter, sort });
  $: if (allCount === 0 && searchOpen) {
    searchOpen = false;
    query = '';
  }

  function closeSearch() {
    searchOpen = false;
    query = '';
  }

  async function toggleSearch() {
    if (searchOpen) {
      closeSearch();
      return;
    }
    searchOpen = true;
    await tick();
    searchInput?.focus();
  }

  async function quickAdjust(item: PantryItem, delta: number, event: MouseEvent) {
    event.stopPropagation();
    try {
      const movement = await activePantry.adjustItem(item.id, delta, 'manual');
      if (movement) {
        toasts.push(
          {
            text: `${delta > 0 ? 'Added' : 'Used'} 1 · ${item.name}`,
            detail: `${movement.quantityAfter} in pantry`,
            undoMovementId: movement.id
          },
          3000
        );
      }
    } catch {
      toasts.push({ text: 'Could not update that item' }, 2600);
    }
  }

</script>

<svelte:window on:keydown={(event) => {
  if (event.key !== 'Escape' || showShoppingList || showQueueReview) return;
  if (searchOpen) {
    closeSearch();
  } else if (pickMode) {
    pickMode = false;
  }
}} />

<div class="page pantry-page" class:picking={pickMode} bind:this={pageElement}>
  <div class="sticky-sentinel" bind:this={stickySentinel} aria-hidden="true"></div>
  <div class="pantry-sticky" class:is-stuck={stickyControlsActive}>
    <header class="sticky-page-header">
      <div class="header-title">
        <h1>Pantry</h1>
      </div>
      <div class="header-actions">
        <button type="button" class="icon-btn outlined" aria-label="Add item manually" title="Add manually" on:click={() => onManualAdd()}>
          <Icon name="plus" size={21} />
        </button>
        {#if allCount > 0}
          <button
            type="button"
            class="icon-btn outlined search-toggle"
            class:active={searchOpen}
            aria-label={searchOpen ? 'Close search' : 'Search pantry'}
            aria-expanded={searchOpen}
            aria-controls="pantry-search-input"
            title={searchOpen ? 'Close search' : 'Search pantry'}
            on:click={toggleSearch}
          >
            <Icon name="search" size={20} />
          </button>
        {/if}
        <button type="button" class="icon-btn outlined cart-btn" aria-label={listCount > 0 ? `Open shopping list, ${listCount} items selected` : 'Open shopping list'} title="Shopping list" on:click={() => (showShoppingList = true)}>
          <Icon name="cart" size={20} />
          {#if listCount > 0}
            {#key listCount}
              <span class="cart-badge" aria-hidden="true">{listCount > 99 ? '99+' : listCount}</span>
            {/key}
          {/if}
        </button>
        <button type="button" class="icon-btn outlined" aria-label="Settings and backup" on:click={onOpenSettings}>
          <Icon name="settings" size={20} />
        </button>
      </div>
    </header>

    {#if allCount > 0}
      <section class="inventory-controls" aria-label="Search and filter pantry">
        {#if searchOpen}
          <div class="search-box">
            <Icon name="search" size={19} />
            <input id="pantry-search-input" bind:this={searchInput} type="search" bind:value={query} placeholder="Search your pantry…" aria-label="Search your pantry" />
            {#if query}
              <button type="button" class="clear-search" aria-label="Clear search" on:click={() => { query = ''; searchInput?.focus(); }}><Icon name="close" size={16} /></button>
            {/if}
            <button type="button" class="search-scan" aria-label="Scan barcode to check stock" title="Scan to check stock" on:click={() => onStartScan('check')}>
              <Icon name="barcode" size={21} />
            </button>
          </div>
        {/if}

        <div class="filter-scroll" role="group" aria-label="Filter items">
          <button type="button" class="filter-chip" class:active={filter === 'all'} aria-pressed={filter === 'all'} on:click={() => (filter = 'all')}>All <span>{allCount}</span></button>
          <button type="button" class="filter-chip" class:active={filter === 'need'} aria-pressed={filter === 'need'} on:click={() => (filter = 'need')}>Need to buy {#if needCount}<span class="badge-warn">{needCount}</span>{/if}</button>
          <button type="button" class="filter-chip" class:active={filter === 'low'} aria-pressed={filter === 'low'} on:click={() => (filter = 'low')}>Low <span>{lowCount}</span></button>
          <button type="button" class="filter-chip" class:active={filter === 'out'} aria-pressed={filter === 'out'} on:click={() => (filter = 'out')}>Out <span>{outCount}</span></button>
        </div>
      </section>
    {/if}
  </div>

  <div
    class="pull-refresh"
    class:dragging={pullRefreshView.dragging}
    class:busy={pullRefreshView.busy}
    class:success={pullRefreshView.tone === 'success'}
    class:error={pullRefreshView.tone === 'error'}
    style="height: {pullRefreshView.height}px"
    role="status"
    aria-live="polite"
    aria-atomic="true"
  >
    <div class="pull-refresh-pill" style="opacity: {pullRefreshView.opacity}">
      <span class="pull-refresh-icon" class:spinning={pullRefreshView.spinning} aria-hidden="true">
        <Icon
          name={pullRefreshView.tone === 'success'
            ? 'check-circle'
            : pullRefreshView.tone === 'error'
              ? 'alert'
              : 'refresh'}
          size={18}
        />
      </span>
      <span class="pull-refresh-label">{pullRefreshView.label}</span>
    </div>
  </div>

  {#if DATA_PROFILE === 'dev'}
    <div class="dev-profile-banner" role="note">
      <Icon name="alert" size={16} />
      <span><strong>Dev data</strong> · Stored separately from your personal pantry</span>
    </div>
  {/if}

  {#if queueCount > 0}
    <section class="pending-queue-card" aria-label="Scans waiting to be added">
      <div class="pending-queue-top">
        <span class="pending-queue-icon"><Icon name="box" size={23} /></span>
        <div class="pending-queue-copy">
          <strong>{queuedUnits} {queuedUnits === 1 ? 'item' : 'items'} queued to put away</strong>
          <span>{queueCount} {queueCount === 1 ? 'product' : 'products'} · Saved on this device until you finish</span>
        </div>
      </div>
      <div class="pending-queue-actions">
        <button type="button" class="secondary-btn" on:click={() => onStartScan('add')}><Icon name="camera" size={18} /> Keep scanning</button>
        <button type="button" class="primary-btn" on:click={() => (showQueueReview = true)}><Icon name="check" size={18} /> Review &amp; add</button>
      </div>
    </section>
  {/if}

  {#if showInstallPrompt && installPrompt}
    <InstallPromptCard
      title={installPrompt.title}
      detail={installPrompt.detail}
      platform={installPrompt.platform}
      onDismiss={dismissInstallPrompt}
      dismissText="Not now"
    />
  {/if}

  {#if viewPhase === 'loading'}
    <section class="pantry-loading" role="status" aria-live="polite" aria-label="Loading household pantry">
      <p class="pantry-loading-note">Loading household pantry…</p>
      <div class="pantry-grid" aria-hidden="true">
        {#each skeletonRows as row (row)}
          <div class="pantry-card skeleton-card">
            <span class="skeleton-thumb"></span>
            <div class="skeleton-copy">
              <span class="skeleton-line skeleton-name"></span>
              <span class="skeleton-line skeleton-meta"></span>
            </div>
            <span class="skeleton-stepper"></span>
          </div>
        {/each}
      </div>
    </section>
  {:else if viewPhase === 'empty'}
    <section class="empty-pantry card">
      <div class="empty-art" aria-hidden="true">
        <svg viewBox="0 0 120 120" width="112" height="112">
          <circle cx="60" cy="60" r="54" fill="#e6f0f5"/>
          <rect x="35" y="40" width="50" height="56" rx="11" fill="#fff" stroke="#1b4f72" stroke-width="3"/>
          <rect x="31" y="31" width="58" height="13" rx="5" fill="#f7c948" stroke="#1b4f72" stroke-width="3"/>
          <path d="M47 54v30M56 54v30M66 54v30M74 54v30" stroke="#1b4f72" stroke-width="3" stroke-linecap="round"/>
        </svg>
      </div>
      <h2>Start with one item</h2>
      <p>Scan a grocery barcode for instant product details, or type it in. No account needed.</p>
      <div class="empty-buttons">
        <button type="button" class="primary-btn" on:click={() => onStartScan('add')}><Icon name="scan" size={19} /> Scan your first item</button>
        <button type="button" class="secondary-btn" on:click={() => onManualAdd()}>Add manually</button>
      </div>
      <button type="button" class="text-btn demo-link" on:click={onLoadDemo}><Icon name="sparkles" size={15} /> Or explore with sample pantry data</button>
    </section>
  {:else}
    <div class="results-bar">
      <span>{visibleItems.length} {visibleItems.length === 1 ? 'item' : 'items'}</span>
      <label class="sort-select">
        <span class="sr-only">Sort items by</span>
        <select bind:value={sort}>
          <option value="name">Name</option>
          <option value="quantity">Lowest quantity</option>
          <option value="recent">Recently updated</option>
          <option value="usage">Most used</option>
        </select>
      </label>
    </div>

    {#if visibleItems.length === 0}
      <div class="no-results card">
        <Icon name={query ? 'search' : 'check-circle'} size={28} />
        {#if query}
          <h3>No match for “{query}”</h3>
          <p>Try a brand or shorter name, or add it if it's new.</p>
          <div class="inline-buttons">
            <button type="button" class="secondary-btn small" on:click={() => (query = '')}>Clear search</button>
            <button type="button" class="primary-btn small" on:click={() => onManualAdd(query)}>Add “{query.slice(0, 18)}{query.length > 18 ? '…' : ''}”</button>
          </div>
        {:else}
          <h3>Nothing in this filter</h3>
          <p>Nice work — no items need attention here.</p>
          <button type="button" class="secondary-btn small" on:click={() => (filter = 'all')}>Show all items</button>
        {/if}
      </div>
    {:else}
      <div class="pantry-grid">
        {#each visibleItems as item (item.id)}
          {@const status = stockStatus(item)}
          {@const isPicked = selectedIds.has(item.id)}
          <article class="pantry-card status-{status}" class:picked={pickMode && isPicked}>
            <button
              type="button"
              class="item-main"
              on:click={() => (pickMode ? void activeShoppingList.toggle(item.id) : onOpenItem(item.id))}
            >
              <ItemImage image={item.image} name={item.name} />
              <div class="item-text">
                <strong class="item-name">{item.name}</strong>
                <div class="item-meta-line">
                  {#if item.brand || item.size}
                    <span class="item-meta">{[item.brand, item.size].filter(Boolean).join(' · ')}</span>
                  {/if}
                  {#if status !== 'ok'}
                    <span class="mini-status {status}">{status === 'low' ? 'Low' : 'Out'}</span>
                  {/if}
                </div>
              </div>
            </button>
            {#if pickMode}
              <label class="pick-controls" class:checked={isPicked}>
                <span class="qty-value" class:zero={item.quantity === 0}>{item.quantity}</span>
                <input
                  type="checkbox"
                  class="pick-input"
                  checked={isPicked}
                  aria-label="Put {item.name} on shopping list"
                  on:change={() => void activeShoppingList.toggle(item.id)}
                />
                <span class="pick-box" aria-hidden="true"><Icon name="check" size={19} strokeWidth={3} /></span>
              </label>
            {:else}
              <div class="card-controls">
                <button type="button" class="qty-btn minus" aria-label="Use one {item.name}" disabled={item.quantity === 0} on:click={(e) => void quickAdjust(item, -1, e)}>
                  <Icon name="minus" size={17} strokeWidth={2.4} />
                </button>
                <span class="qty-value" class:zero={item.quantity === 0} aria-label="{item.quantity} in stock">{item.quantity}</span>
                <button type="button" class="qty-btn plus" aria-label="Add one {item.name}" on:click={(e) => void quickAdjust(item, 1, e)}>
                  <Icon name="plus" size={17} strokeWidth={2.4} />
                </button>
              </div>
            {/if}
          </article>
        {/each}
      </div>
    {/if}
  {/if}
</div>

{#if pickMode}
  <div class="pick-bar-wrap">
    <div class="pick-bar" role="region" aria-label="Pick shopping list items">
      <span class="pick-count"><strong>{listCount}</strong> {listCount === 1 ? 'item' : 'items'} selected</span>
      <div class="pick-bar-actions">
        <button type="button" class="secondary-btn" on:click={() => (pickMode = false)}>Done</button>
        <button type="button" class="primary-btn" on:click={() => { pickMode = false; showShoppingList = true; }}>
          <Icon name="cart" size={18} /> View list
        </button>
      </div>
    </div>
  </div>
{/if}

{#if showShoppingList}
  <ShoppingListSheet
    onClose={() => (showShoppingList = false)}
    onScanAdd={() => { showShoppingList = false; onStartScan('add'); }}
    onPickItems={() => { showShoppingList = false; pickMode = true; }}
  />
{/if}

{#if showQueueReview}
  <QueueReviewSheet onClose={() => (showQueueReview = false)} />
{/if}

<style>
  .pantry-page { padding-bottom: calc(118px + env(safe-area-inset-bottom, 0px)); }
  .pending-queue-card { background: #fff; border-radius: 20px; padding: 14px; margin: 4px 0 12px; box-shadow: 0 3px 12px rgba(27, 79, 114, 0.07); }
  .pending-queue-top { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
  .pending-queue-icon { width: 46px; height: 46px; border-radius: 13px; background: #e6f0f5; color: var(--petrol); display: grid; place-items: center; flex-shrink: 0; }
  .pending-queue-copy { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .pending-queue-copy strong { font-size: 1rem; color: var(--ink); font-variant-numeric: tabular-nums; }
  .pending-queue-copy span { font-size: 0.8rem; color: var(--muted); line-height: 1.35; }
  .pending-queue-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .sticky-sentinel { height: 1px; margin-bottom: -1px; }
  .pantry-sticky {
    position: sticky;
    top: 0;
    z-index: 25;
    margin: 0 -16px 6px;
    padding: 0 16px 6px;
    background: rgba(241, 245, 245, 0.96);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    transition: box-shadow 160ms ease;
  }
  .pantry-sticky.is-stuck { box-shadow: 0 12px 20px -12px rgba(27, 79, 114, 0.26); }
  .pantry-sticky .sticky-page-header {
    position: static;
    margin: 0;
    min-height: calc(64px + env(safe-area-inset-top, 0px));
    padding: calc(10px + env(safe-area-inset-top, 0px)) 0 10px;
    background: transparent;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  .pantry-sticky .inventory-controls { margin: 0; }
  .pantry-sticky .filter-scroll { margin: 0 -16px; padding-left: 16px; padding-right: 16px; padding-bottom: 3px; }
  .cart-btn { position: relative; }
  .cart-badge { position: absolute; top: -3px; right: -4px; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 999px; background: var(--amber-strong-bg); color: var(--amber-strong-ink); font-size: 0.7rem; font-weight: 800; line-height: 1; display: grid; place-items: center; box-shadow: 0 0 0 2px var(--bg); font-variant-numeric: tabular-nums; animation: badge-pop 220ms cubic-bezier(0.34, 1.56, 0.64, 1); }

  .pantry-sticky .header-actions .icon-btn {
    transition: transform 180ms cubic-bezier(0.34, 1.56, 0.64, 1), background-color 180ms ease, color 180ms ease, box-shadow 180ms ease;
  }
  .pantry-sticky .header-actions .icon-btn :global(svg) {
    transition: transform 200ms cubic-bezier(0.34, 1.56, 0.64, 1);
  }
  .pantry-sticky .header-actions .icon-btn:active {
    transform: translateY(2px) scale(0.88);
    background: var(--ice-soft);
    box-shadow: 0 1px 3px rgba(27, 79, 114, 0.12), inset 0 2px 4px rgba(27, 79, 114, 0.16);
    transition-duration: 90ms;
  }
  .pantry-sticky .header-actions .icon-btn:active :global(svg) {
    transform: scale(0.94);
  }
  @media (hover: hover) {
    .pantry-sticky .header-actions .icon-btn:hover {
      transform: translateY(-1.5px);
      box-shadow: 0 5px 14px rgba(27, 79, 114, 0.13);
    }
    .pantry-sticky .header-actions .icon-btn:hover:active {
      transform: translateY(2px) scale(0.88);
      box-shadow: 0 1px 3px rgba(27, 79, 114, 0.12), inset 0 2px 4px rgba(27, 79, 114, 0.16);
    }
    .pantry-sticky .header-actions .search-toggle.active:hover {
      transform: none;
      background: #d3e5ee;
      box-shadow: inset 0 1px 3px rgba(27, 79, 114, 0.18);
    }
    .pantry-sticky .header-actions .search-toggle.active:hover:active {
      transform: translateY(2px) scale(0.88);
      box-shadow: 0 1px 3px rgba(27, 79, 114, 0.12), inset 0 2px 4px rgba(27, 79, 114, 0.16);
    }
  }
  .search-toggle.active {
    background: var(--ice);
    color: var(--petrol);
    box-shadow: inset 0 1px 3px rgba(27, 79, 114, 0.16), 0 1px 2px rgba(27, 79, 114, 0.06);
  }
  .search-toggle.active :global(svg) {
    animation: search-pop 220ms cubic-bezier(0.34, 1.56, 0.64, 1);
  }
  @keyframes search-pop {
    0% { transform: scale(0.8); }
    100% { transform: scale(1); }
  }
  @keyframes badge-pop {
    0% { transform: scale(0.6); }
    100% { transform: scale(1); }
  }
  @media (prefers-reduced-motion: reduce) {
    .pantry-sticky .header-actions .icon-btn,
    .pantry-sticky .header-actions .icon-btn :global(svg) { transition: none; }
    .pantry-sticky .header-actions .icon-btn:active,
    .pantry-sticky .header-actions .icon-btn:hover { transform: none; }
    .search-toggle.active :global(svg),
    .cart-badge { animation: none; }
  }

  .pull-refresh {
    height: 0;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: height 200ms ease;
  }
  .pull-refresh.dragging { transition: none; }
  .pull-refresh-pill {
    width: 100%;
    min-height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 9px;
    padding: 7px 14px;
    border: 0;
    border-radius: 16px;
    background: #fff;
    color: var(--ink-soft);
    box-shadow: 0 2px 8px rgba(27, 79, 114, 0.07);
    font-size: 0.84rem;
    font-weight: 650;
  }
  .pull-refresh-icon {
    width: 30px;
    height: 30px;
    border-radius: 10px;
    background: var(--ice-soft);
    color: var(--petrol);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .pull-refresh.busy .pull-refresh-pill { color: var(--petrol); }
  .pull-refresh.success .pull-refresh-icon { background: var(--ice); color: var(--petrol); }
  .pull-refresh.error .pull-refresh-pill { color: #a82c1b; }
  .pull-refresh.error .pull-refresh-icon { background: var(--coral-tint); color: var(--coral); }
  .pull-refresh-icon.spinning :global(svg) { animation: pull-refresh-spin 900ms linear infinite; }
  @keyframes pull-refresh-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .pull-refresh { transition: none; }
    .pull-refresh-icon.spinning :global(svg) { animation: none; }
  }
  @media (pointer: coarse) {
    :global(html.pantry-pull-refresh) { overscroll-behavior-y: contain; }
  }

  .dev-profile-banner { display: flex; align-items: center; gap: 8px; background: #fff2cf; color: #5c3b05; border: 0; border-radius: 12px; padding: 9px 12px; margin: 2px 0 10px; font-size: 0.78rem; }



  .inventory-controls { margin-top: 0; }
  @media (max-width: 370px) {
    .pantry-sticky .header-actions { gap: 5px; }
    .pantry-sticky .sticky-page-header { gap: 8px; }
  }
  .search-box { display: flex; align-items: center; gap: 9px; background: #fff; border: 0; border-radius: 16px; padding: 0 7px 0 14px; min-height: 50px; margin-top: 2px; box-shadow: 0 2px 8px rgba(27, 79, 114, 0.05); }
  .search-box > :global(svg) { color: #4b5a63; flex-shrink: 0; }
  .search-box input { flex: 1; min-width: 0; border: 0; background: transparent; font: inherit; font-size: 1rem; color: var(--ink); height: 48px; outline: none; appearance: none; -webkit-appearance: none; }
  .search-box input::placeholder { color: #4b5a63; opacity: 1; }
  .search-box input::-webkit-search-cancel-button { display: none; }
  .search-box:focus-within { box-shadow: 0 0 0 3px rgba(27, 79, 114, 0.2); }
  .clear-search { border: 0; background: #e6f0f5; color: #2c4859; border-radius: 50%; width: 28px; height: 28px; display: grid; place-items: center; cursor: pointer; flex-shrink: 0; }
  .search-scan { width: 40px; height: 40px; border: 0; background: #e6f0f5; color: var(--petrol); border-radius: 11px; display: grid; place-items: center; cursor: pointer; flex-shrink: 0; }

  .filter-scroll { display: flex; gap: 8px; overflow-x: auto; scrollbar-width: none; padding: 10px 0 4px; }
  .filter-scroll::-webkit-scrollbar { display: none; }
  .filter-chip { white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; border: 0; background: #fff; color: var(--ink); border-radius: 999px; padding: 9px 14px; min-height: 42px; font: inherit; font-size: 0.85rem; font-weight: 700; cursor: pointer; box-shadow: 0 2px 8px rgba(27, 79, 114, 0.05); }
  .filter-chip span { font-size: 0.78rem; color: var(--muted); }
  .filter-chip.active { background: var(--petrol); color: #fff; box-shadow: none; }
  .filter-chip.active span { color: rgba(255,255,255,0.88); }
  .filter-chip .badge-warn { background: var(--amber-strong-bg); color: var(--amber-strong-ink); border-radius: 99px; padding: 1px 7px; font-weight: 800; }
  .results-bar { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin: 2px 2px 8px; font-size: 0.84rem; color: var(--muted); font-weight: 600; }
  .pantry-card.picked { box-shadow: 0 0 0 2px rgba(27, 79, 114, 0.3), 0 2px 8px rgba(27, 79, 114, 0.06); }
  .pick-controls { position: relative; display: flex; align-items: center; justify-content: center; gap: 9px; min-height: 46px; min-width: 86px; padding: 3px 9px 3px 10px; border-radius: 13px; background: #f0f6f9; cursor: pointer; flex-shrink: 0; touch-action: manipulation; -webkit-user-select: none; user-select: none; }
  .pick-controls.checked { background: var(--ice); }
  .pick-input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; appearance: none; -webkit-appearance: none; }
  .pick-box { width: 30px; height: 30px; border-radius: 9px; background: #fff; color: transparent; display: grid; place-items: center; box-shadow: inset 0 0 0 2px #9fb9c8; transition: background 120ms ease, box-shadow 120ms ease, color 120ms ease; pointer-events: none; }
  .pick-controls.checked .pick-box { background: var(--petrol); color: #fff; box-shadow: none; }
  .pick-input:focus-visible ~ .pick-box { outline: 2px solid var(--petrol); outline-offset: 2px; }
  .pick-bar-wrap { position: fixed; left: 0; right: 0; bottom: 0; z-index: 45; background: rgba(255, 255, 255, 0.96); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); box-shadow: 0 -8px 26px rgba(27, 79, 114, 0.1); padding: 10px 12px calc(10px + env(safe-area-inset-bottom, 0px)); }
  .pick-bar { width: min(100%, 980px); margin: 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .pick-count { font-size: 0.88rem; color: var(--ink-soft); font-weight: 600; white-space: nowrap; }
  .pick-count strong { font-size: 1.1rem; font-weight: 800; color: var(--ink); font-variant-numeric: tabular-nums; }
  .pick-bar-actions { display: flex; align-items: center; gap: 8px; }
  .pick-bar-actions .secondary-btn, .pick-bar-actions .primary-btn { min-height: 48px; padding: 10px 16px; white-space: nowrap; }
  .sort-select select { border: 0; background: transparent; color: var(--ink-soft); font: inherit; font-weight: 700; font-size: 1rem; padding: 4px 2px; cursor: pointer; outline: none; }

  .pantry-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 9px; }
  .pantry-card { width: 100%; max-width: 100%; min-width: 0; background: #fff; border: 0; border-radius: 18px; padding: 10px 11px 10px 12px; display: flex; align-items: center; gap: 8px; box-shadow: 0 2px 8px rgba(27, 79, 114, 0.05); }
  .item-main { flex: 1; min-width: 0; border: 0; background: transparent; padding: 0; font: inherit; color: inherit; text-align: left; display: flex; align-items: center; gap: 11px; cursor: pointer; }
  .item-text { min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 3px; }
  .item-name { font-size: 0.95rem; font-weight: 700; line-height: 1.25; color: var(--ink); overflow-wrap: anywhere; }
  .item-meta-line { display: flex; align-items: center; flex-wrap: wrap; gap: 3px 6px; min-height: 18px; max-width: 100%; min-width: 0; }
  .item-meta { font-size: 0.76rem; font-weight: 500; color: var(--muted); line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex-shrink: 1; }
  .mini-status { display: inline-block; font-size: 0.69rem; font-weight: 800; border-radius: 999px; padding: 1px 7px; line-height: 1.5; flex-shrink: 0; }
  .mini-status.low { background: var(--amber-strong-bg); color: var(--amber-strong-ink); }
  .mini-status.out { background: var(--coral); color: #fff; }
  .card-controls { display: flex; align-items: center; gap: 3px; flex-shrink: 0; background: #f0f6f9; border-radius: 13px; padding: 3px; }
  .qty-btn { width: 38px; height: 40px; border: 0; background: #e6f0f5; color: var(--petrol); display: grid; place-items: center; border-radius: 10px; cursor: pointer; }
  .qty-btn:hover { background: #d8e8f2; }
  .qty-btn:disabled { opacity: 0.4; cursor: default; }
  .qty-value { min-width: 27px; text-align: center; font-weight: 800; font-size: 1.22rem; line-height: 1; color: var(--ink); font-variant-numeric: tabular-nums; }
  .qty-value.zero { color: var(--coral); }

  .pantry-loading { display: flex; flex-direction: column; gap: 10px; margin-top: 6px; }
  .pantry-loading-note { margin: 0 2px; font-size: 0.84rem; font-weight: 600; color: var(--muted); }
  .skeleton-card { pointer-events: none; animation: skeleton-pulse 1.4s ease-in-out infinite; }
  .skeleton-thumb { width: 46px; height: 46px; border-radius: 12px; background: var(--ice-soft); flex-shrink: 0; }
  .skeleton-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
  .skeleton-line { display: block; height: 11px; border-radius: 999px; background: var(--ice-soft); }
  .skeleton-name { width: min(62%, 180px); height: 13px; }
  .skeleton-meta { width: min(42%, 120px); }
  .skeleton-stepper { width: 86px; height: 46px; border-radius: 13px; background: #f0f6f9; flex-shrink: 0; }
  @keyframes skeleton-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.62; }
  }
  @media (prefers-reduced-motion: reduce) {
    .skeleton-card { animation: none; }
  }

  .card.empty-pantry { padding: 32px 22px 24px; text-align: center; margin-top: 10px; }
  .empty-art { margin: -4px auto 8px; width: fit-content; }
  .empty-pantry h2 { margin: 0; font-size: 1.3rem; letter-spacing: -0.03em; }
  .empty-pantry > p { max-width: 360px; margin: 8px auto 20px; color: var(--muted); font-size: 0.88rem; line-height: 1.5; }
  .empty-buttons { display: flex; flex-direction: column; gap: 9px; max-width: 320px; margin: 0 auto; }
  .demo-link { margin: 14px auto 0; font-size: 0.8rem; color: var(--muted); }

  .no-results { text-align: center; padding: 30px 20px; color: var(--muted); }
  .no-results h3 { margin: 10px 0 4px; color: var(--ink); font-size: 1rem; }
  .no-results p { margin: 0 0 14px; font-size: 0.84rem; }
  .inline-buttons { display: flex; justify-content: center; gap: 8px; flex-wrap: wrap; }
  .small { min-height: 40px; padding: 8px 13px; font-size: 0.83rem; }

  @media (min-width: 760px) {
    .pantry-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  }

  @media (min-width: 960px) {
    .pantry-page { padding-bottom: 60px; }
    .pantry-page.picking { padding-bottom: 110px; }
    .pick-bar-wrap { left: 248px; }
    .pantry-sticky { margin: 0 -40px 8px; padding: 0 40px 8px; }
    .pantry-sticky .sticky-page-header { min-height: 76px; padding: 16px 0 12px; }
    .pantry-sticky .filter-scroll { margin: 0 -40px; padding-left: 40px; padding-right: 40px; }
  }
</style>
