<script lang="ts">
  import { onMount } from 'svelte';
  import { scanQueue } from '../lib/scanQueue';
  import { activePantry } from '../lib/store';
  import type { ApplyScanQueueResult } from '../lib/repository/pantryRepository';
  import { toasts } from '../lib/toast';
  import type { PantryItem, QueuedScan } from '../lib/types';
  import Icon from './Icon.svelte';
  import ItemImage from './ItemImage.svelte';
  import Sheet from './Sheet.svelte';

  export let onClose: () => void;
  /** Called instead of onClose after a batch is committed (e.g. exit scanner to Pantry). */
  export let onAdded: (() => void) | undefined = undefined;
  export let showBackToScanner = false;
  export let initialIndex: number | null = null;

  let step: 'item' | 'summary' = 'item';
  let currentIndex = initialIndex ?? $scanQueue.reviewIndex;
  let lastCurrentKey = '';
  let nameError = '';
  let confirmRemove = false;
  let finishing = false;

  $: items = $scanQueue.items;
  $: if (currentIndex >= items.length) currentIndex = Math.max(0, items.length - 1);
  $: current = items[currentIndex];
  $: if ((current?.key ?? '') !== lastCurrentKey) {
    lastCurrentKey = current?.key ?? '';
    nameError = '';
    confirmRemove = false;
  }
  $: totalUnits = items.reduce((sum, item) => sum + item.count, 0);
  $: existingCount = items.filter((entry) => findExisting(entry, $activePantry.items)).length;
  $: newCount = items.length - existingCount;
  $: missingNameIndexes = items
    .map((entry, index) => (entry.name.trim() ? -1 : index))
    .filter((index) => index >= 0);
  $: progressPercent = items.length ? Math.round(((currentIndex + 1) / items.length) * 100) : 0;

  onMount(() => {
    scanQueue.refreshPendingLookups();
    const clamped = Math.min(Math.max(0, currentIndex), Math.max(0, $scanQueue.items.length - 1));
    currentIndex = clamped;
    if (initialIndex === null) scanQueue.setReviewIndex(clamped);
  });

  function findExisting(entry: QueuedScan, pantryItems: PantryItem[]): PantryItem | undefined {
    if (!entry.barcode) return undefined;
    return pantryItems.find((item) => item.barcode === entry.barcode);
  }

  function goToItem(index: number) {
    if (!items.length) return;
    currentIndex = Math.min(Math.max(0, index), items.length - 1);
    scanQueue.setReviewIndex(currentIndex);
    step = 'item';
    nameError = '';
    confirmRemove = false;
  }

  function goNext() {
    if (!current) return;
    if (!current.name.trim()) {
      nameError = 'Add a name before moving on.';
      document.getElementById('queue-item-name')?.focus();
      return;
    }
    nameError = '';
    if (currentIndex < items.length - 1) goToItem(currentIndex + 1);
    else {
      scanQueue.setReviewIndex(currentIndex);
      step = 'summary';
    }
  }

  function goBack() {
    if (currentIndex > 0) goToItem(currentIndex - 1);
  }

  function setCount(value: number) {
    if (!current) return;
    const next = Math.min(999, Math.max(1, Math.round(value || 1)));
    scanQueue.updateItem(current.key, { count: next });
  }

  function removeCurrent() {
    if (!current) return;
    scanQueue.removeItem(current.key);
    confirmRemove = false;
    nameError = '';
  }

  async function addAll() {
    if (finishing) return;
    if (missingNameIndexes.length) {
      goToItem(missingNameIndexes[0]);
      nameError = 'Add a name before adding this item.';
      setTimeout(() => document.getElementById('queue-item-name')?.focus(), 0);
      return;
    }
    finishing = true;
    let result: ApplyScanQueueResult;
    try {
      result = await activePantry.applyScanQueue(items, $scanQueue.batchId);
    } catch {
      finishing = false;
      toasts.push(
        { text: 'Couldn’t add this batch', detail: 'Your queue was kept untouched so nothing is lost.' },
        4500
      );
      return;
    }
    if (!result.applied) {
      // Never clear queued work when this call did not commit the batch.
      finishing = false;
      toasts.push(
        { text: 'This batch was already recorded', detail: 'Your queue was kept untouched so nothing is lost.' },
        4500
      );
      return;
    }
    scanQueue.clear();
    const detailParts: string[] = [];
    if (result.createdItems) detailParts.push(`${result.createdItems} new ${result.createdItems === 1 ? 'item' : 'items'}`);
    if (result.updatedItems) detailParts.push(`${result.updatedItems} restocked`);
    toasts.push(
      {
        text: `Added ${result.unitsAdded} ${result.unitsAdded === 1 ? 'item' : 'items'} to pantry`,
        detail: detailParts.join(' · ') || undefined
      },
      4500
    );
    if (onAdded) onAdded();
    else onClose();
  }
</script>

<Sheet
  title={step === 'summary' ? 'Ready to add to pantry' : 'Review queued scans'}
  subtitle={`${items.length} ${items.length === 1 ? 'product' : 'products'} · ${totalUnits} ${totalUnits === 1 ? 'item' : 'items'} · saved on this device`}
  {onClose}
  className="scanner-sheet queue-review-sheet"
>
  {#if items.length === 0}
    <div class="queue-empty">
      <div class="queue-empty-icon"><Icon name="check-circle" size={30} /></div>
      <h3>Queue is empty</h3>
      <p>There are no more scanned items waiting to be reviewed.</p>
      <button type="button" class="primary-btn full" on:click={onClose}>Done</button>
    </div>
  {:else if step === 'item' && current}
    {@const existing = findExisting(current, $activePantry.items)}
    <div class="review-progress" aria-label="Review progress">
      <div class="review-progress-copy">
        <strong>Item {currentIndex + 1} of {items.length}</strong>
        <span>Saved automatically</span>
      </div>
      <div class="progress-track" role="progressbar" aria-valuenow={currentIndex + 1} aria-valuemin={1} aria-valuemax={items.length} aria-label="Item position">
        <div class="progress-fill" style={`width: ${progressPercent}%`}></div>
      </div>
    </div>

    <div class="queue-product-card">
      <ItemImage image={current.image} name={current.name || 'Item'} size="lg" loading={current.lookupState !== 'done'} />
      <div class="queue-product-copy">
        <span class="stock-pill" class:new-pill={!existing}>{existing ? 'In your pantry' : 'New to pantry'}</span>
        <strong>{current.name || 'Unnamed item'}</strong>
        <span class="muted-line">
          {[current.brand, current.size].filter(Boolean).join(' · ') || (current.barcode ? `Barcode ${current.barcode}` : 'Manual item')}
        </span>
      </div>
      <button type="button" class="remove-icon-btn" aria-label="Remove item from queue" title="Remove from queue" on:click={() => (confirmRemove = true)}>
        <Icon name="trash" size={19} />
      </button>
    </div>

    {#if confirmRemove}
      <div class="remove-confirm">
        <strong>Remove this item from the queue?</strong>
        <div>
          <button type="button" class="secondary-btn small" on:click={() => (confirmRemove = false)}>Keep it</button>
          <button type="button" class="danger-btn small" on:click={removeCurrent}>Remove</button>
        </div>
      </div>
    {/if}

    {#if current.barcode && current.lookupState !== 'done'}
      <p class="lookup-line"><span class="mini-spinner"></span> Looking up product details… you can keep editing.</p>
    {:else if current.barcode && !current.name.trim() && !existing}
      <div class="lookup-miss">
        <span>No product name found online yet.</span>
        <button type="button" class="text-btn" on:click={() => scanQueue.retryLookup(current.barcode ?? '')}>Try again</button>
      </div>
    {/if}

    <div class="amount-panel">
      <div class="amount-row">
        <div>
          <div class="amount-label">Quantity to add</div>
          <div class="after-line">
            {#if existing}
              After: <strong>{existing.quantity + current.count}</strong> in pantry
            {:else}
              Starts at <strong>{current.count}</strong> in pantry
            {/if}
          </div>
        </div>
        <div class="stepper">
          <button type="button" aria-label="Decrease quantity" disabled={current.count <= 1} on:click={() => setCount(current.count - 1)}>
            <Icon name="minus" size={20} />
          </button>
          <input
            type="number"
            inputmode="numeric"
            min="1"
            max="999"
            aria-label="Quantity to add"
            value={current.count}
            on:change={(e) => setCount(Number(e.currentTarget.value))}
          />
          <button type="button" aria-label="Increase quantity" disabled={current.count >= 999} on:click={() => setCount(current.count + 1)}>
            <Icon name="plus" size={20} />
          </button>
        </div>
      </div>
      <div class="quick-chips" aria-label="Quick quantity">
        {#each [1, 2, 3, 4] as preset}
          <button type="button" class:active={current.count === preset} on:click={() => setCount(preset)}>{preset}</button>
        {/each}
        {#if ![1, 2, 3, 4].includes(current.count)}
          <button type="button" class="active" on:click={() => setCount(current.count)}>{current.count}</button>
        {/if}
      </div>
    </div>

    <div class="form-stack">
      <label class="field">
        <span>Item name <em>*</em></span>
        <input
          id="queue-item-name"
          type="text"
          value={current.name}
          class:invalid={Boolean(nameError)}
          placeholder="e.g. Oat milk, paper towels"
          autocomplete="off"
          on:input={(e) => {
            nameError = '';
            scanQueue.updateItem(current.key, { name: e.currentTarget.value, nameEdited: true });
          }}
        />
        {#if nameError}<small class="error-text">{nameError}</small>{/if}
      </label>
      <div class="field-grid">
        <label class="field">
          <span>Brand <small>(optional)</small></span>
          <input type="text" value={current.brand} placeholder="Brand" autocomplete="off" on:input={(e) => scanQueue.updateItem(current.key, { brand: e.currentTarget.value })} />
        </label>
        <label class="field">
          <span>Size <small>(optional)</small></span>
          <input type="text" value={current.size} placeholder="e.g. 16 oz" autocomplete="off" on:input={(e) => scanQueue.updateItem(current.key, { size: e.currentTarget.value })} />
        </label>
      </div>
      <div class="threshold-row">
        <span>{current.lowThreshold === 0 ? 'Low-stock warning: off' : 'Low-stock alert at'}</span>
        <div class="mini-stepper">
          <button type="button" aria-label="Lower alert threshold" disabled={current.lowThreshold <= 0} on:click={() => scanQueue.updateItem(current.key, { lowThreshold: Math.max(0, current.lowThreshold - 1) })}>
            <Icon name="minus" size={16} />
          </button>
          <strong>{current.lowThreshold}</strong>
          <button type="button" aria-label="Raise alert threshold" on:click={() => scanQueue.updateItem(current.key, { lowThreshold: Math.min(999, current.lowThreshold + 1) })}>
            <Icon name="plus" size={16} />
          </button>
        </div>
      </div>
      {#if current.barcode}
        <div class="barcode-caption">Barcode {current.barcode}</div>
      {/if}
    </div>

    <div class="review-footer">
      <div class="footer-buttons">
        <button type="button" class="secondary-btn back-btn" disabled={currentIndex === 0} on:click={goBack}>
          <Icon name="chevron-left" size={18} /> Back
        </button>
        <button type="button" class="primary-btn next-btn" on:click={goNext}>
          {currentIndex < items.length - 1 ? 'Next item' : 'Review & finish'}
          <Icon name={currentIndex < items.length - 1 ? 'chevron-right' : 'check'} size={18} />
        </button>
      </div>
      {#if showBackToScanner || currentIndex < items.length - 1}
        <div class="footer-links">
          {#if showBackToScanner}
            <button type="button" class="text-btn" on:click={onClose}>Back to scanner</button>
          {/if}
          {#if currentIndex < items.length - 1}
            <button type="button" class="text-btn" on:click={() => (step = 'summary')}>Skip to summary</button>
          {/if}
        </div>
      {/if}
    </div>
  {:else}
    <div class="summary-hero">
      <strong>{totalUnits}</strong>
      <span>{totalUnits === 1 ? 'item' : 'items'} to add to your pantry</span>
      <small>{items.length} {items.length === 1 ? 'product' : 'products'} · {newCount} new{#if existingCount} · {existingCount} restocked{/if}</small>
    </div>

    {#if missingNameIndexes.length}
      <div class="missing-names">
        <Icon name="alert" size={20} />
        <div>
          <strong>{missingNameIndexes.length} {missingNameIndexes.length === 1 ? 'item needs' : 'items need'} a name</strong>
          <span>Give every new item a name before adding the batch.</span>
          <button type="button" class="text-btn" on:click={() => goToItem(missingNameIndexes[0])}>Fix item {missingNameIndexes[0] + 1}</button>
        </div>
      </div>
    {/if}

    <div class="summary-list">
      {#each items as entry, index (entry.key)}
        <button type="button" class="summary-row" on:click={() => goToItem(index)}>
          <ItemImage image={entry.image} name={entry.name || '?'} size="sm" loading={entry.lookupState !== 'done'} />
          <span class="summary-copy">
            <strong class:needs-name={!entry.name.trim()}>{entry.name.trim() || 'Needs a name'}</strong>
            <small>{[entry.brand, entry.size].filter(Boolean).join(' · ') || (entry.barcode ? `…${entry.barcode.slice(-6)}` : 'Manual item')}</small>
          </span>
          <span class="summary-qty">+{entry.count}</span>
          <Icon name="chevron-right" size={17} />
        </button>
      {/each}
    </div>

    <div class="review-footer">
      <div class="footer-buttons">
        <button type="button" class="secondary-btn back-btn" on:click={() => goToItem(currentIndex)}>
          <Icon name="chevron-left" size={18} /> Edit item {currentIndex + 1}
        </button>
        <button type="button" class="primary-btn next-btn" disabled={missingNameIndexes.length > 0 || finishing} on:click={() => void addAll()}>
          <Icon name="check" size={20} /> Add all {totalUnits}
        </button>
      </div>
      {#if showBackToScanner}
        <div class="footer-links">
          <button type="button" class="text-btn" on:click={onClose}>Back to scanner</button>
        </div>
      {/if}
    </div>
  {/if}
</Sheet>

<style>
  .queue-empty { text-align: center; padding: 18px 0 8px; }
  .queue-empty-icon { width: 64px; height: 64px; margin: 0 auto 12px; border-radius: 20px; background: #e6f0f5; color: var(--petrol); display: grid; place-items: center; }
  .queue-empty h3 { margin: 0 0 6px; font-size: 1.15rem; }
  .queue-empty p { margin: 0 0 20px; color: var(--muted); font-size: 0.88rem; }

  .review-progress { margin-bottom: 14px; }
  .review-progress-copy { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin-bottom: 8px; }
  .review-progress-copy strong { font-size: 0.93rem; color: var(--petrol); font-variant-numeric: tabular-nums; }
  .review-progress-copy span { font-size: 0.77rem; color: var(--muted); }
  .progress-track { height: 6px; border-radius: 99px; background: #e6f0f5; overflow: hidden; }
  .progress-fill { height: 100%; border-radius: 99px; background: var(--petrol); transition: width 180ms ease-out; }

  .queue-product-card { display: flex; align-items: center; gap: 12px; background: #f0f6f9; border-radius: 18px; padding: 12px; margin-bottom: 14px; }
  .queue-product-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 3px; }
  .remove-icon-btn { width: 40px; height: 40px; border-radius: 12px; border: 0; background: #ffffff; color: var(--muted); display: grid; place-items: center; flex-shrink: 0; align-self: flex-start; cursor: pointer; }
  .remove-icon-btn:hover { color: var(--danger); }
  .stock-pill { font-size: 0.7rem; font-weight: 800; padding: 3px 8px; border-radius: 999px; background: #dce9ee; color: var(--petrol); margin-bottom: 2px; }
  .stock-pill.new-pill { background: var(--petrol); color: #fff; }
  .queue-product-copy strong { font-size: 1rem; color: var(--ink); line-height: 1.25; overflow-wrap: anywhere; }
  .muted-line { font-size: 0.79rem; color: var(--muted); overflow-wrap: anywhere; }

  .lookup-line { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; font-size: 0.82rem; color: var(--petrol); font-weight: 650; }
  .lookup-miss { display: flex; align-items: center; justify-content: space-between; gap: 8px; background: #fff8ea; border-radius: 12px; padding: 6px 10px 6px 12px; margin-bottom: 12px; font-size: 0.8rem; color: var(--ink-soft); }
  .lookup-miss .text-btn { min-height: 34px; padding: 4px 8px; }
  .mini-spinner { width: 14px; height: 14px; flex-shrink: 0; border-radius: 50%; border: 2px solid #c9dce8; border-top-color: var(--petrol); animation: spin 700ms linear infinite; }

  .amount-panel { background: #eef4f8; border-radius: 16px; padding: 14px; margin-bottom: 16px; }
  .amount-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .amount-label { font-weight: 700; font-size: 0.95rem; color: var(--ink); }
  .after-line { margin-top: 4px; font-size: 0.81rem; color: var(--muted); }
  .after-line strong { color: var(--ink-soft); font-variant-numeric: tabular-nums; }
  .stepper { display: flex; align-items: center; background: #fff; border-radius: 14px; box-shadow: 0 1px 5px rgba(24, 42, 32, 0.08); overflow: hidden; flex-shrink: 0; touch-action: manipulation; }
  .stepper:focus-within { outline: 2px solid var(--petrol); outline-offset: 2px; }
  .stepper button { width: 44px; height: 46px; border: 0; background: #fff; color: var(--petrol); display: grid; place-items: center; cursor: pointer; }
  .stepper button:active { background: #e6f0f5; }
  .stepper button:disabled { opacity: 0.32; cursor: default; }
  .stepper input { appearance: textfield; -moz-appearance: textfield; width: 44px; border: 0; text-align: center; font: inherit; font-size: 1.15rem; font-weight: 800; color: var(--ink); font-variant-numeric: tabular-nums; }
  .stepper input::-webkit-outer-spin-button, .stepper input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
  .stepper input:focus { outline: none; }
  .quick-chips { display: flex; gap: 8px; margin-top: 12px; }
  .quick-chips button { flex: 1; min-height: 38px; border: 0; background: #fff; color: var(--ink-soft); border-radius: 10px; font: inherit; font-weight: 700; font-size: 0.88rem; cursor: pointer; font-variant-numeric: tabular-nums; }
  .quick-chips button.active { background: #dceaf3; color: var(--petrol); }

  .form-stack { display: flex; flex-direction: column; gap: 12px; }
  .field { display: flex; flex-direction: column; gap: 6px; }
  .field > span { font-size: 0.83rem; font-weight: 650; color: var(--ink-soft); }
  .field > span em { color: var(--danger); font-style: normal; }
  .field > span small { font-weight: 400; color: var(--muted); }
  .field input { width: 100%; min-height: 48px; border: 0; border-radius: 13px; padding: 10px 13px; appearance: none; -webkit-appearance: none; box-shadow: none; background: #eef4f8; color: var(--ink); font: inherit; font-size: 1rem; }
  .field input:focus { outline: 2px solid var(--petrol); background: #fff; }
  .field input.invalid { outline: 2px solid var(--danger); }
  .field-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .error-text { color: var(--danger); font-size: 0.8rem; }

  .threshold-row { display: flex; align-items: center; justify-content: space-between; background: #eef4f8; border-radius: 13px; padding: 6px 8px 6px 13px; font-size: 0.85rem; font-weight: 650; color: var(--ink-soft); }
  .mini-stepper { display: flex; align-items: center; gap: 8px; touch-action: manipulation; }
  .mini-stepper button { width: 38px; height: 38px; border-radius: 10px; border: 0; background: #e6f0f5; color: var(--petrol); display: grid; place-items: center; cursor: pointer; }
  .mini-stepper button:disabled { opacity: 0.35; }
  .mini-stepper strong { min-width: 24px; text-align: center; color: var(--ink); font-variant-numeric: tabular-nums; }
  .barcode-caption { font-size: 0.77rem; color: var(--muted); }

  .remove-confirm { margin: -2px 0 14px; background: #fff0ed; border-radius: 13px; padding: 12px; display: flex; flex-direction: column; gap: 10px; font-size: 0.86rem; }
  .remove-confirm > div { display: flex; justify-content: flex-end; gap: 8px; }
  .small { min-height: 40px; padding: 7px 14px; font-size: 0.85rem; }

  .summary-hero { background: #e6f0f5; border-radius: 18px; padding: 18px 16px; display: flex; flex-direction: column; align-items: center; text-align: center; margin-bottom: 14px; }
  .summary-hero strong { font-size: 2.2rem; line-height: 1.1; font-weight: 800; letter-spacing: -0.04em; color: var(--petrol); font-variant-numeric: tabular-nums; }
  .summary-hero span { margin-top: 4px; font-weight: 700; color: var(--ink); font-size: 0.95rem; }
  .summary-hero small { margin-top: 5px; font-size: 0.8rem; color: var(--ink-soft); }

  .missing-names { display: flex; align-items: flex-start; gap: 10px; background: #fff2cf; color: #4f3000; border-radius: 14px; padding: 12px; margin-bottom: 12px; }
  .missing-names > :first-child { flex-shrink: 0; margin-top: 1px; }
  .missing-names strong, .missing-names span { display: block; }
  .missing-names strong { font-size: 0.88rem; }
  .missing-names span { font-size: 0.78rem; margin-top: 2px; }
  .missing-names .text-btn { padding-left: 0; min-height: 34px; color: #4f3000; text-decoration: underline; }

  .summary-list { display: flex; flex-direction: column; gap: 7px; }
  .summary-row { width: 100%; display: flex; align-items: center; gap: 10px; border: 0; border-radius: 13px; background: #f2f6f9; padding: 9px 10px; font: inherit; color: var(--ink); text-align: left; cursor: pointer; min-height: 60px; }
  .summary-row:hover { background: #e6f0f5; }
  .summary-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .summary-copy strong { font-size: 0.9rem; overflow-wrap: anywhere; }
  .summary-copy strong.needs-name { color: var(--danger); }
  .summary-copy small { font-size: 0.76rem; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .summary-qty { font-weight: 800; color: var(--petrol); font-size: 0.96rem; font-variant-numeric: tabular-nums; flex-shrink: 0; }
  .summary-row > :last-child { color: var(--muted); flex-shrink: 0; }

  .review-footer { position: sticky; bottom: -22px; margin: 18px -22px -22px; padding: 12px 22px calc(14px + env(safe-area-inset-bottom, 0px)); background: #ffffff; box-shadow: 0 -10px 22px rgba(27, 79, 114, 0.08); }
  .footer-buttons { display: flex; gap: 10px; }
  .back-btn { flex: 1; padding-left: 12px; padding-right: 12px; white-space: nowrap; }
  .next-btn { flex: 2; padding-left: 12px; padding-right: 12px; white-space: nowrap; }
  .footer-links { display: flex; flex-wrap: wrap; justify-content: center; gap: 4px 14px; min-height: 38px; margin-bottom: -6px; }
  .footer-links .text-btn { min-height: 36px; font-size: 0.82rem; }

  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .progress-fill { transition: none; }
    .mini-spinner { animation: none; }
  }
</style>
