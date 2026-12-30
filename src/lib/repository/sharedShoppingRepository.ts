import { ok } from './pantryRepository.ts';
import type { ShoppingListRepository } from './shoppingRepository.ts';
import type { SharedPantryRepository } from './sharedPantryRepository.ts';

export type SharedShoppingRepository = ShoppingListRepository;

/**
 * Shared-mode shopping-list repository backed by explicit shopping-pick
 * records in the shared pantry repository. Selections are never derived from
 * stock status, and every toggle/remove/clear writes pick operations through
 * the shared repository's outbox + optimistic cache path.
 */
export function createSharedShoppingRepository(
  pantry: SharedPantryRepository
): SharedShoppingRepository {
  return {
    subscribe(listener) {
      return pantry.subscribeView((view) => listener([...view.selectedShoppingIds]));
    },

    async load(): Promise<string[]> {
      const view = await pantry.loadView();
      return [...view.selectedShoppingIds];
    },

    toggle(id: string) {
      return pantry.toggleShoppingPick(id);
    },

    async remove(id: string) {
      const view = await pantry.loadView();
      if (!view.selectedShoppingIds.includes(id)) {
        return ok<string[]>([...view.selectedShoppingIds]);
      }
      return pantry.setShoppingPick(id, false);
    },

    clear() {
      return pantry.clearShoppingPicks();
    },

    async has(id: string): Promise<boolean> {
      const view = await pantry.loadView();
      return view.selectedShoppingIds.includes(id);
    }
  };
}
