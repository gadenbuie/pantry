import { derived, writable } from 'svelte/store';
import {
  wireToItemMetadata,
  wireToMovement,
  wireToShoppingPick,
  type WireRecord
} from '../atproto/records.ts';
import { normalizeBarcode } from '../pantry.ts';
import { PANTRY_RECORD_COLLECTIONS, type PantryCollection } from '../shared/records.ts';
import type {
  ItemMetadataRecord,
  ShoppingPickRecord,
  StockMovementRecord
} from '../shared/records.ts';
import { barcodeItemKey } from '../shared/keys.ts';
import { buildSharedPantryView, type SharedPantryView } from '../shared/view.ts';
import { cacheKey, cachePrefix, type SyncScope } from '../sync/namespaces.ts';
import type { KeyValueStore } from '../sync/keyValueStore.ts';
import type { PantryData, PantryItem } from '../types.ts';
import type { PantryListener, PantryRepository, PantryUnsubscribe } from './pantryRepository.ts';

export const CACHED_SPACE_RECORD_VERSION = 1;

/**
 * One cached Space record in a scope's cache namespace. The cache stores the
 * wire record payload plus its repository coordinates; mapping to a domain
 * record happens on read so a cached payload can never bypass validation.
 */
export type CachedSpaceRecord = {
  version: typeof CACHED_SPACE_RECORD_VERSION;
  authorDid: string;
  collection: PantryCollection;
  recordKey: string;
  record: WireRecord;
};

const COLLECTIONS = new Set<string>(Object.values(PANTRY_RECORD_COLLECTIONS));

function isPantryCollection(value: unknown): value is PantryCollection {
  return typeof value === 'string' && COLLECTIONS.has(value);
}

/**
 * Cache key for one authored Space record. The composite key includes the
 * author DID and collection so records from different members or collections
 * with the same record key never overwrite each other; `cacheKey` encodes the
 * whole composite under the profile/account/Space prefix.
 */
export function cachedRecordKey(
  scope: SyncScope,
  authorDid: string,
  collection: PantryCollection,
  recordKey: string
): string {
  return cacheKey(scope, `${authorDid}/${collection}/${recordKey}`);
}

/** Validate the cached envelope; record payload validation happens on domain mapping. */
export function parseCachedSpaceRecord(raw: unknown): CachedSpaceRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Partial<CachedSpaceRecord> & { record?: unknown };
  if (candidate.version !== CACHED_SPACE_RECORD_VERSION) return null;
  if (typeof candidate.authorDid !== 'string' || !candidate.authorDid) return null;
  if (!isPantryCollection(candidate.collection)) return null;
  if (typeof candidate.recordKey !== 'string' || !candidate.recordKey) return null;
  if (!candidate.record || typeof candidate.record !== 'object' || Array.isArray(candidate.record)) {
    return null;
  }
  const recordType = (candidate.record as { $type?: unknown }).$type;
  if (recordType !== candidate.collection) return null;
  return {
    version: CACHED_SPACE_RECORD_VERSION,
    authorDid: candidate.authorDid,
    collection: candidate.collection,
    recordKey: candidate.recordKey,
    record: candidate.record as WireRecord
  };
}

export type SharedPantryViewListener = (view: SharedPantryView) => void;
export type SharedPantryViewUnsubscribe = () => void;

export type SharedPantryRepositoryOptions = {
  store: KeyValueStore;
  scope: SyncScope;
};

/**
 * Read/subscribe portion of `PantryRepository` for shared pantry mode. `load`,
 * `loadView`, and `refresh` are async because the cache lives in a
 * KeyValueStore; `subscribe` still satisfies the Svelte store contract with a
 * synchronous unsubscribe and an immediate call with the current snapshot.
 */
export type SharedPantryReadRepository = Pick<PantryRepository, 'load' | 'findByBarcode'> & {
  readonly scope: SyncScope;
  /** Svelte store contract: synchronous unsubscribe, immediate listener call. */
  subscribe(listener: PantryListener): PantryUnsubscribe;
  subscribeView(listener: SharedPantryViewListener): SharedPantryViewUnsubscribe;
  loadView(): Promise<SharedPantryView>;
  /** Re-read the scoped cache, fold it, and publish the new view. */
  refresh(): Promise<SharedPantryView>;
};

function emptyView(): SharedPantryView {
  return buildSharedPantryView({});
}

/**
 * Shared pantry repository read path over the profile/account/Space cache:
 * cached wire records are mapped to domain records, folded into the
 * `PantryData` view (quantity/status/usage derived, never cached), and picks
 * are resolved only against visible items.
 */
export function createSharedPantryRepository(
  options: SharedPantryRepositoryOptions
): SharedPantryReadRepository {
  const { store, scope } = options;
  // Validate the scope up front and bind reads to this scope's cache prefix.
  const prefix = cachePrefix(scope);

  const viewStore = writable<SharedPantryView>(emptyView());
  const dataStore = derived(viewStore, ($view) => $view.data);

  async function readRecords(): Promise<{
    metadata: ItemMetadataRecord[];
    movements: StockMovementRecord[];
    picks: ShoppingPickRecord[];
  }> {
    const metadata: ItemMetadataRecord[] = [];
    const movements: StockMovementRecord[] = [];
    const picks: ShoppingPickRecord[] = [];

    let keys: string[] = [];
    try {
      keys = await store.listKeys(prefix);
    } catch {
      return { metadata, movements, picks };
    }

    for (const key of keys) {
      let raw: string | undefined;
      try {
        raw = await store.get(key);
      } catch {
        continue;
      }
      if (raw === undefined) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const entry = parseCachedSpaceRecord(parsed);
      if (!entry) continue;
      const coordinates = { authorDid: entry.authorDid, recordKey: entry.recordKey };
      try {
        switch (entry.collection) {
          case PANTRY_RECORD_COLLECTIONS.item:
            metadata.push(wireToItemMetadata(entry.record, coordinates));
            break;
          case PANTRY_RECORD_COLLECTIONS.movement:
            movements.push(wireToMovement(entry.record, coordinates));
            break;
          case PANTRY_RECORD_COLLECTIONS.shoppingPick:
            picks.push(wireToShoppingPick(entry.record, coordinates));
            break;
        }
      } catch {
        // Malformed wire payload or coordinates: ignore this cached record.
      }
    }

    return { metadata, movements, picks };
  }

  async function refresh(): Promise<SharedPantryView> {
    const records = await readRecords();
    const view = buildSharedPantryView(records);
    viewStore.set(view);
    return view;
  }

  return {
    scope,

    subscribe(listener: PantryListener): PantryUnsubscribe {
      return dataStore.subscribe(listener);
    },

    subscribeView(listener: SharedPantryViewListener): SharedPantryViewUnsubscribe {
      return viewStore.subscribe(listener);
    },

    async load(): Promise<PantryData> {
      return (await refresh()).data;
    },

    async loadView(): Promise<SharedPantryView> {
      return refresh();
    },

    refresh,

    async findByBarcode(barcode: string): Promise<PantryItem | undefined> {
      const normalized = normalizeBarcode(barcode);
      if (!normalized) return undefined;
      const itemKey = barcodeItemKey(normalized);
      const { data } = await refresh();
      return data.items.find(
        (item) => item.barcode === normalized || (itemKey !== null && item.id === itemKey)
      );
    }
  };
}
