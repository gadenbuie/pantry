import type { Awaitable, RepositoryResult } from './pantryRepository.ts';

export type ShoppingListener = (ids: string[]) => void;
export type ShoppingUnsubscribe = () => void;

/**
 * Storage boundary for the explicit shopping-list selection. It exposes the
 * selected item IDs and the operations the UI needs; no AT Protocol or
 * transport types appear here. Shared-mode sync plugs in by implementing this
 * interface.
 */
export interface ShoppingListRepository {
  /** Subscribe to the current selected IDs; listeners are called immediately. */
  subscribe(listener: ShoppingListener): Awaitable<ShoppingUnsubscribe>;
  /** Load and return the current selected IDs, sanitized. */
  load(): Awaitable<string[]>;
  toggle(id: string): Awaitable<RepositoryResult<string[]>>;
  remove(id: string): Awaitable<RepositoryResult<string[]>>;
  clear(): Awaitable<RepositoryResult<string[]>>;
  has(id: string): Awaitable<boolean>;
}

/**
 * The same contract with synchronous returns, as implemented by the local
 * localStorage adapter and consumed by the existing synchronous facade.
 */
export type SyncShoppingRepository = {
  [K in keyof ShoppingListRepository]: ShoppingListRepository[K] extends (
    ...args: infer Args
  ) => Awaitable<infer Result>
    ? (...args: Args) => Result
    : never;
};
