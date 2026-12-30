<script lang="ts">
  import { activePantry } from '../lib/store';
  import { formatQuantity, formatRelativeTime, statusLabel, stockStatus, usageForItem } from '../lib/pantry';
  import { toasts } from '../lib/toast';
  import Icon from './Icon.svelte';
  import ItemImage from './ItemImage.svelte';
  import Sheet from './Sheet.svelte';

  export let itemId: string;
  export let onClose: () => void;

  let editing = false;
  let confirmDelete = false;
  let name = '';
  let brand = '';
  let size = '';
  let barcode = '';
  let threshold = 1;
  let editReady = false;

  $: item = $activePantry.items.find((entry) => entry.id === itemId);
  $: history = $activePantry.movements.filter((entry) => entry.itemId === itemId).slice(0, 8);
  $: stats = item ? usageForItem(item, $activePantry.movements) : null;
  $: status = item ? stockStatus(item) : 'ok';
  $: if (item && !editReady) {
    editReady = true;
    name = item.name;
    brand = item.brand;
    size = item.size;
    barcode = item.barcode ?? '';
    threshold = item.lowThreshold;
  }

  async function adjust(delta: number) {
    if (!item) return;
    try {
      const movement = await activePantry.adjustItem(item.id, delta, 'manual');
      if (movement) {
        toasts.push(
          {
            text: `${delta > 0 ? 'Added' : 'Used'} ${Math.abs(delta)} · ${item.name}`,
            detail: `${movement.quantityAfter} now in pantry`,
            undoMovementId: movement.id
          },
          3000
        );
      }
    } catch {
      toasts.push({ text: 'Could not update that item' }, 2600);
    }
  }

  async function undo(movementId: string) {
    try {
      if (await activePantry.undoMovement(movementId)) {
        toasts.push({ text: 'Change undone' }, 2000);
      }
    } catch {
      toasts.push({ text: 'Could not undo that change' }, 2600);
    }
  }

  async function saveEdits() {
    if (!item || !name.trim()) return;
    const duplicate = barcode.trim()
      ? $activePantry.items.find((entry) => entry.id !== item.id && entry.barcode === barcode.trim())
      : undefined;
    if (duplicate) {
      toasts.push({ text: `That barcode is already linked to ${duplicate.name}` });
      return;
    }
    try {
      await activePantry.updateItem(item.id, { name, brand, size, barcode, lowThreshold: threshold });
      editing = false;
      toasts.push({ text: 'Item updated' }, 2200);
    } catch {
      toasts.push({ text: 'Could not update that item' }, 2600);
    }
  }

  async function removeItem() {
    if (!item) return;
    try {
      await activePantry.deleteItem(item.id);
      toasts.push({ text: `Removed ${item.name} from pantry` }, 2600);
      onClose();
    } catch {
      toasts.push({ text: 'Could not remove that item' }, 2600);
    }
  }
</script>

{#if item}
  <Sheet title={item.name} subtitle={[item.brand, item.size].filter(Boolean).join(' · ') || 'Pantry item'} onClose={onClose}>
    <div class="detail-top">
      <ItemImage image={item.image} name={item.name} size="lg" />
      <div class="stock-summary">
        <div class="count-line"><strong>{item.quantity}</strong><span>in pantry</span></div>
        <span class="status-chip {status}">{statusLabel(status)}</span>
        {#if item.lowThreshold > 0}<small>Alert at {item.lowThreshold} or fewer</small>{/if}
      </div>
    </div>

    <div class="quick-adjust-grid">
      <button type="button" class="use-quick" disabled={item.quantity === 0} on:click={() => void adjust(-1)}>
        <Icon name="minus" size={20} />
        <span>Use 1</span>
      </button>
      <button type="button" class="add-quick" on:click={() => void adjust(1)}>
        <Icon name="plus" size={20} />
        <span>Add 1</span>
      </button>
    </div>

    <div class="insight-strip">
      <div>
        <span>Weekly pace</span>
        <strong>{stats ? formatQuantity(stats.weeklyAverage) : '0'}<small> / wk</small></strong>
      </div>
      <div>
        <span>Last 7 days</span>
        <strong>{stats?.last7Days ?? 0}</strong>
      </div>
      <div>
        <span>At this pace</span>
        <strong>
          {#if stats?.estimatedDaysLeft !== null && stats?.estimatedDaysLeft !== undefined}
            {stats.estimatedDaysLeft === 0 ? 'Out today' : `~${stats.estimatedDaysLeft}d`}
          {:else}
            —
          {/if}
        </strong>
      </div>
    </div>
    <p class="insight-caption">Weekly pace is your average over the last 4 weeks from tracked “Use” actions.</p>

    <div class="meta-row">
      <span><Icon name="barcode" size={15} /> {item.barcode || 'No barcode linked'}</span>
      <button type="button" class="link-btn" on:click={() => (editing = !editing)}>
        <Icon name="edit" size={15} /> {editing ? 'Cancel edit' : 'Edit details'}
      </button>
    </div>

    {#if editing}
      <div class="edit-panel">
        <label class="field">
          <span>Name</span>
          <input type="text" bind:value={name} />
        </label>
        <div class="two-col">
          <label class="field"><span>Brand</span><input type="text" bind:value={brand} /></label>
          <label class="field"><span>Size</span><input type="text" bind:value={size} /></label>
        </div>
        <div class="two-col">
          <label class="field"><span>Barcode</span><input type="text" inputmode="numeric" bind:value={barcode} /></label>
          <label class="field"><span>Low-stock alert at</span><input type="number" inputmode="numeric" min="0" max="999" bind:value={threshold} /></label>
        </div>
        <button type="button" class="primary-btn full" on:click={() => void saveEdits()}>Save changes</button>
      </div>
    {/if}

    <div class="history-section">
      <h3>Recent activity</h3>
      {#if history.length === 0}
        <p class="muted-copy">No activity yet. Tap Add 1 or Use 1 above.</p>
      {:else}
        <ul class="history-list">
          {#each history as entry (entry.id)}
            <li class:muted={entry.undone}>
              <span class="delta-badge {entry.delta > 0 ? 'pos' : 'neg'}">{entry.delta > 0 ? '+' : ''}{entry.delta}</span>
              <div class="history-copy">
                <strong>{entry.undone ? 'Undone' : entry.delta > 0 ? 'Added' : 'Used'}</strong>
                <span>{formatRelativeTime(entry.timestamp)} · {entry.quantityAfter} left</span>
              </div>
              {#if !entry.undone && !entry.undoOf}
                <button type="button" class="undo-btn" on:click={() => void undo(entry.id)}>Undo</button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>

    <div class="danger-zone">
      {#if confirmDelete}
        <div class="delete-confirm">
          <span>Remove from pantry? History is kept.</span>
          <div>
            <button type="button" class="secondary-btn small" on:click={() => (confirmDelete = false)}>Cancel</button>
            <button type="button" class="danger-btn small" on:click={() => void removeItem()}>Remove</button>
          </div>
        </div>
      {:else}
        <button type="button" class="text-btn danger-text" on:click={() => (confirmDelete = true)}>
          <Icon name="trash" size={16} /> Remove item
        </button>
      {/if}
    </div>
  </Sheet>
{/if}

<style>
  .detail-top { display: flex; align-items: center; gap: 16px; }
  .stock-summary { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
  .count-line { display: flex; align-items: baseline; gap: 7px; }
  .count-line strong { font-size: 2.2rem; letter-spacing: -0.04em; line-height: 1; }
  .count-line span { color: var(--muted); font-size: 0.88rem; }
  .status-chip { font-size: 0.75rem; font-weight: 800; padding: 4px 10px; border-radius: 999px; background: #e6f0f5; color: #1b4f72; }
  .status-chip.low { background: #f7c948; color: #4f3000; }
  .status-chip.out { background: #c83c2a; color: #fff; }
  .stock-summary small { font-size: 0.75rem; color: var(--muted); }
  .quick-adjust-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 20px; }
  .quick-adjust-grid button { min-height: 54px; border-radius: 15px; font: inherit; font-weight: 800; font-size: 1rem; border: 0; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 7px; }
  .use-quick { background: #fbe6e1; color: #a82c1b;  }
  .add-quick { background: var(--green); color: #fff; }
  .quick-adjust-grid button:disabled { opacity: 0.4; cursor: default; }
  .insight-strip { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 18px; background: var(--surface-muted); border-radius: 16px; padding: 13px 10px; text-align: center; }
  .insight-strip div { display: flex; flex-direction: column; gap: 5px; }
  .insight-strip span { font-size: 0.72rem; color: var(--muted); }
  .insight-strip strong { font-size: 1.12rem; letter-spacing: -0.02em; }
  .insight-strip small { font-size: 0.74rem; font-weight: 500; color: var(--muted); }
  .insight-caption { margin: 8px 2px 0; font-size: 0.73rem; color: var(--muted); line-height: 1.4; }
  .meta-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-top: 18px; padding: 12px 0; border-top: 1px solid var(--line-soft); border-bottom: 1px solid var(--line-soft); font-size: 0.8rem; color: var(--muted); }
  .meta-row > span, .link-btn { display: flex; align-items: center; gap: 5px; }
  .link-btn { border: 0; background: none; color: var(--green); font: inherit; font-weight: 650; cursor: pointer; min-height: 32px; }
  .edit-panel { display: flex; flex-direction: column; gap: 12px; background: var(--surface-muted); border-radius: 16px; padding: 14px; margin-top: 12px; }
  .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .field { display: flex; flex-direction: column; gap: 5px; }
  .field span { font-size: 0.8rem; font-weight: 650; }
  .field input { min-height: 44px; border: 0; border-radius: 11px; padding: 8px 11px; font: inherit; font-size: 1rem; color: var(--ink); background: #eef4f8; appearance: none; -webkit-appearance: none; box-shadow: none; min-width: 0; width: 100%; }
  .history-section { margin-top: 20px; }
  h3 { margin: 0 0 10px; font-size: 0.92rem; }
  .muted-copy { font-size: 0.83rem; color: var(--muted); }
  .history-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; }
  .history-list li { display: flex; align-items: center; gap: 11px; padding: 9px 0; border-bottom: 1px solid var(--line-soft); }
  .history-list li.muted { opacity: 0.55; }
  .delta-badge { width: 36px; height: 32px; display: grid; place-items: center; border-radius: 9px; font-weight: 750; font-size: 0.84rem; flex-shrink: 0; }
  .delta-badge.pos { background: #e3f0f7; color: #1b4f72; }
  .delta-badge.neg { background: #fbe5e0; color: #a82c1b; }
  .history-copy { flex: 1; display: flex; flex-direction: column; }
  .history-copy strong { font-size: 0.86rem; }
  .history-copy span { font-size: 0.75rem; color: var(--muted); }
  .undo-btn { border: 0; background: #e6f0f5; color: var(--petrol); border-radius: 8px; padding: 7px 10px; font: inherit; font-size: 0.78rem; font-weight: 700; cursor: pointer; }
  .danger-zone { margin-top: 20px; border-top: 1px solid var(--line-soft); padding-top: 14px; }
  .danger-text { color: var(--danger); margin: 0 auto; }
  .delete-confirm { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; background: #fff2ef; padding: 12px; border-radius: 12px; font-size: 0.84rem; }
  .delete-confirm > div { display: flex; gap: 8px; }
  .small { min-height: 38px; padding: 7px 13px; font-size: 0.84rem; }
</style>
