import { get, writable } from 'svelte/store';
import { stockStatus } from './pantry.ts';
import { STORAGE_KEYS } from './profile.ts';
import type { PantryItem } from './types.ts';

const SHOPPING_STORAGE_KEY = STORAGE_KEYS.shoppingList;
const MAX_SELECTED = 1000;

export function sanitizeShoppingIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const id = entry.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= MAX_SELECTED) break;
  }
  return ids;
}

export function toggleShoppingId(ids: string[], id: string): string[] {
  if (!id) return ids;
  return ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id];
}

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

function loadInitialShoppingIds(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(SHOPPING_STORAGE_KEY);
    return raw ? sanitizeShoppingIds(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

function createShoppingListStore() {
  const store = writable<string[]>(loadInitialShoppingIds());
  store.subscribe((value) => {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(SHOPPING_STORAGE_KEY, JSON.stringify(value));
    } catch (error) {
      console.warn('Could not save shopping list', error);
    }
  });

  return {
    subscribe: store.subscribe,

    toggle(id: string) {
      store.update((ids) => toggleShoppingId(ids, id));
    },

    remove(id: string) {
      store.update((ids) => (ids.includes(id) ? ids.filter((entry) => entry !== id) : ids));
    },

    clear() {
      store.set([]);
    },

    has(id: string): boolean {
      return get(store).includes(id);
    }
  };
}

export const shoppingList = createShoppingListStore();
