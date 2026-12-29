<script lang="ts">
  import { pantry } from '../lib/store';
  import { toasts } from '../lib/toast';
  import Icon from './Icon.svelte';

  function undo(id: string, movementId?: string) {
    if (movementId && pantry.undoMovement(movementId)) {
      toasts.push({ text: 'Change undone' }, 2000);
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
    background: #183d2d;
    color: #fff;
    border-radius: 16px;
    padding: 12px 10px 12px 16px;
    box-shadow: 0 12px 32px rgba(18, 42, 31, 0.28);
    display: flex;
    align-items: center;
    gap: 12px;
    animation: toast-in 180ms ease-out;
  }
  .toast-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .toast-copy strong { font-size: 0.92rem; font-weight: 650; overflow-wrap: anywhere; }
  .toast-copy span { font-size: 0.79rem; color: rgba(255,255,255,0.76); }
  .toast-undo {
    border: 0;
    background: rgba(255,255,255,0.14);
    color: #fff;
    border-radius: 10px;
    padding: 9px 13px;
    font: inherit;
    font-weight: 700;
    font-size: 0.86rem;
    cursor: pointer;
    min-height: 40px;
  }
  .toast-close {
    border: 0;
    background: transparent;
    color: rgba(255,255,255,0.72);
    padding: 10px 8px;
    cursor: pointer;
  }
  @keyframes toast-in { from { transform: translateY(10px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
</style>
