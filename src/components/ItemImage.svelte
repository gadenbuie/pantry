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
    width: 52px;
    height: 52px;
    border-radius: 13px;
    object-fit: contain;
    background: #fff;
    border: 1px solid var(--line);
  }
  .placeholder {
    display: grid;
    place-items: center;
    font-weight: 750;
    letter-spacing: -0.02em;
    color: #2e4d3d;
    background: #e5efe7;
    border-color: transparent;
  }
  .tone-1 { background: #f7ead5; color: #815621; }
  .tone-2 { background: #ebe7f7; color: #4c4280; }
  .tone-3 { background: #f8e4df; color: #8c4539; }
  .tone-4 { background: #e2eff3; color: #2f6271; }
  .sm { width: 42px; height: 42px; border-radius: 11px; font-size: 0.82rem; }
  .lg { width: 74px; height: 74px; border-radius: 18px; font-size: 1.3rem; }
</style>
