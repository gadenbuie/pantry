import { get, writable } from 'svelte/store';
import { STORAGE_KEYS } from '../profile.ts';
import { ok, type RepositoryResult } from './pantryRepository.ts';
import type { SyncShoppingRepository } from './shoppingRepository.ts';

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

function loadInitialShoppingIds(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(SHOPPING_STORAGE_KEY);
    return raw ? sanitizeShoppingIds(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

/**
 * Local-only shopping-list repository preserving the existing localStorage
 * storage: key `pantry-{profile}-shopping-list-v1`, JSON array of selected
 * item IDs, and the original write/subscribe timing. Every method completes
 * synchronously.
 */
export function createLocalShoppingRepository(): SyncShoppingRepository {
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
    subscribe(listener) {
      return store.subscribe(listener);
    },

    load() {
      let snapshot: string[] = [];
      const unsubscribe = store.subscribe((value) => {
        snapshot = value;
      });
      unsubscribe();
      return snapshot;
    },

    toggle(id: string): RepositoryResult<string[]> {
      store.update((ids) => toggleShoppingId(ids, id));
      return ok(get(store));
    },

    remove(id: string): RepositoryResult<string[]> {
      store.update((ids) => (ids.includes(id) ? ids.filter((entry) => entry !== id) : ids));
      return ok(get(store));
    },

    clear(): RepositoryResult<string[]> {
      store.set([]);
      return ok([]);
    },

    has(id: string): boolean {
      return get(store).includes(id);
    }
  };
}

/** Shared local-only repository backing the app's `shoppingList` facade. */
export const localShoppingRepository = createLocalShoppingRepository();
