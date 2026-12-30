<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import type { SeedSource } from '../lib/sync/seed';
  import {
    countSeedSource,
    createSeedOperationId,
    describeSeedChoice,
    describeSeedChoiceError,
    describeSeedChoiceSuccess,
    seedChoiceBlockMessage,
    seedChoiceBlockReason,
    seedChoiceMode,
    type SeedChoiceErrorView,
    type SeedChoiceId,
    type SeedChoiceRole,
    type SeedChoiceService,
    type SeedChoiceSuccessView
  } from '../lib/sync/seedChoice';

  /**
   * Explicit seed/merge choice shown after a household Space is created
   * (authority) or a join is approved (member). All conversion work goes
   * through the injectable `service`; with no service this component stays an
   * inert placeholder and never reads or mutates local pantry data itself.
   */
  export let role: SeedChoiceRole = 'authority';
  /** Read-only local pantry snapshot used for counts and the service request. */
  export let localItems: SeedSource = [];
  /** Injectable seed/merge boundary; absent service renders an inert placeholder. */
  export let service: SeedChoiceService | null = null;
  /** Explicit connectivity flag; when null the component tracks browser online state. */
  export let online: boolean | null = null;
  /** Optional stable operation id override (defaults to a fresh id per dialog). */
  export let operationId: string | null = null;
  export let onClose: (() => void) | null = null;

  let destroyed = false;
  let browserOnline = true;
  let selected: SeedChoiceId | null = null;
  let phase: 'choosing' | 'submitting' | 'done' | 'error' = 'choosing';
  let errorView: SeedChoiceErrorView | null = null;
  let successView: SeedChoiceSuccessView | null = null;
  let runOperationId = operationId ?? createSeedOperationId();
  let lastPropOperationId = operationId;

  $: if (operationId !== lastPropOperationId) {
    lastPropOperationId = operationId;
    if (operationId) runOperationId = operationId;
  }
  $: wired = Boolean(service);
  $: stats = countSeedSource(localItems);
  $: effectiveOnline = online === null ? browserOnline : online !== false;
  $: view = describeSeedChoice(role, localItems);
  $: selectedOption = selected ? view.options.find((option) => option.id === selected) ?? null : null;
  $: blockReason = seedChoiceBlockReason({
    wired,
    localCount: stats.items,
    role,
    choice: selected,
    online: effectiveOnline,
    busy: phase === 'submitting'
  });
  $: hint =
    blockReason === 'no-choice'
      ? seedChoiceBlockMessage('no-choice')
      : blockReason === 'offline'
        ? seedChoiceBlockMessage('offline')
        : blockReason === 'invalid-choice'
          ? seedChoiceBlockMessage('invalid-choice')
          : blockReason === 'busy'
            ? seedChoiceBlockMessage('busy')
            : null;

  onMount(() => {
    browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const handleOnline = () => {
      browserOnline = true;
    };
    const handleOffline = () => {
      browserOnline = false;
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);
    }
    return () => {
      destroyed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      }
    };
  });

  function resetLocalState(): void {
    selected = null;
    phase = 'choosing';
    errorView = null;
    successView = null;
  }

  function closeOrReset(): void {
    if (phase === 'submitting') return;
    if (onClose) {
      onClose();
      return;
    }
    resetLocalState();
  }

  function selectChoice(id: SeedChoiceId): void {
    if (phase !== 'choosing') return;
    selected = id;
    errorView = null;
  }

  async function handleConfirm(): Promise<void> {
    if (!selected || phase === 'submitting') return;
    if (blockReason !== null) return;
    const choice = selected;
    const mode = seedChoiceMode(choice);
    if (!mode) {
      successView = describeSeedChoiceSuccess(choice);
      errorView = null;
      phase = 'done';
      return;
    }
    if (!service) return;
    phase = 'submitting';
    errorView = null;
    successView = null;
    try {
      const result = await service.apply({
        role,
        choice,
        mode,
        source: localItems,
        operationId: runOperationId
      });
      if (destroyed) return;
      if (!result || typeof result !== 'object') {
        errorView = describeSeedChoiceError(null, { online: effectiveOnline });
        phase = 'error';
        return;
      }
      if (!result.ok) {
        errorView = describeSeedChoiceError(result.error, { online: effectiveOnline });
        phase = 'error';
        return;
      }
      if (!result.value || typeof result.value !== 'object') {
        errorView = describeSeedChoiceError(null, { online: effectiveOnline });
        phase = 'error';
        return;
      }
      successView = describeSeedChoiceSuccess(choice, result.value);
      phase = 'done';
    } catch (error) {
      if (!destroyed) {
        errorView = describeSeedChoiceError(error, { online: effectiveOnline });
        phase = 'error';
      }
    }
  }

  function handleRetry(): void {
    if (phase !== 'error' || !errorView?.retryable) return;
    if (blockReason !== null) return;
    void handleConfirm();
  }
</script>

<section
  class="seed-choice"
  aria-labelledby="seed-choice-title"
  aria-busy={phase === 'submitting' ? 'true' : undefined}
>
  <div class="choice-head">
    <div class="choice-heading">
      <h4 id="seed-choice-title">
        {#if !wired}
          Seed or merge local pantry items
        {:else if stats.items <= 0}
          No local items to move
        {:else}
          {view.title}
        {/if}
      </h4>
      {#if wired && stats.items > 0 && phase === 'choosing'}
        <p class="choice-sub">{view.subtitle}</p>
      {/if}
    </div>
    {#if onClose && phase !== 'submitting'}
      <button
        type="button"
        class="icon-btn subtle choice-close"
        aria-label="Close seed choice without changing the local pantry"
        on:click={closeOrReset}
      >
        <Icon name="close" size={18} />
      </button>
    {/if}
  </div>

  {#if !wired}
    <div class="choice-card placeholder-card">
      <div class="placeholder-icon" aria-hidden="true"><Icon name="archive" size={20} /></div>
      <div>
        <strong>Seed and merge choice isn’t connected on this device yet</strong>
        <p>
          Copying local items into a household Space needs a shared pantry connection. Your local
          pantry is unchanged, local-only mode still works, and nothing is discarded.
        </p>
      </div>
    </div>
  {:else if stats.items <= 0}
    <div class="choice-card placeholder-card">
      <div class="placeholder-icon" aria-hidden="true"><Icon name="archive" size={20} /></div>
      <div>
        <strong>No local items to add</strong>
        <p>
          There are no items in this browser’s local pantry to seed or merge. The household pantry
          will keep whatever is already shared, and local-only data is unchanged.
        </p>
      </div>
    </div>
    {#if onClose}
      <div class="choice-actions">
        <button type="button" class="secondary-btn" on:click={closeOrReset}>Close</button>
      </div>
    {/if}
  {:else if phase === 'done' && successView}
    <div class="choice-card success-card" role="status" aria-live="polite">
      <div class="result-row">
        <div class="result-icon ok" aria-hidden="true"><Icon name="check-circle" size={21} /></div>
        <div class="result-copy">
          <p class="result-headline">{successView.headline}</p>
          <p class="result-detail">{successView.detail}</p>
        </div>
      </div>
      {#if successView.stats.length > 0}
        <ul class="result-stats" aria-label="Seed summary">
          {#each successView.stats as stat (stat)}
            <li>{stat}</li>
          {/each}
        </ul>
      {/if}
      <div class="choice-actions">
        <button type="button" class="primary-btn" on:click={closeOrReset}>
          <Icon name="check-circle" size={18} />
          Done
        </button>
      </div>
    </div>
  {:else if phase === 'error' && errorView}
    <div class="choice-card error-card" role="alert">
      <div class="result-row">
        <div class="result-icon error" aria-hidden="true"><Icon name="alert" size={21} /></div>
        <div class="result-copy">
          <p class="result-headline">Couldn’t finish this choice</p>
          <p class="result-detail">{errorView.message}</p>
        </div>
      </div>
      <p class="choice-note">
        Nothing was deleted from your local pantry. You can retry this choice or cancel and keep
        using local-only mode.
      </p>
      <div class="choice-actions">
        {#if errorView.retryable}
          <button
            type="button"
            class="primary-btn"
            on:click={handleRetry}
            disabled={blockReason !== null}
          >
            <Icon name="refresh" size={18} />
            Try again
          </button>
        {/if}
        <button type="button" class="secondary-btn" on:click={closeOrReset}>Cancel</button>
      </div>
    </div>
  {:else}
    <div class="choice-card summary-card">
      <div class="result-row">
        <div class="result-icon" aria-hidden="true"><Icon name="archive" size={21} /></div>
        <div class="result-copy">
          <p class="count-line">{view.countLabel}</p>
          <p class="result-detail">{view.countsDetail}</p>
        </div>
      </div>
      <p class="safety-note">{view.localSafetyNote}</p>
    </div>

    {#if !effectiveOnline}
      <p class="choice-status warn" role="status">
        <Icon name="clock" size={16} />
        Offline — choosing to keep local items out of the shared pantry still works. Seeding or
        merging waits for a connection; your local pantry is unchanged.
      </p>
    {/if}

    <fieldset class="choice-options" disabled={phase === 'submitting'}>
      <legend class="sr-only">Choose how to use the household pantry</legend>
      {#each view.options as option (option.id)}
        <label
          class="choice-option"
          class:selected={selected === option.id}
          class:disabled={phase === 'submitting'}
        >
          <input
            type="radio"
            name="seed-choice-{role}"
            value={option.id}
            checked={selected === option.id}
            on:change={() => selectChoice(option.id)}
            disabled={phase === 'submitting'}
            aria-describedby="seed-choice-hint"
          />
          <span class="option-copy">
            <span class="option-title">{option.title}</span>
            <span class="option-desc">{option.description}</span>
            <span class="option-count">
              {option.writes ? view.countLabel : 'No shared items written'}
            </span>
          </span>
        </label>
      {/each}
    </fieldset>

    {#if phase === 'submitting'}
      <p class="choice-status" role="status" aria-live="polite">
        <Icon name="clock" size={16} />
        {selectedOption?.workingLabel ?? 'Applying your choice…'}
      </p>
    {/if}

    <p id="seed-choice-hint" class="choice-hint" class:warn={blockReason === 'offline'}>
      {hint ?? 'Nothing changes until you choose an option and confirm.'}
    </p>

    <div class="choice-actions">
      <button
        type="button"
        class="secondary-btn"
        on:click={closeOrReset}
        disabled={phase === 'submitting'}
      >
        Cancel
      </button>
      <button
        type="button"
        class="primary-btn"
        on:click={handleConfirm}
        disabled={blockReason !== null}
        aria-describedby="seed-choice-hint"
      >
        <Icon name="archive" size={18} />
        {phase === 'submitting'
          ? selectedOption?.workingLabel ?? 'Applying your choice…'
          : selectedOption?.confirmLabel ?? 'Confirm choice'}
      </button>
    </div>
  {/if}
</section>

<style>
  .seed-choice {
    margin-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    color: var(--ink);
  }
  .choice-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
  }
  .choice-heading { min-width: 0; }
  h4 {
    margin: 0;
    font-size: 0.9rem;
    font-weight: 750;
    color: var(--ink);
  }
  .choice-sub {
    margin: 3px 0 0;
    font-size: 0.78rem;
    line-height: 1.4;
    color: var(--muted);
  }
  .choice-close {
    width: 44px;
    height: 44px;
    flex-shrink: 0;
  }
  .choice-card {
    background: #eef5f9;
    border: 0;
    border-radius: 16px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .placeholder-card { flex-direction: row; align-items: flex-start; gap: 12px; }
  .placeholder-card strong { display: block; font-size: 0.9rem; color: var(--ink); }
  .placeholder-card p { margin: 4px 0 0; font-size: 0.79rem; line-height: 1.45; color: var(--muted); }
  .placeholder-icon,
  .result-icon {
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: #dceaf3;
    color: var(--petrol);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .result-row { display: flex; align-items: flex-start; gap: 12px; }
  .result-icon.ok { background: #dceaf3; color: var(--petrol); }
  .result-icon.error { background: #fbe1dc; color: #9e3526; }
  .result-copy { min-width: 0; flex: 1; }
  .result-headline,
  .count-line {
    margin: 0;
    font-size: 0.9rem;
    font-weight: 750;
    color: var(--ink);
    font-variant-numeric: tabular-nums;
  }
  .result-detail {
    margin: 4px 0 0;
    font-size: 0.79rem;
    line-height: 1.45;
    color: var(--muted);
  }
  .safety-note {
    margin: 0;
    font-size: 0.79rem;
    line-height: 1.45;
    color: var(--ink-soft);
    background: #ffffff;
    border-radius: 12px;
    padding: 10px 12px;
  }
  .success-card { background: #eef5f9; }
  .error-card { background: #fff0ed; }
  .choice-note {
    margin: 0;
    font-size: 0.78rem;
    line-height: 1.4;
    color: var(--ink-soft);
  }
  .result-stats {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .result-stats li {
    background: #ffffff;
    color: var(--petrol);
    border-radius: 999px;
    padding: 4px 9px;
    font-size: 0.72rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .choice-status {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.79rem;
    line-height: 1.4;
    color: var(--ink-soft);
  }
  .choice-status.warn {
    align-items: flex-start;
    color: #5c3b05;
    background: #fff2cf;
    border-radius: 12px;
    padding: 9px 11px;
  }
  .choice-options {
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .choice-option {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    min-height: 48px;
    padding: 12px 13px;
    border: 0;
    border-radius: 14px;
    background: #ffffff;
    color: var(--ink);
    cursor: pointer;
    touch-action: manipulation;
    box-shadow: 0 2px 8px rgba(27, 79, 114, 0.05);
  }
  .choice-option.selected { background: #dceaf3; }
  .choice-option.disabled { opacity: 0.65; cursor: default; }
  .choice-option input {
    width: 20px;
    height: 20px;
    margin: 1px 0 0;
    flex-shrink: 0;
    accent-color: var(--green);
  }
  .choice-option input:focus-visible {
    outline: 2px solid var(--green);
    outline-offset: 2px;
  }
  .option-copy { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .option-title { font-size: 0.9rem; font-weight: 750; color: var(--ink); }
  .choice-option.selected .option-title { color: var(--petrol); }
  .option-desc { font-size: 0.79rem; line-height: 1.45; color: var(--muted); }
  .option-count {
    align-self: flex-start;
    background: #e6f0f5;
    color: var(--petrol);
    border-radius: 999px;
    padding: 3px 8px;
    font-size: 0.72rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .choice-option.selected .option-count { background: #ffffff; }
  .choice-hint {
    margin: 0;
    font-size: 0.78rem;
    line-height: 1.4;
    color: var(--muted);
  }
  .choice-hint.warn { color: #5c3b05; }
  .choice-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .choice-actions > button { flex: 1 1 140px; min-height: 48px; }
</style>
