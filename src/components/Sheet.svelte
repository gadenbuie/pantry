<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';

  export let title = '';
  export let subtitle = '';
  export let onClose: () => void = () => {};
  export let className = '';
  export let hideHeader = false;

  let dialogEl: HTMLDivElement;

  onMount(() => {
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement as HTMLElement | null;
    document.body.style.overflow = 'hidden';
    dialogEl?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus?.({ preventScroll: true });
    };
  });

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'Tab' && dialogEl) {
      const focusable = Array.from(
        dialogEl.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href]')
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
</script>

<svelte:window on:keydown={handleKeydown} />

<div class="sheet-backdrop" on:click={(e) => e.target === e.currentTarget && onClose()} role="presentation">
  <div bind:this={dialogEl} tabindex="-1" class="sheet {className}" role="dialog" aria-modal="true" aria-label={title || 'Details'}>
    <div class="sheet-grabber" aria-hidden="true"></div>
    {#if !hideHeader}
      <header class="sheet-header">
        <div class="sheet-heading">
          <h2>{title}</h2>
          {#if subtitle}<p>{subtitle}</p>{/if}
        </div>
        <button type="button" class="icon-btn subtle" aria-label="Close" on:click={onClose}>
          <Icon name="close" size={20} />
        </button>
      </header>
    {/if}
    <div class="sheet-body">
      <slot />
    </div>
  </div>
</div>

<style>
  .sheet-backdrop {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: rgba(18, 30, 24, 0.48);
    backdrop-filter: blur(3px);
    display: flex;
    align-items: flex-end;
    justify-content: center;
    padding: 20px 0 0;
    animation: fade-in 150ms ease-out;
  }
  .sheet {
    width: min(100%, 560px);
    max-height: min(92dvh, 900px);
    background: var(--surface);
    color: var(--ink);
    border-radius: 28px 28px 0 0;
    box-shadow: 0 -12px 50px rgba(20, 35, 27, 0.2);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    outline: none;
    animation: sheet-up 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }
  .sheet-grabber {
    width: 38px;
    height: 4px;
    background: #d4d8d2;
    border-radius: 999px;
    margin: 10px auto 2px;
    flex-shrink: 0;
  }
  .sheet-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    padding: 12px 22px 14px;
    border-bottom: 1px solid var(--line-soft);
  }
  .sheet-heading { min-width: 0; }
  h2 {
    margin: 0;
    font-size: 1.2rem;
    line-height: 1.3;
    letter-spacing: -0.02em;
  }
  .sheet-heading p {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 0.86rem;
    overflow-wrap: anywhere;
  }
  .sheet-body {
    color: var(--ink);
    overflow-y: auto;
    padding: 20px 22px 22px;
    -webkit-overflow-scrolling: touch;
  }
  @media (min-width: 700px) {
    .sheet-backdrop { align-items: center; padding: 24px; }
    .sheet { border-radius: 28px; max-height: 88vh; }
    .sheet-grabber { display: none; }
    .sheet-header { padding-top: 20px; }
  }
  @keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }
  @keyframes sheet-up { from { transform: translateY(40px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
  @media (prefers-reduced-motion: reduce) {
    .sheet-backdrop, .sheet { animation: none; }
  }
</style>
