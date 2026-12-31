import type { PantryData } from './types.ts';

export type PantryViewPhase = 'loading' | 'empty' | 'ready';

export interface PantryViewPhaseInput {
  /** True while shared household data is restoring or hydrating from IndexedDB. */
  hydrating: boolean;
  itemCount: number;
}

/**
 * Decide what the Pantry screen renders. Shared hydration takes precedence over
 * the item count so a cold start or account/Space switch shows a loading
 * skeleton instead of the empty-pantry callout until the cached view is ready.
 * Local-only starts with `hydrating: false`, so its synchronous data renders
 * as empty or ready immediately.
 */
export function resolvePantryViewPhase(input: PantryViewPhaseInput): PantryViewPhase {
  if (input.hydrating) return 'loading';
  return input.itemCount > 0 ? 'ready' : 'empty';
}

/** Item count helper that tolerates the transient pre-hydration empty view. */
export function pantryItemCount(data: Pick<PantryData, 'items'> | null | undefined): number {
  return Array.isArray(data?.items) ? data.items.length : 0;
}
