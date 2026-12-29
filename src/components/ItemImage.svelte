<script lang="ts">
  export let image = '';
  export let name = '';
  export let size = 'md';

  let failed = false;
  $: initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase())
    .join('');
  $: hue = Array.from(name).reduce((sum, char) => sum + char.charCodeAt(0), 0) % 5;
  $: if (image) failed = false;
</script>

{#if image && !failed}
  <img class="item-image {size}" src={image} alt="" loading="lazy" on:error={() => (failed = true)} />
{:else}
  <div class="item-image placeholder tone-{hue} {size}" aria-hidden="true">{initials || '•'}</div>
{/if}

<style>
  .item-image {
    flex-shrink: 0;
    width: 46px;
    height: 46px;
    border-radius: 12px;
    object-fit: contain;
    background: #fff;
    border: 0;
  }
  .placeholder {
    display: grid;
    place-items: center;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #1b4f72;
    background: #e6f0f5;
    border-color: transparent;
  }
  .tone-1 { background: #f9ecdc; color: #7a4b16; }
  .tone-2 { background: #e9ecf6; color: #3c4b86; }
  .tone-3 { background: #fbe7e2; color: #9e3526; }
  .tone-4 { background: #e4f1ef; color: #255c52; }
  .sm { width: 42px; height: 42px; border-radius: 11px; font-size: 0.82rem; }
  .lg { width: 74px; height: 74px; border-radius: 18px; font-size: 1.3rem; }
</style>
