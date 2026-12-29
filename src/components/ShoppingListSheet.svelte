<script lang="ts">
  import { pantry } from '../lib/store';
  import { shoppingList, selectedShoppingItems } from '../lib/shoppingList';
  import { shoppingListText, stockStatus } from '../lib/pantry';
  import { toasts } from '../lib/toast';
  import Icon from './Icon.svelte';
  import Sheet from './Sheet.svelte';

  export let onClose: () => void;
  export let onScanAdd: () => void;
  export let onPickItems: () => void = () => {};

  $: selected = selectedShoppingItems($pantry.items, $shoppingList);

  async function copyList() {
    try {
      await navigator.clipboard.writeText(shoppingListText(selected));
      toasts.push({ text: 'Grocery list copied' }, 2200);
    } catch {
      toasts.push({ text: 'Could not copy automatically', detail: 'Try the Share button instead.' });
    }
  }

  async function shareList() {
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Grocery list', text: shoppingListText(selected) });
        return;
      } catch (error) {
        if ((error as DOMException)?.name === 'AbortError') return;
      }
    }
    await copyList();
  }

  function clearPicks() {
    shoppingList.clear();
    toasts.push({ text: 'Shopping list cleared' }, 2000);
  }
</script>

<Sheet
  title="Shopping list"
  subtitle={selected.length ? `${selected.length} ${selected.length === 1 ? 'item' : 'items'} selected` : 'No items picked yet'}
  onClose={onClose}
>
  {#if selected.length === 0}
    <div class="all-good">
      <div class="good-icon"><Icon name="cart" size={32} /></div>
      <h3>Your list is empty</h3>
      <p>Pick any items from your pantry to put them on the list — low or out items aren’t added automatically.</p>
      <button type="button" class="primary-btn full" on:click={onPickItems}>
        <Icon name="check" size={19} /> Pick items from pantry
      </button>
    </div>
  {:else}
    <div class="list-actions">
      <button type="button" class="secondary-btn" on:click={copyList}><Icon name="copy" size={17} /> Copy</button>
      <button type="button" class="secondary-btn" on:click={shareList}><Icon name="share" size={17} /> Share list</button>
    </div>
    <button type="button" class="pick-more-btn" on:click={onPickItems}>
      <Icon name="check" size={18} /> Add or remove items in pantry
    </button>
    <ul class="shopping-items">
      {#each selected as item (item.id)}
        {@const status = stockStatus(item)}
        <li>
          <span class="status-dot {status}" class:ok={status === 'ok'}></span>
          <div class="shop-copy">
            <strong>{item.name}</strong>
            {#if item.brand || item.size}<span>{[item.brand, item.size].filter(Boolean).join(' · ')}</span>{/if}
          </div>
          <span class="stock-note {status}">{status === 'out' ? 'Out' : status === 'low' ? `${item.quantity} left` : `${item.quantity} in stock`}</span>
          <button type="button" class="remove-btn" aria-label="Remove {item.name} from shopping list" on:click={() => shoppingList.remove(item.id)}>
            <Icon name="close" size={17} />
          </button>
        </li>
      {/each}
    </ul>
    <div class="list-footer-row">
      <button type="button" class="text-btn" on:click={clearPicks}>Clear list</button>
    </div>
  {/if}
  <button type="button" class="primary-btn full scan-bought-btn" on:click={onScanAdd}>
    <Icon name="scan" size={19} /> Scan groceries to add
  </button>
</Sheet>

<style>
  .list-actions { display: grid; grid-template-columns: 1fr 1.5fr; gap: 10px; margin-bottom: 10px; }
  .pick-more-btn { width: 100%; display: flex; align-items: center; justify-content: center; gap: 8px; border: 0; background: #e6f0f5; color: var(--petrol); border-radius: 13px; min-height: 46px; padding: 10px 14px; font: inherit; font-size: 0.88rem; font-weight: 700; cursor: pointer; margin-bottom: 10px; }
  .pick-more-btn:hover { background: #d9e9f2; }
  .shopping-items { list-style: none; margin: 0; padding: 0; }
  .shopping-items li { display: flex; align-items: center; gap: 10px; padding: 10px 0; border-bottom: 1px solid var(--line-soft); }
  .shopping-items li:last-child { border-bottom: 0; }
  .status-dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; }
  .status-dot.out { background: #d4543f; }
  .status-dot.low { background: #e2a32f; }
  .status-dot.ok { background: var(--petrol); opacity: 0.35; }
  .shop-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .shop-copy strong { font-size: 0.93rem; overflow-wrap: anywhere; }
  .shop-copy span { font-size: 0.78rem; color: var(--muted); margin-top: 2px; }
  .stock-note { font-size: 0.76rem; font-weight: 700; border-radius: 999px; padding: 4px 9px; white-space: nowrap; flex-shrink: 0; }
  .stock-note.out { background: #fbe6e2; color: #a53c2c; }
  .stock-note.low { background: #fbf0d6; color: #8b5b11; }
  .stock-note.ok { background: #eef5f9; color: var(--ink-soft); }
  .remove-btn { width: 40px; height: 40px; border: 0; border-radius: 12px; background: #f0f5f8; color: var(--muted); display: grid; place-items: center; cursor: pointer; flex-shrink: 0; }
  .remove-btn:hover { color: var(--danger); background: #fbe6e2; }
  .list-footer-row { display: flex; justify-content: flex-end; margin-top: 4px; }
  .scan-bought-btn { margin-top: 14px; }
  .all-good { text-align: center; padding: 20px 8px 10px; }
  .good-icon { width: 64px; height: 64px; border-radius: 20px; background: #e6f0f5; color: var(--petrol); display: grid; place-items: center; margin: 0 auto 12px; }
  .all-good h3 { margin: 0 0 6px; font-size: 1.05rem; }
  .all-good p { margin: 0 auto 18px; max-width: 360px; color: var(--muted); font-size: 0.86rem; line-height: 1.45; }
</style>
