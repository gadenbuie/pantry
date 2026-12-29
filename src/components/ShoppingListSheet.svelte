<script lang="ts">
  import { pantry } from '../lib/store';
  import { shoppingListText, stockStatus } from '../lib/pantry';
  import { toasts } from '../lib/toast';
  import Icon from './Icon.svelte';
  import Sheet from './Sheet.svelte';

  export let onClose: () => void;
  export let onScanAdd: () => void;

  $: needed = $pantry.items
    .filter((item) => stockStatus(item) !== 'ok')
    .sort((a, b) => (stockStatus(a) === 'out' ? 0 : 1) - (stockStatus(b) === 'out' ? 0 : 1) || a.name.localeCompare(b.name));

  async function copyList() {
    try {
      await navigator.clipboard.writeText(shoppingListText(needed));
      toasts.push({ text: 'Grocery list copied' }, 2200);
    } catch {
      toasts.push({ text: 'Could not copy automatically', detail: 'Try the Share button instead.' });
    }
  }

  async function shareList() {
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Grocery list', text: shoppingListText(needed) });
        return;
      } catch (error) {
        if ((error as DOMException)?.name === 'AbortError') return;
      }
    }
    await copyList();
  }
</script>

<Sheet title="Shopping list" subtitle={needed.length ? `${needed.length} items need restocking` : 'You’re all stocked up'} onClose={onClose}>
  {#if needed.length === 0}
    <div class="all-good">
      <div class="good-icon"><Icon name="check-circle" size={32} /></div>
      <h3>Nothing needs restocking</h3>
      <p>Items appear here automatically when they run low or reach zero.</p>
    </div>
  {:else}
    <div class="list-actions">
      <button type="button" class="secondary-btn" on:click={copyList}><Icon name="copy" size={17} /> Copy</button>
      <button type="button" class="secondary-btn" on:click={shareList}><Icon name="share" size={17} /> Share list</button>
    </div>
    <ul class="shopping-items">
      {#each needed as item (item.id)}
        <li>
          <span class="status-dot {stockStatus(item)}"></span>
          <div class="shop-copy">
            <strong>{item.name}</strong>
            {#if item.brand || item.size}<span>{[item.brand, item.size].filter(Boolean).join(' · ')}</span>{/if}
          </div>
          <span class="stock-note {stockStatus(item)}">{stockStatus(item) === 'out' ? 'Out' : `${item.quantity} left`}</span>
        </li>
      {/each}
    </ul>
  {/if}
  <button type="button" class="primary-btn full scan-bought-btn" on:click={onScanAdd}>
    <Icon name="scan" size={19} /> Scan groceries to add
  </button>
</Sheet>

<style>
  .list-actions { display: grid; grid-template-columns: 1fr 1.5fr; gap: 10px; margin-bottom: 16px; }
  .shopping-items { list-style: none; margin: 0; padding: 0; }
  .shopping-items li { display: flex; align-items: center; gap: 11px; padding: 12px 2px; border-bottom: 1px solid var(--line-soft); }
  .status-dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; }
  .status-dot.out { background: #d4543f; }
  .status-dot.low { background: #e2a32f; }
  .shop-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .shop-copy strong { font-size: 0.93rem; overflow-wrap: anywhere; }
  .shop-copy span { font-size: 0.78rem; color: var(--muted); margin-top: 2px; }
  .stock-note { font-size: 0.78rem; font-weight: 700; border-radius: 999px; padding: 4px 9px; }
  .stock-note.out { background: #fbe6e2; color: #a53c2c; }
  .stock-note.low { background: #fbf0d6; color: #8b5b11; }
  .scan-bought-btn { margin-top: 20px; }
  .all-good { text-align: center; padding: 24px 12px 18px; }
  .good-icon { width: 64px; height: 64px; border-radius: 20px; background: #e6f0f5; color: var(--petrol); display: grid; place-items: center; margin: 0 auto 12px; }
  .all-good h3 { margin: 0 0 6px; font-size: 1.05rem; }
  .all-good p { margin: 0; color: var(--muted); font-size: 0.86rem; line-height: 1.45; }
</style>
