import { stockStatus } from './pantry.ts';
import { localShoppingRepository } from './repository/localShoppingRepository.ts';
import {
  activeRepository,
  type ActivePantryRepository
} from './repository/activeRepository.ts';
import type { Awaitable, RepositoryResult } from './repository/pantryRepository.ts';
import type { SyncShoppingRepository } from './repository/shoppingRepository.ts';
import type { PantryItem } from './types.ts';

export { sanitizeShoppingIds, toggleShoppingId } from './repository/localShoppingRepository.ts';

/**
 * Resolves stored selected IDs against current pantry items, so deleted items
 * drop off automatically and well-stocked items can be picked just like low ones.
 */
export function selectedShoppingItems(items: PantryItem[], selectedIds: string[]): PantryItem[] {
  const selected = new Set(selectedIds);
  return items
    .filter((item) => selected.has(item.id))
    .sort((a, b) => {
      const rank = (item: PantryItem) => (stockStatus(item) === 'out' ? 0 : stockStatus(item) === 'low' ? 1 : 2);
      return rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
}

function unwrap<T>(result: RepositoryResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

/**
 * Svelte-store-compatible facade over a synchronous shopping-list repository.
 * The exported method signatures match the original localStorage store so UI
 * and tests are unchanged; local persistence lives in the local adapter.
 */
export function createShoppingFacade(repository: SyncShoppingRepository) {
  return {
    subscribe: repository.subscribe,

    toggle(id: string): void {
      unwrap(repository.toggle(id));
    },

    remove(id: string): void {
      unwrap(repository.remove(id));
    },

    clear(): void {
      unwrap(repository.clear());
    },

    has(id: string): boolean {
      return repository.has(id);
    }
  };
}

export type ShoppingListFacade = ReturnType<typeof createShoppingFacade>;

export const shoppingList = createShoppingFacade(localShoppingRepository);

/**
 * Active-mode shopping facade used by the app UI. Local mode resolves from the
 * localStorage adapter; shared mode writes explicit pick records through the
 * active shared repository and updates from its folded view.
 */
export function createActiveShoppingFacade(repository: ActivePantryRepository) {
  async function unwrap(result: Awaitable<RepositoryResult<string[]>>): Promise<string[]> {
    const settled = await result;
    if (!settled.ok) throw new Error(settled.error.message);
    return settled.value;
  }

  return {
    subscribe: repository.subscribeShopping,

    async toggle(id: string): Promise<void> {
      await unwrap(repository.toggleShopping(id));
    },

    async remove(id: string): Promise<void> {
      await unwrap(repository.removeShopping(id));
    },

    async clear(): Promise<void> {
      await unwrap(repository.clearShopping());
    },

    async has(id: string): Promise<boolean> {
      return await repository.hasShopping(id);
    }
  };
}

export type ActiveShoppingFacade = ReturnType<typeof createActiveShoppingFacade>;

export const activeShoppingList = createActiveShoppingFacade(activeRepository);
