<script lang="ts">
  import { activePantry } from '../lib/store';
  import { stockStatus, statusLabel } from '../lib/pantry';
  import type { PantryItem, ProductInfo, ScanMode } from '../lib/types';
  import Icon from './Icon.svelte';
  import ItemImage from './ItemImage.svelte';
  import Sheet from './Sheet.svelte';

  export let barcode = '';
  export let itemId: string | undefined = undefined;
  export let product: ProductInfo | null = null;
  export let lookupState: 'idle' | 'loading' | 'done' = 'done';
  export let initialMode: ScanMode = 'add';
  export let isManual = false;
  export let initialName = '';
  export let onClose: () => void;
  export let onSaved: (text: string, detail: string | undefined, undoMovementId: string | undefined, close?: boolean) => void;

  let localMode: ScanMode = initialMode;
  let count = 1;
  let name = product?.name ?? initialName;
  let nameEdited = Boolean(initialName);
  let brand = product?.brand ?? '';
  let size = product?.size ?? '';
  let lowThreshold = 0;
  let manualBarcode = barcode;
  let nameError = '';
  let saveError = '';
  let shelfRemaining = 0;
  let lastProduct: ProductInfo | null = null;

  $: item = itemId ? $activePantry.items.find((entry) => entry.id === itemId) : undefined;
  $: status = item ? stockStatus(item) : 'ok';
  $: maxUse = item?.quantity ?? 0;
  $: if (barcode && !manualBarcode) manualBarcode = barcode;
  $: afterQuantity = item
    ? localMode === 'add'
      ? item.quantity + count
      : localMode === 'use'
        ? Math.max(0, item.quantity - count)
        : item.quantity
    : count;

  $: if (product && product !== lastProduct && !nameEdited) {
    lastProduct = product;
    name = product.name;
    brand = product.brand;
    size = product.size;
  }

  $: if (localMode === 'use' && maxUse > 0 && count > maxUse) count = maxUse;

  function setMode(mode: ScanMode) {
    localMode = mode;
    if (mode === 'use') count = maxUse > 0 ? Math.min(count, maxUse) : 1;
    else count = Math.max(1, count);
  }

  function setCount(value: number) {
    const upper = localMode === 'use' ? Math.max(1, maxUse) : 999;
    count = Math.max(1, Math.min(upper, Math.round(value || 1)));
  }

  async function saveKnown(overrideMode?: ScanMode) {
    if (!item) return;
    const mode = overrideMode ?? localMode;
    if (mode === 'check') {
      onClose();
      return;
    }
    const delta = mode === 'add' ? count : -Math.min(count, item.quantity);
    if (delta === 0) return;
    saveError = '';
    try {
      const movement = await activePantry.adjustItem(item.id, delta, isManual ? 'manual' : 'scan');
      if (!movement) return;
      const verb = delta > 0 ? `Added ${delta}` : `Used ${Math.abs(delta)}`;
      onSaved(
        `${verb} · ${item.name}`,
        `${item.quantity} → ${movement.quantityAfter} in pantry`,
        movement.id
      );
    } catch {
      saveError = 'Could not save that change. Please try again.';
    }
  }

  async function saveNew() {
    if (!name.trim()) {
      nameError = 'Add a name so you can find it later.';
      document.getElementById('confirm-item-name')?.focus();
      return;
    }
    saveError = '';
    const untrackedUse = localMode === 'use' && !isManual;
    const remaining = Math.min(999, Math.max(0, Math.round(Number(shelfRemaining) || 0)));
    const initialQuantity = untrackedUse ? remaining + 1 : Math.max(1, count || 1);
    try {
      const created = await activePantry.createItem(
        {
          name,
          brand,
          size,
          image: product?.image ?? '',
          barcode: manualBarcode || barcode,
          lowThreshold
        },
        initialQuantity,
        isManual ? 'manual' : 'scan'
      );
      if (untrackedUse) {
        const used = await activePantry.adjustItem(created.item.id, -1, 'scan');
        if (used) {
          onSaved(
            `Used 1 · ${created.item.name}`,
            used.quantityAfter === 0 ? 'Saved to pantry · now out of stock' : `Saved to pantry · ${used.quantityAfter} left`,
            used.id
          );
          return;
        }
      }
      onSaved(
        `Added ${initialQuantity} · ${created.item.name}`,
        created.item.quantity === 1 ? '1 in pantry' : `${created.item.quantity} in pantry`,
        created.movement?.id
      );
    } catch {
      saveError = 'Could not save this item. Please try again.';
    }
  }

  async function quickCheck(delta: number) {
    if (!item) return;
    if (item.quantity === 0 && delta < 0) return;
    saveError = '';
    try {
      const movement = await activePantry.adjustItem(item.id, delta, isManual ? 'manual' : 'scan');
      if (movement) {
        onSaved(
          `${delta > 0 ? 'Added' : 'Used'} 1 · ${item.name}`,
          `${movement.quantityAfter} now in pantry`,
          movement.id
        );
      }
    } catch {
      saveError = 'Could not save that change. Please try again.';
    }
  }
</script>

<Sheet
  title={item ? item.name : localMode === 'use' ? 'Untracked item' : 'Confirm item'}
  subtitle={barcode ? `Barcode ${barcode}` : 'Manual pantry item'}
  onClose={onClose}
  className="scanner-sheet"
>
  {#if item}
    <div class="product-summary">
      <ItemImage image={item.image} name={item.name} size="lg" />
      <div class="product-copy">
        <div class="brand-line">{[item.brand, item.size].filter(Boolean).join(' · ') || 'Pantry item'}</div>
        <div class="stock-line">
          <span class="qty-big">{item.quantity}</span>
          <span class="qty-unit">in pantry</span>
          <span class="status-pill {status}">{statusLabel(status)}</span>
        </div>
      </div>
    </div>

    {#if saveError}
      <p class="save-error" role="alert">{saveError}</p>
    {/if}

    {#if localMode !== 'check'}
      <div class="mode-switch" aria-label="Adjustment type">
        <button type="button" class:active={localMode === 'add'} on:click={() => setMode('add')}>
          <Icon name="plus" size={17} /> Add
        </button>
        <button type="button" class:active={localMode === 'use'} on:click={() => setMode('use')}>
          <Icon name="minus" size={17} /> Use
        </button>
      </div>
    {:else}
      <div class="check-actions">
        <button type="button" class="secondary-btn" disabled={item.quantity === 0} on:click={() => void quickCheck(-1)}>
          <Icon name="minus" size={18} /> Use 1
        </button>
        <button type="button" class="secondary-btn" on:click={() => void quickCheck(1)}>
          <Icon name="plus" size={18} /> Add 1
        </button>
      </div>
    {/if}

    {#if localMode !== 'check'}
      {#if localMode === 'use' && item.quantity === 0}
        <div class="empty-callout">
          <strong>Nothing left to use.</strong>
          <span>Switch to Add when you open a fresh one.</span>
          <button type="button" class="primary-btn" on:click={() => setMode('add')}>Switch to Add</button>
        </div>
      {:else}
        <div class="amount-card">
          <div class="amount-row">
            <div>
              <div class="label">{localMode === 'add' ? 'How many are you adding?' : 'How many are you using?'}</div>
              <div class="after-hint">
                After: <strong>{afterQuantity}</strong>
                {#if localMode === 'use' && afterQuantity === 0}<span class="now-out">· will be out</span>{/if}
              </div>
            </div>
            <div class="stepper">
              <button type="button" aria-label="Decrease quantity" disabled={count <= 1} on:click={() => setCount(count - 1)}>
                <Icon name="minus" size={20} />
              </button>
              <input
                type="number"
                inputmode="numeric"
                min="1"
                max={localMode === 'use' ? maxUse : 999}
                aria-label="Quantity"
                value={count}
                on:input={(e) => setCount(Number(e.currentTarget.value))}
              />
              <button
                type="button"
                aria-label="Increase quantity"
                disabled={localMode === 'use' && count >= maxUse}
                on:click={() => setCount(count + 1)}
              >
                <Icon name="plus" size={20} />
              </button>
            </div>
          </div>
          <div class="quick-chips">
            {#each [1, 2, 3, 4].filter((n) => localMode !== 'use' || n <= maxUse) as preset}
              <button type="button" class:active={count === preset} on:click={() => setCount(preset)}>{preset}</button>
            {/each}
            {#if localMode === 'use' && maxUse > 4}
              <button type="button" class:active={count === maxUse} on:click={() => setCount(maxUse)}>All ({maxUse})</button>
            {/if}
          </div>
        </div>
        <button type="button" class="primary-btn full confirm-btn {localMode === 'use' ? 'use-btn' : ''}" on:click={() => void saveKnown()}>
          <Icon name={localMode === 'add' ? 'plus' : 'check'} size={20} />
          {localMode === 'add' ? `Add ${count} to pantry` : `Use ${count}`}
        </button>
      {/if}
    {/if}

    <button type="button" class="text-btn center-btn" on:click={onClose}>Keep scanning</button>
  {:else}
    <div class="unknown-banner">
      <div class="unknown-icon"><Icon name="barcode" size={24} /></div>
      <div>
        <strong>Not in your pantry yet</strong>
        {#if lookupState === 'loading'}
          <span class="lookup-status"><span class="mini-spinner"></span> Looking up product details…</span>
        {:else if product}
          <span>Found online · check the details below</span>
        {:else}
          <span>Add a name to track it under this barcode.</span>
        {/if}
      </div>
    </div>

    {#if saveError}
      <p class="save-error" role="alert">{saveError}</p>
    {/if}

    {#if !isManual}
      <div class="mode-switch" aria-label="Adjustment type">
        <button type="button" class:active={localMode === 'add'} on:click={() => setMode('add')}>Add to pantry</button>
        <button type="button" class:active={localMode === 'use'} on:click={() => setMode('use')}>Use / track</button>
      </div>
    {/if}

    <div class="form-stack">
      <label class="field">
        <span>Item name <em>*</em></span>
        <input
          id="confirm-item-name"
          type="text"
          bind:value={name}
          on:input={() => { nameEdited = true; nameError = ''; }}
          placeholder="e.g. Oat milk, paper towels"
          autocomplete="off"
        />
        {#if nameError}<small class="error-text">{nameError}</small>{/if}
      </label>
      <div class="field-grid">
        <label class="field">
          <span>Brand <small>(optional)</small></span>
          <input type="text" bind:value={brand} placeholder="Brand" autocomplete="off" />
        </label>
        <label class="field">
          <span>Size <small>(optional)</small></span>
          <input type="text" bind:value={size} placeholder="e.g. 16 oz" autocomplete="off" />
        </label>
      </div>
      {#if isManual}
        <label class="field">
          <span>Barcode <small>(optional)</small></span>
          <input type="text" inputmode="numeric" bind:value={manualBarcode} placeholder="UPC or EAN number" autocomplete="off" />
        </label>
      {/if}
      <label class="field threshold-field">
        <span>{lowThreshold === 0 ? 'Low-stock warning is off (items still show Out at 0)' : `Warn me when ${lowThreshold} or fewer remain`}</span>
        <div class="threshold-control">
          <span class="muted-note">Low-stock alert at</span>
          <div class="mini-stepper">
            <button type="button" aria-label="Lower alert threshold" disabled={lowThreshold <= 0} on:click={() => (lowThreshold = Math.max(0, lowThreshold - 1))}>−</button>
            <strong>{lowThreshold}</strong>
            <button type="button" aria-label="Raise alert threshold" on:click={() => (lowThreshold = Math.min(999, lowThreshold + 1))}>+</button>
          </div>
        </div>
      </label>
    </div>

    {#if localMode === 'use' && !isManual}
      <div class="unttracked-note">
        We’ll save this item to your pantry and record this first use. No setup needed — the default below assumes none are left on the shelf.
      </div>
      <div class="amount-card compact shelf-count-card">
        <div class="amount-row">
          <div class="label">Left on the shelf after this one?</div>
          <div class="stepper">
            <button type="button" aria-label="Decrease remaining count" disabled={shelfRemaining <= 0} on:click={() => (shelfRemaining = Math.max(0, shelfRemaining - 1))}><Icon name="minus" size={20} /></button>
            <input type="number" inputmode="numeric" min="0" max="999" aria-label="Remaining after this use" bind:value={shelfRemaining} on:change={() => (shelfRemaining = Math.max(0, Math.min(999, Math.round(Number(shelfRemaining) || 0))))} />
            <button type="button" aria-label="Increase remaining count" on:click={() => (shelfRemaining = Math.min(999, shelfRemaining + 1))}><Icon name="plus" size={20} /></button>
          </div>
        </div>
      </div>
      <button type="button" class="primary-btn full confirm-btn use-btn" on:click={() => void saveNew()}>
        <Icon name="check" size={20} /> Use 1 &amp; save to pantry
      </button>
    {:else}
      <div class="amount-card compact">
        <div class="amount-row">
          <div class="label">Quantity to add</div>
          <div class="stepper">
            <button type="button" aria-label="Decrease quantity" disabled={count <= 1} on:click={() => setCount(count - 1)}><Icon name="minus" size={20} /></button>
            <input type="number" inputmode="numeric" min="1" max="999" aria-label="Quantity" bind:value={count} on:change={() => setCount(count)} />
            <button type="button" aria-label="Increase quantity" on:click={() => setCount(count + 1)}><Icon name="plus" size={20} /></button>
          </div>
        </div>
      </div>
      <button type="button" class="primary-btn full confirm-btn" on:click={() => void saveNew()}>
        <Icon name="plus" size={20} /> Add {Math.max(1, count || 1)} to pantry
      </button>
    {/if}
  {/if}
</Sheet>

<style>
  .product-summary { display: flex; gap: 16px; align-items: center; margin-bottom: 18px; }
  .product-copy { min-width: 0; flex: 1; }
  .brand-line { font-size: 0.86rem; color: var(--muted); margin-bottom: 6px; line-height: 1.35; }
  .stock-line { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px; }
  .qty-big { font-size: 2rem; font-weight: 800; letter-spacing: -0.04em; line-height: 1; }
  .qty-unit { font-size: 0.88rem; color: var(--muted); }
  .status-pill {
    margin-left: auto;
    font-size: 0.72rem;
    font-weight: 700;
    border-radius: 999px;
    padding: 5px 9px;
    background: #e6f0f5;
    color: #1b4f72;
  }
  .status-pill.low { background: #f7c948; color: #4f3000; }
  .status-pill.out { background: #c83c2a; color: #fff; }
  .mode-switch {
    display: grid;
    grid-template-columns: 1fr 1fr;
    background: #eef4f8;
    border-radius: 14px;
    padding: 4px;
    gap: 4px;
    margin-bottom: 16px;
  }
  .mode-switch button {
    border: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-weight: 700;
    font-size: 0.9rem;
    min-height: 44px;
    border-radius: 11px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
  }
  .mode-switch button.active { background: #fff; color: var(--ink); box-shadow: 0 2px 8px rgba(20, 35, 27, 0.08); }
  .check-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 14px; }
  .amount-card {
    background: #eef4f8;
    border: 0;
    border-radius: 18px;
    padding: 16px;
    margin-bottom: 16px;
  }
  .amount-card.compact { margin-top: 14px; }
  .amount-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .label { font-weight: 700; font-size: 0.95rem; }
  .after-hint { margin-top: 5px; font-size: 0.82rem; color: var(--muted); }
  .now-out { color: var(--danger); font-weight: 650; }
  .stepper {
    display: flex;
    align-items: center;
    background: #fff;
    border: 0;
    border-radius: 14px;
    box-shadow: 0 1px 5px rgba(24, 42, 32, 0.08);
    overflow: hidden;
    flex-shrink: 0;
  }
  .stepper button {
    width: 44px;
    height: 46px;
    border: 0;
    background: #fff;
    color: var(--green);
    display: grid;
    place-items: center;
    cursor: pointer;
  }
  .stepper button:active { background: #e6f0f5; }
  .stepper button:disabled { opacity: 0.32; cursor: default; }
  .stepper input {
    appearance: textfield;
    width: 44px;
    border: 0;
    text-align: center;
    font: inherit;
    font-size: 1.15rem;
    font-weight: 800;
    color: var(--ink);
    -moz-appearance: textfield;
  }
  .stepper input::-webkit-outer-spin-button, .stepper input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
  .stepper input:focus { outline: none; }
  .quick-chips { display: flex; gap: 8px; margin-top: 12px; }
  .quick-chips button {
    flex: 1;
    min-height: 38px;
    border: 0;
    background: #fff;
    color: var(--ink-soft);
    border-radius: 10px;
    font: inherit;
    font-weight: 700;
    font-size: 0.88rem;
    cursor: pointer;
  }
  .quick-chips button.active { background: #dceaf3; color: var(--petrol); }
  .confirm-btn { min-height: 54px; font-size: 1rem; }
  .use-btn { background: #c83c2a; }
  .use-btn:hover { background: #ad3222; }
  .center-btn { margin: 12px auto 0; }
  .unknown-banner {
    display: flex;
    align-items: center;
    gap: 12px;
    background: #eef5f9;
    border-radius: 16px;
    padding: 13px 14px;
    margin-bottom: 16px;
  }
  .unknown-icon {
    width: 44px;
    height: 44px;
    flex-shrink: 0;
    border-radius: 12px;
    background: #e0eef6;
    color: var(--green);
    display: grid;
    place-items: center;
  }
  .unknown-banner strong, .unknown-banner span { display: block; }
  .unknown-banner strong { font-size: 0.94rem; }
  .unknown-banner span { font-size: 0.8rem; color: var(--muted); margin-top: 3px; }
  .lookup-status { display: flex !important; align-items: center; gap: 6px; }
  .mini-spinner {
    width: 11px;
    height: 11px;
    border: 2px solid #c7d7cb;
    border-top-color: var(--green);
    border-radius: 50%;
    animation: spin 700ms linear infinite;
  }
  .form-stack { display: flex; flex-direction: column; gap: 12px; }
  .field { display: flex; flex-direction: column; gap: 6px; }
  .field > span { font-size: 0.83rem; font-weight: 650; color: var(--ink-soft); }
  .field > span em { color: var(--danger); font-style: normal; }
  .field > span small { font-weight: 400; color: var(--muted); }
  .field input {
    width: 100%;
    min-height: 48px;
    border: 0;
    border-radius: 13px;
    padding: 10px 13px;
    appearance: none;
    -webkit-appearance: none;
    box-shadow: none;
    background: #eef4f8;
    color: var(--ink);
    font: inherit;
    font-size: 1rem;
  }
  .field input:focus { outline: 2px solid var(--green); background: #fff; }
  .field-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .error-text { color: var(--danger); font-size: 0.8rem; }
  .save-error { margin: 0 0 14px; padding: 10px 12px; border-radius: 12px; background: #fff2ef; color: var(--danger); font-size: 0.86rem; font-weight: 650; line-height: 1.4; }
  .threshold-field { margin-top: 2px; }
  .threshold-control { display: flex; align-items: center; justify-content: space-between; background: #eef4f8; border: 0; border-radius: 13px; padding: 6px 8px 6px 13px; }
  .muted-note { font-size: 0.82rem; color: var(--muted); }
  .mini-stepper { display: flex; align-items: center; gap: 10px; }
  .mini-stepper button { width: 38px; height: 38px; border-radius: 9px; border: 0; background: #e6f0f5; font: inherit; font-size: 1.2rem; font-weight: 700; color: var(--petrol); cursor: pointer; }
  .mini-stepper strong { min-width: 20px; text-align: center; }
  .unttracked-note { margin-top: 16px; font-size: 0.84rem; color: var(--muted); line-height: 1.45; background: #fff8ea; border-radius: 12px; padding: 11px 13px; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
