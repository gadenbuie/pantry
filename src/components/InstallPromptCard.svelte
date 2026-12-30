<script lang="ts">
  import Icon from './Icon.svelte';

  export let title: string;
  export let detail: string;
  export let onDismiss: (() => void) | null = null;
  export let dismissAriaLabel = 'Dismiss save-to-home-screen tip';
  export let dismissText: string | null = null;
  export let copyLabel: string | null = null;
  export let onCopy: (() => void | Promise<void>) | null = null;
  export let copyDisabled = false;
  export let copyStatus: string | null = null;
  export let copyError: string | null = null;

  let copying = false;

  async function handleCopy(): Promise<void> {
    if (!onCopy || copying) return;
    copying = true;
    try {
      await onCopy();
    } finally {
      copying = false;
    }
  }
</script>

<aside class="install-card" aria-label="Save Pantry to your Home Screen">
  <span class="install-icon" aria-hidden="true"><Icon name="home" size={21} /></span>
  <div class="install-copy">
    <strong>{title}</strong>
    <p>{detail}</p>
    {#if onCopy}
      <div class="install-actions">
        <button
          type="button"
          class="secondary-btn install-copy-btn"
          on:click={handleCopy}
          disabled={copying || copyDisabled}
        >
          <Icon name="copy" size={16} />
          {copying ? 'Copying…' : copyLabel ?? 'Copy invite link'}
        </button>
        {#if onDismiss && dismissText}
          <button type="button" class="text-btn install-continue-btn" on:click={onDismiss}>
            {dismissText}
          </button>
        {/if}
      </div>
      {#if copyStatus}
        <p class="install-status" role="status">
          <Icon name="check-circle" size={15} /> {copyStatus}
        </p>
      {/if}
      {#if copyError}
        <p class="install-error" role="alert">{copyError}</p>
      {/if}
    {/if}
  </div>
  {#if onDismiss && !dismissText}
    <button
      type="button"
      class="install-dismiss"
      aria-label={dismissAriaLabel}
      on:click={onDismiss}
    >
      <Icon name="close" size={16} />
    </button>
  {/if}
</aside>

<style>
  .install-card {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    background: #eef5f9;
    border: 0;
    border-radius: 16px;
    padding: 12px 10px 12px 12px;
    margin: 4px 0 12px;
    box-shadow: 0 2px 8px rgba(27, 79, 114, 0.05);
    color: var(--ink);
  }
  .install-icon {
    width: 38px;
    height: 38px;
    border-radius: 12px;
    background: #dceaf3;
    color: var(--petrol);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .install-copy { flex: 1; min-width: 0; }
  .install-copy strong { display: block; font-size: 0.9rem; color: var(--ink); line-height: 1.3; }
  .install-copy p { margin: 3px 0 0; font-size: 0.79rem; color: var(--muted); line-height: 1.42; }
  .install-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    margin-top: 8px;
  }
  .install-copy-btn {
    min-height: 44px;
    padding: 8px 12px;
    font-size: 0.82rem;
  }
  .install-continue-btn {
    min-height: 44px;
    padding: 6px 8px;
    font-size: 0.8rem;
  }
  .install-status, .install-error {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    margin: 8px 0 0;
    font-size: 0.79rem;
    line-height: 1.4;
  }
  .install-status { color: var(--petrol); }
  .install-error { color: #9e3526; }
  .install-dismiss {
    width: 44px;
    height: 44px;
    min-height: 44px;
    border: 0;
    border-radius: 12px;
    background: #e6f0f5;
    color: var(--ink-soft);
    display: grid;
    place-items: center;
    cursor: pointer;
    flex-shrink: 0;
    touch-action: manipulation;
  }
  .install-dismiss:focus-visible, .install-copy-btn:focus-visible, .install-continue-btn:focus-visible {
    outline: 2px solid var(--petrol);
    outline-offset: 2px;
  }
</style>
