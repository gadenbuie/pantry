<script lang="ts">
  import { iconPaths, type IconName } from '../lib/icons';

  export let name: IconName;
  export let size = 20;
  export let strokeWidth = 2;
  export let className = '';
</script>

<svg
  class={className}
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={strokeWidth}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {@html iconPaths[name]}
</svg>
