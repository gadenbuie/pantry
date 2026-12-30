<script lang="ts">
  import { activePantry } from '../lib/store';
  import { toasts } from '../lib/toast';
  import Icon from './Icon.svelte';

  async function undo(id: string, movementId?: string) {
    try {
      if (movementId && (await activePantry.undoMovement(movementId))) {
        toasts.push({ text: 'Change undone' }, 2000);
      }
    } catch {
      toasts.push({ text: 'Could not undo that change' }, 2600);
    }
    toasts.dismiss(id);
  }
</script>

<div class="toast-region" aria-live="polite" aria-atomic="false">
  {#each $toasts as toast (toast.id)}
    <div class="toast">
      <div class="toast-copy">
        <strong>{toast.text}</strong>
        {#if toast.detail}<span>{toast.detail}</span>{/if}
      </div>
      {#if toast.undoMovementId}
        <button type="button" class="toast-undo" on:click={() => undo(toast.id, toast.undoMovementId)}>
          Undo
        </button>
      {/if}
      <button type="button" class="toast-close" aria-label="Dismiss" on:click={() => toasts.dismiss(toast.id)}>
        <Icon name="close" size={16} />
      </button>
    </div>
  {/each}
</div>

<style>
  .toast-region {
    position: fixed;
    left: 12px;
    right: 12px;
    bottom: calc(84px + env(safe-area-inset-bottom, 0px));
    z-index: 100;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    pointer-events: none;
  }
  .toast {
    pointer-events: auto;
    width: min(100%, 480px);
    background: #ffffff;
    color: var(--ink);
    border-radius: 16px;
    padding: 12px 10px 12px 16px;
    box-shadow: 0 8px 28px rgba(24, 36, 45, 0.16), 0 2px 6px rgba(24, 36, 45, 0.06);
    display: flex;
    align-items: center;
    gap: 12px;
    animation: toast-in 180ms ease-out;
  }
  .toast-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .toast-copy strong { font-size: 0.92rem; font-weight: 700; color: var(--ink); overflow-wrap: anywhere; }
  .toast-copy span { font-size: 0.79rem; color: var(--muted); }
  .toast-undo {
    border: 0;
    background: var(--ice-soft);
    color: var(--petrol);
    border-radius: 10px;
    padding: 9px 13px;
    font: inherit;
    font-weight: 800;
    font-size: 0.86rem;
    cursor: pointer;
    min-height: 40px;
  }
  .toast-close {
    border: 0;
    background: transparent;
    color: var(--muted);
    padding: 10px 8px;
    cursor: pointer;
  }
  @keyframes toast-in { from { transform: translateY(10px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
</style>
