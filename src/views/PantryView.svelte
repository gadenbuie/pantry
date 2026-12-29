<script lang="ts">
  import { pantry } from '../lib/store';
  import { DATA_PROFILE } from '../lib/profile';
  import { toasts } from '../lib/toast';
  import { filterAndSortItems, stockStatus, statusLabel } from '../lib/pantry';
  import type { PantryFilter, PantryItem, PantrySort, ScanMode } from '../lib/types';
  import Icon from '../components/Icon.svelte';
  import ItemImage from '../components/ItemImage.svelte';
  import ShoppingListSheet from '../components/ShoppingListSheet.svelte';

  export let onStartScan: (mode: ScanMode) => void;
  export let onManualAdd: (initialName?: string) => void;
  export let onOpenItem: (id: string) => void;
  export let onOpenSettings: () => void;
  export let onLoadDemo: () => void;

  let query = '';
  let filter: PantryFilter = 'all';
  let sort: PantrySort = 'name';
  let showShoppingList = false;
  let searchInput: HTMLInputElement;

  $: allCount = $pantry.items.length;
  $: outCount = $pantry.items.filter((item) => stockStatus(item) === 'out').length;
  $: lowCount = $pantry.items.filter((item) => stockStatus(item) === 'low').length;
  $: needCount = outCount + lowCount;
  $: visibleItems = filterAndSortItems($pantry.items, $pantry.movements, { query, filter, sort });

  function quickAdjust(item: PantryItem, delta: number, event: MouseEvent) {
    event.stopPropagation();
    const movement = pantry.adjustItem(item.id, delta, 'manual');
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
  }

  function setNeedFilter() {
    filter = filter === 'need' ? 'all' : 'need';
  }
</script>

<div class="page pantry-page">
  <header class="pantry-header">
    <div>
      <div class="brand-mark"><span class="brand-dot"></span> PANTRY</div>
      <h1>What's in your kitchen</h1>
      <p>{allCount === 0 ? 'Scan, track, and shop with confidence.' : `${allCount} ${allCount === 1 ? 'item' : 'items'} tracked · ${$pantry.items.reduce((sum, item) => sum + item.quantity, 0)} total in stock`}</p>
    </div>
    <div class="header-actions">
      <button type="button" class="icon-btn outlined" aria-label="Add item manually" title="Add manually" on:click={() => onManualAdd()}>
        <Icon name="plus" size={21} />
      </button>
      <button type="button" class="icon-btn outlined" aria-label="Settings and backup" on:click={onOpenSettings}>
        <Icon name="settings" size={20} />
      </button>
    </div>
  </header>

  {#if DATA_PROFILE === 'dev'}
    <div class="dev-profile-banner" role="note">
      <Icon name="alert" size={16} />
      <span><strong>Dev data</strong> · Stored separately from your personal pantry</span>
    </div>
  {/if}

  <section class="action-cards" aria-label="Quick scan actions">
    <button type="button" class="action-card add-card" on:click={() => onStartScan('add')}>
      <span class="action-icon"><Icon name="plus" size={23} strokeWidth={2.4} /></span>
      <span class="action-copy">
        <strong>Put away</strong>
        <small>Scan items to add</small>
      </span>
      <Icon name="chevron-right" size={18} className="action-arrow" />
    </button>
    <button type="button" class="action-card use-card" on:click={() => onStartScan('use')}>
      <span class="action-icon"><Icon name="minus" size={23} strokeWidth={2.4} /></span>
      <span class="action-copy">
        <strong>Use an item</strong>
        <small>Scan as you take it out</small>
      </span>
      <Icon name="chevron-right" size={18} className="action-arrow" />
    </button>
  </section>

  {#if allCount === 0}
    <section class="empty-pantry card">
      <div class="empty-art" aria-hidden="true">
        <svg viewBox="0 0 120 120" width="112" height="112">
          <circle cx="60" cy="60" r="54" fill="#e6f0e9"/>
          <rect x="35" y="40" width="50" height="56" rx="11" fill="#fff" stroke="#1f5a43" stroke-width="3"/>
          <rect x="31" y="31" width="58" height="13" rx="5" fill="#efb35b" stroke="#1f5a43" stroke-width="3"/>
          <path d="M47 54v30M56 54v30M66 54v30M74 54v30" stroke="#1f5a43" stroke-width="3" stroke-linecap="round"/>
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
    {#if needCount > 0}
      <section class="restock-banner">
        <div class="restock-icon"><Icon name="cart" size={20} /></div>
        <button type="button" class="restock-copy" on:click={setNeedFilter}>
          <strong>{needCount} {needCount === 1 ? 'item needs' : 'items need'} restocking</strong>
          <span>{outCount} out · {lowCount} running low</span>
        </button>
        <button type="button" class="restock-link" on:click={() => (showShoppingList = true)}>List</button>
      </section>
    {/if}

    <section class="inventory-controls">
      <div class="search-row">
        <div class="search-box">
          <Icon name="search" size={19} />
          <input bind:this={searchInput} type="search" bind:value={query} placeholder="Search your pantry…" aria-label="Search your pantry" />
          {#if query}
            <button type="button" class="clear-search" aria-label="Clear search" on:click={() => (query = '')}><Icon name="close" size={16} /></button>
          {/if}
          <button type="button" class="search-scan" aria-label="Scan barcode to check stock" title="Scan to check stock" on:click={() => onStartScan('check')}>
            <Icon name="barcode" size={21} />
          </button>
        </div>
      </div>
      <p class="search-hint">Tip: tap the barcode icon to check stock with your camera at the store.</p>

      <div class="filter-scroll" role="group" aria-label="Filter items">
        <button type="button" class="filter-chip" class:active={filter === 'all'} on:click={() => (filter = 'all')}>All <span>{allCount}</span></button>
        <button type="button" class="filter-chip" class:active={filter === 'need'} on:click={() => (filter = 'need')}>Need to buy {#if needCount}<span class="badge-warn">{needCount}</span>{/if}</button>
        <button type="button" class="filter-chip" class:active={filter === 'low'} on:click={() => (filter = 'low')}>Low</button>
        <button type="button" class="filter-chip" class:active={filter === 'out'} on:click={() => (filter = 'out')}>Out</button>
      </div>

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
    </section>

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
          <article class="pantry-card status-{status}">
            <button type="button" class="item-main" on:click={() => onOpenItem(item.id)}>
              <ItemImage image={item.image} name={item.name} />
              <div class="item-text">
                <strong class="item-name">{item.name}</strong>
                {#if item.brand || item.size}
                  <span class="item-meta">{[item.brand, item.size].filter(Boolean).join(' · ')}</span>
                {/if}
                {#if status !== 'ok'}
                  <span class="mini-status {status}">{statusLabel(status)}</span>
                {/if}
              </div>
            </button>
            <div class="card-controls">
              <button type="button" class="qty-btn minus" aria-label="Use one {item.name}" disabled={item.quantity === 0} on:click={(e) => quickAdjust(item, -1, e)}>
                <Icon name="minus" size={17} strokeWidth={2.4} />
              </button>
              <span class="qty-value" class:zero={item.quantity === 0} aria-label="{item.quantity} in stock">{item.quantity}</span>
              <button type="button" class="qty-btn plus" aria-label="Add one {item.name}" on:click={(e) => quickAdjust(item, 1, e)}>
                <Icon name="plus" size={17} strokeWidth={2.4} />
              </button>
            </div>
          </article>
        {/each}
      </div>
    {/if}
  {/if}
</div>

{#if showShoppingList}
  <ShoppingListSheet onClose={() => (showShoppingList = false)} onScanAdd={() => { showShoppingList = false; onStartScan('add'); }} />
{/if}

<style>
  .dev-profile-banner { display: flex; align-items: center; gap: 8px; background: #fff4d8; color: #6b4b0e; border: 1px solid #f1ddb0; border-radius: 12px; padding: 9px 12px; margin: -8px 0 14px; font-size: 0.78rem; }
  .pantry-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; margin-bottom: 22px; }
  .brand-mark { display: flex; align-items: center; gap: 7px; font-size: 0.72rem; font-weight: 800; letter-spacing: 0.14em; color: var(--green); margin-bottom: 7px; }
  .brand-dot { width: 8px; height: 8px; border-radius: 50%; background: #e7aa48; }
  h1 { margin: 0; font-size: clamp(1.65rem, 5vw, 2.1rem); letter-spacing: -0.04em; line-height: 1.12; }
  .pantry-header p { margin: 6px 0 0; color: var(--muted); font-size: 0.88rem; }
  .header-actions { display: flex; gap: 8px; padding-top: 14px; }

  .action-cards { display: grid; grid-template-columns: 1fr 1fr; gap: 11px; margin-bottom: 16px; }
  .action-card {
    border: 0;
    border-radius: 20px;
    padding: 16px 14px;
    min-height: 88px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
    text-align: left;
    font: inherit;
    cursor: pointer;
    position: relative;
    transition: transform 120ms ease, box-shadow 120ms ease;
  }
  .action-card:active { transform: scale(0.985); }
  .add-card { background: var(--green); color: #fff; box-shadow: 0 8px 22px rgba(31, 90, 67, 0.2); }
  .use-card { background: #f8e8dc; color: #6f381d; border: 1px solid #efd4c0; }
  .action-icon { width: 36px; height: 36px; border-radius: 11px; display: grid; place-items: center; background: rgba(255,255,255,0.17); }
  .use-card .action-icon { background: rgba(199, 98, 47, 0.12); color: #b25b2d; }
  .action-copy { display: flex; flex-direction: column; gap: 2px; padding-right: 10px; }
  .action-copy strong { font-size: 1.05rem; letter-spacing: -0.02em; }
  .action-copy small { font-size: 0.76rem; opacity: 0.8; line-height: 1.25; }
  .action-card :global(.action-arrow) { position: absolute; right: 12px; bottom: 16px; opacity: 0.45; }

  .restock-banner { display: flex; align-items: center; gap: 11px; background: #fff5df; border: 1px solid #f3dfb5; border-radius: 16px; padding: 11px 12px; margin-bottom: 16px; }
  .restock-icon { width: 38px; height: 38px; border-radius: 11px; background: #fbe6b9; color: #8a5a0c; display: grid; place-items: center; flex-shrink: 0; }
  .restock-copy { border: 0; background: none; padding: 0; font: inherit; text-align: left; flex: 1; display: flex; flex-direction: column; cursor: pointer; min-height: 38px; justify-content: center; }
  .restock-copy strong { font-size: 0.87rem; color: #553914; }
  .restock-copy span { font-size: 0.76rem; color: #8b6b3b; margin-top: 1px; }
  .restock-link { border: 0; background: #fff; color: #6f4b15; border-radius: 10px; padding: 9px 13px; min-height: 38px; font: inherit; font-weight: 700; font-size: 0.8rem; cursor: pointer; }

  .inventory-controls { margin-top: 4px; }
  .search-box { display: flex; align-items: center; gap: 9px; background: #fff; border: 1px solid var(--line); border-radius: 16px; padding: 0 6px 0 14px; min-height: 52px; box-shadow: 0 2px 8px rgba(25, 40, 30, 0.025); }
  .search-box > :global(svg) { color: #7d8981; flex-shrink: 0; }
  .search-box input { flex: 1; min-width: 0; border: 0; background: transparent; font: inherit; font-size: 1rem; color: var(--ink); height: 50px; outline: none; appearance: none; -webkit-appearance: none; }
  .search-box input::-webkit-search-cancel-button { display: none; }
  .search-box:focus-within { border-color: #7aa88e; box-shadow: 0 0 0 3px rgba(31, 90, 67, 0.1); }
  .clear-search { border: 0; background: #eef0ec; color: #667269; border-radius: 50%; width: 28px; height: 28px; display: grid; place-items: center; cursor: pointer; flex-shrink: 0; }
  .search-scan { width: 42px; height: 42px; border: 0; background: #edf4ef; color: var(--green); border-radius: 11px; display: grid; place-items: center; cursor: pointer; flex-shrink: 0; }
  .search-hint { margin: 6px 3px 0; font-size: 0.73rem; color: var(--muted); }

  .filter-scroll { display: flex; gap: 7px; overflow-x: auto; scrollbar-width: none; padding: 12px 0 6px; }
  .filter-scroll::-webkit-scrollbar { display: none; }
  .filter-chip { white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--line); background: #fff; color: var(--ink-soft); border-radius: 999px; padding: 9px 13px; min-height: 38px; font: inherit; font-size: 0.82rem; font-weight: 650; cursor: pointer; }
  .filter-chip span { font-size: 0.75rem; color: var(--muted); }
  .filter-chip.active { background: #1f5a43; color: #fff; border-color: #1f5a43; }
  .filter-chip.active span { color: rgba(255,255,255,0.8); }
  .filter-chip .badge-warn { background: #f7e2b5; color: #764e0b; border-radius: 99px; padding: 1px 6px; }
  .results-bar { display: flex; justify-content: space-between; align-items: center; margin: 6px 2px 10px; font-size: 0.78rem; color: var(--muted); }
  .sort-select select { border: 0; background: transparent; color: var(--ink-soft); font: inherit; font-weight: 650; font-size: 0.8rem; padding: 5px 2px; cursor: pointer; outline: none; }

  .pantry-grid { display: grid; grid-template-columns: 1fr; gap: 9px; }
  .pantry-card { background: #fff; border: 1px solid var(--line-soft); border-radius: 18px; padding: 11px 11px 11px 12px; display: flex; align-items: center; gap: 8px; box-shadow: 0 2px 7px rgba(25, 40, 30, 0.025); }
  .pantry-card.status-out { background: #fffafa; border-color: #f4dcd7; }
  .pantry-card.status-low { border-color: #f1e4c8; }
  .item-main { flex: 1; min-width: 0; border: 0; background: transparent; padding: 0; font: inherit; color: inherit; text-align: left; display: flex; align-items: center; gap: 12px; cursor: pointer; }
  .item-text { min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; }
  .item-name { font-size: 0.94rem; line-height: 1.25; overflow-wrap: anywhere; }
  .item-meta { font-size: 0.75rem; color: var(--muted); line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
  .mini-status { display: inline-block; font-size: 0.69rem; font-weight: 700; border-radius: 999px; padding: 2px 7px; margin-top: 3px; }
  .mini-status.low { background: #fbf0d6; color: #8b5b11; }
  .mini-status.out { background: #fbe6e2; color: #a53c2c; }
  .card-controls { display: flex; align-items: center; gap: 2px; flex-shrink: 0; background: #f4f5f1; border-radius: 12px; padding: 2px; }
  .qty-btn { width: 34px; height: 38px; border: 0; background: transparent; color: var(--green); display: grid; place-items: center; border-radius: 10px; cursor: pointer; }
  .qty-btn:hover { background: #fff; }
  .qty-btn:disabled { opacity: 0.28; cursor: default; }
  .qty-value { min-width: 25px; text-align: center; font-weight: 800; font-size: 1rem; font-variant-numeric: tabular-nums; }
  .qty-value.zero { color: var(--danger); }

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
    .action-cards { max-width: 660px; }
    .action-card { flex-direction: row; align-items: center; padding: 18px; min-height: 92px; }
    .action-card :global(.action-arrow) { position: static; margin-left: auto; opacity: 0.6; }
    .pantry-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 11px; }
  }
</style>
