<script lang="ts">
  import { pantry } from '../lib/store';
  import { DATA_PROFILE } from '../lib/profile';
  import { toasts } from '../lib/toast';
  import { filterAndSortItems, stockStatus } from '../lib/pantry';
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
  <header class="sticky-page-header">
    <div class="header-title">
      <h1>Pantry</h1>
    </div>
    <div class="header-actions">
      <button type="button" class="icon-btn outlined" aria-label="Open shopping list" title="Shopping list" on:click={() => (showShoppingList = true)}>
        <Icon name="cart" size={20} />
      </button>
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
    <button type="button" class="action-card add-card" aria-label="Put away — scan items to add" on:click={() => onStartScan('add')}>
      <Icon name="plus" size={27} strokeWidth={2.5} />
      <span class="action-label">Put away</span>
    </button>
    <button type="button" class="action-card use-card" aria-label="Use an item — scan as you take it out" on:click={() => onStartScan('use')}>
      <Icon name="minus" size={27} strokeWidth={2.5} />
      <span class="action-label">Use</span>
    </button>
    <button type="button" class="action-card check-card" aria-label="Check stock — scan at the store without changing counts" on:click={() => onStartScan('check')}>
      <Icon name="barcode" size={27} strokeWidth={2.2} />
      <span class="action-label">Check</span>
    </button>
  </section>

  {#if allCount === 0}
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
  .dev-profile-banner { display: flex; align-items: center; gap: 8px; background: #fff2cf; color: #5c3b05; border: 0; border-radius: 12px; padding: 9px 12px; margin: -6px 0 12px; font-size: 0.78rem; }

  .action-cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; }
  .action-card {
    border: 0;
    border-radius: 18px;
    min-height: 100px;
    padding: 13px 12px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: space-between;
    text-align: left;
    font: inherit;
    cursor: pointer;
    transition: transform 120ms ease;
  }
  .action-card:active { transform: scale(0.98); }
  .add-card { background: var(--petrol); color: #fff; }
  .use-card { background: var(--coral); color: #fff; }
  .check-card { background: var(--ice); color: var(--petrol); }
  .action-label { font-size: 1.06rem; font-weight: 800; letter-spacing: -0.015em; line-height: 1.1; }

  .restock-banner { display: flex; align-items: center; gap: 11px; background: #fff; border: 0; border-radius: 16px; padding: 10px 12px; margin-bottom: 12px; box-shadow: 0 2px 8px rgba(27, 79, 114, 0.05); }
  .restock-icon { width: 38px; height: 38px; border-radius: 11px; background: #fbe6e1; color: var(--coral); display: grid; place-items: center; flex-shrink: 0; }
  .restock-copy { border: 0; background: none; padding: 0; font: inherit; text-align: left; flex: 1; display: flex; flex-direction: column; cursor: pointer; min-height: 40px; justify-content: center; }
  .restock-copy strong { font-size: 0.89rem; font-weight: 700; color: var(--ink); }
  .restock-copy span { font-size: 0.77rem; color: var(--muted); margin-top: 1px; }
  .restock-link { border: 0; background: var(--ice-soft); color: var(--petrol); border-radius: 999px; padding: 9px 15px; min-height: 40px; font: inherit; font-weight: 800; font-size: 0.82rem; cursor: pointer; }

  .inventory-controls { margin-top: 2px; }
  .search-box { display: flex; align-items: center; gap: 9px; background: #fff; border: 0; border-radius: 16px; padding: 0 7px 0 14px; min-height: 50px; box-shadow: 0 2px 8px rgba(27, 79, 114, 0.05); }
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
  .results-bar { display: flex; justify-content: space-between; align-items: center; margin: 6px 2px 8px; font-size: 0.84rem; color: var(--muted); font-weight: 600; }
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
    .action-cards { max-width: none; gap: 14px; margin-bottom: 18px; }
    .action-card { min-height: 112px; padding: 16px; }
    .action-label { font-size: 1.15rem; }
    .pantry-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  }
</style>
