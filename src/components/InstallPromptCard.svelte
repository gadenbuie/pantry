<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import type { InstallPromptPlatform } from '../lib/installPrompt.ts';

  export let title: string;
  export let detail: string;
  export let platform: InstallPromptPlatform | null = null;
  export let onDismiss: (() => void) | null = null;
  export let dismissAriaLabel = 'Dismiss save-to-home-screen tip';
  export let dismissText: string | null = null;
  export let copyLabel: string | null = null;
  export let onCopy: (() => void | Promise<void>) | null = null;
  export let copyDisabled = false;
  export let copyStatus: string | null = null;
  export let copyError: string | null = null;

  let copying = false;
  let dialogEl: HTMLDivElement;
  $: showArrow = platform === 'ios';

  function portal(node: Element) {
    if (typeof document === 'undefined') return;
    document.body.appendChild(node);
    return () => node.remove();
  }

  async function handleCopy(): Promise<void> {
    if (!onCopy || copying) return;
    copying = true;
    try {
      await onCopy();
    } finally {
      copying = false;
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!onDismiss) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      onDismiss();
      return;
    }
    if (event.key === 'Tab' && dialogEl) {
      const focusable = Array.from(
        dialogEl.querySelectorAll<HTMLElement>('button:not([disabled]), [href]')
      ).filter((el) => el.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogEl)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  onMount(() => {
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement as HTMLElement | null;
    document.body.style.overflow = 'hidden';
    dialogEl?.focus({ preventScroll: true });
    window.addEventListener('keydown', handleKeydown, true);
    return () => {
      window.removeEventListener('keydown', handleKeydown, true);
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus?.({ preventScroll: true });
    };
  });
</script>

<div
  class="install-backdrop"
  role="presentation"
  {@attach portal}
  on:click={(event) => event.target === event.currentTarget && onDismiss?.()}
>
  <div class="install-sheet-wrap">
    <div
      bind:this={dialogEl}
      tabindex="-1"
      class="install-sheet"
      role="dialog"
      aria-modal="true"
      aria-labelledby="install-prompt-title"
    >
      <div class="install-grabber" aria-hidden="true"></div>
      {#if onDismiss && !dismissText}
        <button
          type="button"
          class="install-dismiss"
          aria-label={dismissAriaLabel}
          on:click={onDismiss}
        >
          <Icon name="close" size={18} />
        </button>
      {/if}
      <div class="install-hero">
        <span class="install-icon" aria-hidden="true"><Icon name="home" size={26} /></span>
        <div class="install-copy">
          <h2 id="install-prompt-title">{title}</h2>
          <p>{detail}</p>
        </div>
      </div>
      {#if onCopy}
        <button
          type="button"
          class="primary-btn install-copy-btn"
          on:click={handleCopy}
          disabled={copying || copyDisabled}
        >
          <Icon name="copy" size={17} />
          {copying ? 'Copying…' : copyLabel ?? 'Copy invite link'}
        </button>
        {#if copyStatus}
          <p class="install-status" role="status">
            <Icon name="check-circle" size={16} /> {copyStatus}
          </p>
        {/if}
        {#if copyError}
          <p class="install-error" role="alert">{copyError}</p>
        {/if}
      {/if}
      {#if onDismiss && dismissText}
        <button type="button" class="secondary-btn install-continue-btn" on:click={onDismiss}>
          {dismissText}
        </button>
      {/if}
    </div>
    {#if showArrow}
      <span class="install-arrow" aria-hidden="true"></span>
    {/if}
  </div>
</div>

<style>
  .install-backdrop {
    position: fixed;
    inset: 0;
    z-index: 90;
    background: rgba(15, 31, 42, 0.44);
    backdrop-filter: blur(3px);
    -webkit-backdrop-filter: blur(3px);
    display: flex;
    align-items: flex-end;
    justify-content: center;
    padding: 16px 10px 26px;
    animation: install-fade-in 160ms ease-out;
  }
  .install-sheet-wrap {
    position: relative;
    width: min(100%, 520px);
  }
  .install-sheet {
    position: relative;
    width: 100%;
    min-height: min(42dvh, 360px);
    max-height: min(64dvh, 560px);
    overflow-y: auto;
    background: var(--surface);
    color: var(--ink);
    border-radius: 26px;
    padding: 12px 20px 20px;
    box-shadow: 0 -10px 40px rgba(15, 31, 42, 0.24), 0 4px 16px rgba(15, 31, 42, 0.12);
    display: flex;
    flex-direction: column;
    gap: 14px;
    outline: none;
    animation: install-sheet-up 260ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .install-grabber {
    width: 38px;
    height: 4px;
    background: #d3e0e7;
    border-radius: 999px;
    margin: 0 auto 2px;
    flex-shrink: 0;
  }
  .install-dismiss {
    position: absolute;
    top: 14px;
    right: 14px;
    width: 44px;
    height: 44px;
    border: 0;
    border-radius: 13px;
    background: var(--ice-soft);
    color: var(--ink-soft);
    display: grid;
    place-items: center;
    cursor: pointer;
    touch-action: manipulation;
  }
  .install-hero {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding-right: 40px;
    margin-top: 6px;
  }
  .install-icon {
    width: 48px;
    height: 48px;
    border-radius: 15px;
    background: #dceaf3;
    color: var(--petrol);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .install-copy { flex: 1; min-width: 0; }
  .install-copy h2 {
    margin: 0;
    font-size: 1.15rem;
    line-height: 1.25;
    letter-spacing: -0.02em;
    color: var(--ink);
  }
  .install-copy p {
    margin: 6px 0 0;
    font-size: 0.88rem;
    color: var(--muted);
    line-height: 1.48;
  }
  .install-copy-btn, .install-continue-btn {
    width: 100%;
    min-height: 48px;
  }
  .install-status, .install-error {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    margin: 0;
    font-size: 0.82rem;
    line-height: 1.42;
  }
  .install-status { color: var(--petrol); }
  .install-error { color: #9e3526; }
  .install-arrow {
    position: absolute;
    left: 50%;
    bottom: -11px;
    width: 0;
    height: 0;
    border-left: 12px solid transparent;
    border-right: 12px solid transparent;
    border-top: 12px solid var(--surface);
    transform: translateX(-50%);
    filter: drop-shadow(0 3px 4px rgba(15, 31, 42, 0.18));
    pointer-events: none;
    animation: install-arrow-bob 1.45s ease-in-out infinite;
  }
  .install-dismiss:focus-visible, .install-copy-btn:focus-visible, .install-continue-btn:focus-visible {
    outline: 2px solid var(--petrol);
    outline-offset: 2px;
  }
  @keyframes install-fade-in { from { opacity: 0; } to { opacity: 1; } }
  @keyframes install-sheet-up {
    from { transform: translateY(70px); opacity: 0; }
    to { transform: translateY(0); opacity: 1; }
  }
  @keyframes install-arrow-bob {
    0%, 100% { transform: translate(-50%, 0); }
    50% { transform: translate(-50%, 4px); }
  }
  @media (prefers-reduced-motion: reduce) {
    .install-backdrop, .install-sheet, .install-arrow { animation: none; }
  }
</style>
