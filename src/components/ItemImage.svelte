<script lang="ts">
  import Icon from './Icon.svelte';

  export let image = '';
  export let name = '';
  export let size = 'md';
  /** True while product details (and potentially an image URL) are still being looked up. */
  export let loading = false;

  let loadedSrc = '';
  let failedSrc = '';

  $: isLoaded = Boolean(image) && loadedSrc === image;
  $: isFailed = Boolean(image) && failedSrc === image;
  $: showSpinner = loading || (Boolean(image) && !isLoaded && !isFailed);
  $: iconSize = size === 'lg' ? 28 : size === 'sm' ? 17 : 20;
</script>

<div class="item-image-frame {size}" aria-busy={showSpinner}>
  <div class="placeholder" aria-hidden="true">
    <Icon name="box" size={iconSize} strokeWidth={2} />
  </div>
  {#if image && !isFailed}
    {#key image}
      <img
        class="product-img"
        class:visible={isLoaded}
        src={image}
        alt={name ? `${name} product photo` : ''}
        loading="lazy"
        decoding="async"
        on:load={() => (loadedSrc = image)}
        on:error={() => (failedSrc = image)}
      />
    {/key}
  {/if}
  {#if showSpinner}
    <span class="image-loading-badge" class:lg={size === 'lg'} aria-hidden="true">
      <span class="image-spinner"></span>
    </span>
  {/if}
</div>

<style>
  .item-image-frame {
    position: relative;
    flex-shrink: 0;
    width: 46px;
    height: 46px;
    border-radius: 12px;
    background: #e6f0f5;
    overflow: hidden;
  }
  .placeholder {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: #1b4f72;
    background: #e6f0f5;
  }
  .product-img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: #ffffff;
    border: 0;
    opacity: 0;
    transition: opacity 180ms ease-out;
  }
  .product-img.visible { opacity: 1; }
  .image-loading-badge {
    position: absolute;
    right: 2px;
    bottom: 2px;
    width: 17px;
    height: 17px;
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 1px 4px rgba(27, 79, 114, 0.22);
    display: grid;
    place-items: center;
    z-index: 2;
  }
  .image-loading-badge.lg { width: 21px; height: 21px; right: 4px; bottom: 4px; }
  .image-spinner {
    width: 11px;
    height: 11px;
    border-radius: 50%;
    border: 2px solid #c9dce8;
    border-top-color: #1b4f72;
    animation: image-spin 700ms linear infinite;
  }
  .image-loading-badge.lg .image-spinner { width: 13px; height: 13px; }
  .sm { width: 42px; height: 42px; border-radius: 11px; }
  .lg { width: 74px; height: 74px; border-radius: 18px; }

  @keyframes image-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .product-img { transition: none; }
    .image-spinner { animation: none; }
  }
</style>
