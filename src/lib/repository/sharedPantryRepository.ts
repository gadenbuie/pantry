import { derived, writable } from 'svelte/store';
import {
  MAX_BATCH_ID_LENGTH,
  MAX_LOW_THRESHOLD,
  itemMetadataToWire,
  movementToWire,
  shoppingPickToWire,
  wireToItemMetadata,
  wireToMovement,
  wireToShoppingPick,
  type WireRecord
} from '../atproto/records.ts';
import { isValidBarcode, normalizeBarcode } from '../pantry.ts';
import { foldAllMovements } from '../shared/fold.ts';
import {
  barcodeItemKey,
  createManualItemKey,
  isItemKey,
  isManualItemKey,
  type ItemKey
} from '../shared/keys.ts';
import { mergeAllItemMetadata, selectLatestMetadata } from '../shared/metadata.ts';
import { mergeShoppingPicks } from '../shared/picks.ts';
import {
  PANTRY_RECORD_COLLECTIONS,
  type ItemMetadata,
  type ItemMetadataRecord,
  type MergedItemMetadata,
  type PantryCollection,
  type ShoppingPick,
  type ShoppingPickRecord,
  type StockMovement,
  type StockMovementRecord
} from '../shared/records.ts';
import {
  buildSharedPantryView,
  sharedMovementId,
  type SharedPantryView
} from '../shared/view.ts';
import { cacheKey, cachePrefix, type SyncScope } from '../sync/namespaces.ts';
import type { KeyValueStore } from '../sync/keyValueStore.ts';
import { Outbox, type OutboxEntry, type OutboxRecord } from '../sync/outbox.ts';
import type { Movement, MovementSource, PantryData, PantryItem, QueuedScan } from '../types.ts';
import {
  fail,
  ok,
  type ApplyScanQueueResult,
  type PantryCreateInput,
  type PantryCreateResult,
  type PantryItemPatch,
  type PantryListener,
  type PantryRepository,
  type PantryUnsubscribe,
  type RepositoryResult
} from './pantryRepository.ts';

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
  /** Injectable clock (milliseconds) shared by records and the outbox. */
  now?: () => number;
  /** Injectable random bytes for deterministic TIDs in tests. */
  random?: (length: number) => Uint8Array;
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

/**
 * Shared repository with the local-first write methods. Each write enqueues a
 * durable outbox operation and applies the wire record to the scoped cache so
 * the folded view updates optimistically; transport flush is a separate layer.
 */
export type SharedPantryRepository = SharedPantryReadRepository &
  Pick<
    PantryRepository,
    'adjustItem' | 'applyScanQueue' | 'createItem' | 'updateItem' | 'deleteItem' | 'undoMovement'
  > & {
    setShoppingPick(id: string, selected: boolean): Promise<RepositoryResult<string[]>>;
    toggleShoppingPick(id: string): Promise<RepositoryResult<string[]>>;
    clearShoppingPicks(): Promise<RepositoryResult<string[]>>;
  };

type SharedRecords = {
  metadata: ItemMetadataRecord[];
  movements: StockMovementRecord[];
  picks: ShoppingPickRecord[];
};

function emptyView(): SharedPantryView {
  return buildSharedPantryView({});
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Match the wire mapper's text sanitization so batch detection compares canonical ids. */
function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

function cleanImageUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return '';
  if (!/^https?:\/\/[^\s\u0000-\u001f\u007f-\u009f]+$/.test(trimmed)) return '';
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? trimmed : '';
  } catch {
    return '';
  }
}

function validBarcodeOf(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = normalizeBarcode(value);
  return normalized && isValidBarcode(normalized) ? normalized : undefined;
}

function nextTimestamp(previous: number, current: number): number {
  const floor = Number.isFinite(previous) ? Math.max(0, Math.round(previous)) + 1 : 0;
  const clock = Number.isFinite(current) ? Math.max(0, Math.round(current)) : 0;
  return Math.max(clock, floor);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return typeof error === 'string' ? error : 'Unknown storage error';
}

function isMovementSource(value: unknown): value is MovementSource {
  return value === 'scan' || value === 'manual' || value === 'undo';
}

/**
 * Shared pantry repository over the profile/account/Space cache:
 * cached wire records are mapped to domain records, folded into the
 * `PantryData` view (quantity/status/usage derived, never cached), and picks
 * are resolved only against visible items. Writes append metadata, movement,
 * or pick records through the durable outbox and update the cache optimistically.
 */
export function createSharedPantryRepository(
  options: SharedPantryRepositoryOptions
): SharedPantryRepository {
  const { store, scope } = options;
  // Validate the scope up front and bind reads to this scope's cache prefix.
  const prefix = cachePrefix(scope);
  const clock = options.now ?? (() => Date.now());
  const outbox = new Outbox({
    store,
    now: clock,
    ...(options.random ? { random: options.random } : {})
  });

  const viewStore = writable<SharedPantryView>(emptyView());
  const dataStore = derived(viewStore, ($view) => $view.data);

  let queue: Promise<unknown> = Promise.resolve();
  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  function emptyRecords(): SharedRecords {
    return { metadata: [], movements: [], picks: [] };
  }

  function appendCachedRecord(records: SharedRecords, parsed: unknown): void {
    const entry = parseCachedSpaceRecord(parsed);
    if (!entry) return;
    const coordinates = { authorDid: entry.authorDid, recordKey: entry.recordKey };
    try {
      switch (entry.collection) {
        case PANTRY_RECORD_COLLECTIONS.item:
          records.metadata.push(wireToItemMetadata(entry.record, coordinates));
          break;
        case PANTRY_RECORD_COLLECTIONS.movement:
          records.movements.push(wireToMovement(entry.record, coordinates));
          break;
        case PANTRY_RECORD_COLLECTIONS.shoppingPick:
          records.picks.push(wireToShoppingPick(entry.record, coordinates));
          break;
      }
    } catch {
      // Malformed wire payload or coordinates: ignore this cached record.
    }
  }

  /**
   * Strict pre-read for writes: storage failures propagate so a write never
   * mistakes an unreadable cache for an empty pantry.
   */
  async function readRecordsStrict(): Promise<SharedRecords> {
    const records = emptyRecords();
    const keys = await store.listKeys(prefix);
    for (const key of keys) {
      const raw = await store.get(key);
      if (raw === undefined) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      appendCachedRecord(records, parsed);
    }
    return records;
  }

  /**
   * Tolerant read path for load/subscribe: storage failures fall back to an
   * empty view so local-only UI stays usable, while corrupt entries are skipped.
   */
  async function readRecordsTolerant(): Promise<SharedRecords> {
    const records = emptyRecords();
    let keys: string[] = [];
    try {
      keys = await store.listKeys(prefix);
    } catch {
      return records;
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
      appendCachedRecord(records, parsed);
    }
    return records;
  }

  async function refreshCoreStrict(): Promise<SharedPantryView> {
    const records = await readRecordsStrict();
    const view = buildSharedPantryView(records);
    viewStore.set(view);
    return view;
  }

  async function refreshCoreTolerant(): Promise<SharedPantryView> {
    const records = await readRecordsTolerant();
    const view = buildSharedPantryView(records);
    viewStore.set(view);
    return view;
  }

  function refresh(): Promise<SharedPantryView> {
    return serialize(refreshCoreTolerant);
  }

  function latestMetadataFor(records: SharedRecords, itemKey: ItemKey): ItemMetadataRecord | null {
    return selectLatestMetadata(records.metadata.filter((record) => record.itemKey === itemKey));
  }

  type PendingOp = {
    collection: PantryCollection;
    recordKey?: string;
    record: WireRecord;
  };

  /**
   * Enqueue every operation first so a failed enqueue never leaves a phantom
   * optimistic cache update, then write the cached wire records using the
   * exact stable record keys assigned by the outbox and republish the fold.
   */
  async function commitOps(ops: PendingOp[]): Promise<{
    entries: OutboxEntry[];
    view: SharedPantryView;
  }> {
    const entries: OutboxEntry[] = [];
    try {
      for (const op of ops) {
        entries.push(
          await outbox.enqueue(scope, {
            operation: 'put',
            collection: op.collection,
            ...(op.recordKey !== undefined ? { recordKey: op.recordKey } : {}),
            record: op.record as unknown as OutboxRecord
          })
        );
      }
    } catch (error) {
      for (const entry of entries) {
        try {
          await outbox.ack(scope, entry.id);
        } catch {
          // Best-effort rollback; the original enqueue failure is reported.
        }
      }
      throw error;
    }

    try {
      for (const entry of entries) {
        if (entry.operation !== 'put') continue;
        const envelope: CachedSpaceRecord = {
          version: CACHED_SPACE_RECORD_VERSION,
          authorDid: scope.accountDid,
          collection: entry.collection,
          recordKey: entry.recordKey,
          record: entry.record as unknown as WireRecord
        };
        await store.put(
          cachedRecordKey(scope, scope.accountDid, entry.collection, entry.recordKey),
          JSON.stringify(envelope)
        );
      }
    } catch (error) {
      // The operations are durable in the outbox; refresh whatever cache state exists.
      try {
        await refreshCoreStrict();
      } catch {
        // Ignore refresh failure while reporting the cache write failure.
      }
      throw error;
    }

    const view = await refreshCoreStrict();
    return { entries, view };
  }

  /**
   * True when this account already committed (or durably enqueued) a movement
   * for the batch. Checking both the cache and outbox makes a retry after a
   * crash between commit and queue clear a no-op while the batch is still local.
   */
  async function batchAlreadyCommitted(records: SharedRecords, batchId: string): Promise<boolean> {
    if (
      records.movements.some(
        (record) => record.authorDid === scope.accountDid && record.batchId === batchId
      )
    ) {
      return true;
    }
    const entries = await outbox.list(scope);
    return entries.some((entry) => {
      if (entry.operation !== 'put' || entry.collection !== PANTRY_RECORD_COLLECTIONS.movement) {
        return false;
      }
      const record = entry.record as { batchId?: unknown };
      return record.batchId === batchId;
    });
  }

  function pickOps(
    records: SharedRecords,
    requests: Array<{ itemKey: ItemKey; selected: boolean }>
  ): PendingOp[] {
    const currentPicks = mergeShoppingPicks(records.picks);
    return requests.map((request) => {
      const current = currentPicks.get(request.itemKey);
      const pick: ShoppingPick = {
        itemKey: request.itemKey,
        selected: request.selected,
        timestamp: nextTimestamp(current?.timestamp ?? 0, clock())
      };
      return {
        collection: PANTRY_RECORD_COLLECTIONS.shoppingPick,
        recordKey: request.itemKey,
        record: shoppingPickToWire(pick)
      };
    });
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
    },

    createItem(
      input: PantryCreateInput,
      initialQuantity = 0,
      source: MovementSource = 'manual'
    ): Promise<RepositoryResult<PantryCreateResult>> {
      return serialize(async () => {
        try {
          if (!isMovementSource(source)) {
            return fail<PantryCreateResult>('invalid-input', `Invalid movement source: ${String(source)}`);
          }
          const barcode = validBarcodeOf(input?.barcode);
          const now = clock();
          const itemKey = barcode ? barcodeItemKey(barcode) : createManualItemKey(now);
          if (!itemKey) {
            return fail<PantryCreateResult>('invalid-input', 'Invalid barcode for shared item key');
          }
          const records = await readRecordsStrict();
          const merged = mergeAllItemMetadata(records.metadata);
          if (merged.has(itemKey)) {
            return fail<PantryCreateResult>('conflict', `Pantry item already exists: ${itemKey}`);
          }
          const latest = latestMetadataFor(records, itemKey);
          const timestamp = nextTimestamp(latest?.updatedAt ?? 0, now);
          const rawName = typeof input?.name === 'string' ? input.name.trim().slice(0, 160) : '';
          const metadata: ItemMetadata = {
            itemKey,
            name: rawName || 'Unnamed item',
            brand: typeof input?.brand === 'string' ? input.brand : '',
            size: typeof input?.size === 'string' ? input.size : '',
            image: typeof input?.image === 'string' ? input.image : '',
            ...(barcode !== undefined ? { barcode } : {}),
            lowThreshold: clampInt(input?.lowThreshold, 0, 0, MAX_LOW_THRESHOLD),
            nameEdited: false,
            updatedAt: timestamp
          };
          const wireItem = itemMetadataToWire(metadata);
          const quantity = clampInt(initialQuantity, 0, 0, 9999);
          const ops: PendingOp[] = [
            { collection: PANTRY_RECORD_COLLECTIONS.item, recordKey: itemKey, record: wireItem }
          ];
          if (quantity > 0) {
            const movement: StockMovement = {
              itemKey,
              itemName: wireItem.name || metadata.name,
              delta: quantity,
              timestamp,
              source
            };
            ops.push({
              collection: PANTRY_RECORD_COLLECTIONS.movement,
              record: movementToWire(movement)
            });
          }
          const { entries, view } = await commitOps(ops);
          const item = view.data.items.find((entry) => entry.id === itemKey);
          if (!item) {
            return fail<PantryCreateResult>('storage', 'Shared pantry item was not visible after commit');
          }
          let movement: Movement | null = null;
          const movementEntry = entries[1];
          if (movementEntry) {
            const movementId = sharedMovementId({
              authorDid: scope.accountDid,
              recordKey: movementEntry.recordKey
            });
            movement = view.data.movements.find((entry) => entry.id === movementId) ?? null;
          }
          return ok<PantryCreateResult>({ item, movement });
        } catch (error) {
          return fail<PantryCreateResult>(
            'storage',
            `Could not create shared pantry item: ${errorMessage(error)}`,
            error
          );
        }
      });
    },

    updateItem(
      id: string,
      patch: PantryItemPatch
    ): Promise<RepositoryResult<PantryItem | null>> {
      return serialize(async () => {
        try {
          if (typeof id !== 'string' || !id) {
            return fail<PantryItem | null>('invalid-input', 'Invalid pantry item id');
          }
          const records = await readRecordsStrict();
          const merged = mergeAllItemMetadata(records.metadata).get(id as ItemKey);
          if (!merged) return ok<PantryItem | null>(null);
          const latest = latestMetadataFor(records, merged.itemKey);
          const timestamp = nextTimestamp(latest?.updatedAt ?? merged.updatedAt, clock());
          const currentName = merged.name;
          const nextName =
            patch.name !== undefined
              ? patch.name.trim().slice(0, 160) || currentName
              : currentName;
          const barcode =
            patch.barcode !== undefined ? validBarcodeOf(patch.barcode) : merged.barcode;
          const metadata: ItemMetadata = {
            itemKey: merged.itemKey,
            name: nextName,
            brand: patch.brand !== undefined ? patch.brand : merged.brand,
            size: patch.size !== undefined ? patch.size : merged.size,
            image: patch.image !== undefined ? patch.image : merged.image,
            ...(barcode !== undefined ? { barcode } : {}),
            lowThreshold:
              patch.lowThreshold !== undefined
                ? clampInt(patch.lowThreshold, merged.lowThreshold, 0, MAX_LOW_THRESHOLD)
                : merged.lowThreshold,
            nameEdited:
              merged.nameEdited || (patch.name !== undefined && nextName !== currentName),
            updatedAt: timestamp
          };
          const wireItem = itemMetadataToWire(metadata);
          const { view } = await commitOps([
            { collection: PANTRY_RECORD_COLLECTIONS.item, recordKey: merged.itemKey, record: wireItem }
          ]);
          const updated = view.data.items.find((entry) => entry.id === merged.itemKey) ?? null;
          return ok<PantryItem | null>(updated);
        } catch (error) {
          return fail<PantryItem | null>(
            'storage',
            `Could not update shared pantry item: ${errorMessage(error)}`,
            error
          );
        }
      });
    },

    adjustItem(
      id: string,
      requestedDelta: number,
      source: MovementSource = 'manual'
    ): Promise<RepositoryResult<Movement | null>> {
      return serialize(async () => {
        try {
          if (typeof requestedDelta !== 'number' || !Number.isFinite(requestedDelta) || requestedDelta === 0) {
            return fail<Movement | null>('invalid-input', 'Delta must be a non-zero finite number');
          }
          const delta = Math.round(requestedDelta);
          if (delta === 0) {
            return fail<Movement | null>('invalid-input', 'Delta must be a non-zero finite number');
          }
          if (!isMovementSource(source)) {
            return fail<Movement | null>('invalid-input', `Invalid movement source: ${String(source)}`);
          }
          const records = await readRecordsStrict();
          const merged = mergeAllItemMetadata(records.metadata).get(id as ItemKey);
          if (!merged) {
            return fail<Movement | null>('not-found', `Pantry item not found: ${id}`);
          }
          const movement: StockMovement = {
            itemKey: merged.itemKey,
            itemName: merged.name,
            delta,
            timestamp: Math.max(0, Math.round(clock())),
            source
          };
          const { entries, view } = await commitOps([
            { collection: PANTRY_RECORD_COLLECTIONS.movement, record: movementToWire(movement) }
          ]);
          const entry = entries[0];
          if (!entry) return ok<Movement | null>(null);
          const movementId = sharedMovementId({
            authorDid: scope.accountDid,
            recordKey: entry.recordKey
          });
          const viewMovement = view.data.movements.find((item) => item.id === movementId) ?? null;
          return ok<Movement | null>(viewMovement);
        } catch (error) {
          return fail<Movement | null>(
            'storage',
            `Could not adjust shared pantry item: ${errorMessage(error)}`,
            error
          );
        }
      });
    },

    deleteItem(id: string): Promise<RepositoryResult<boolean>> {
      return serialize(async () => {
        try {
          if (typeof id !== 'string' || !id) {
            return fail<boolean>('invalid-input', 'Invalid pantry item id');
          }
          const records = await readRecordsStrict();
          const merged = mergeAllItemMetadata(records.metadata).get(id as ItemKey);
          if (!merged) return ok(false);
          const latest = latestMetadataFor(records, merged.itemKey);
          const timestamp = nextTimestamp(latest?.updatedAt ?? merged.updatedAt, clock());
          const tombstone: ItemMetadata = {
            itemKey: merged.itemKey,
            name: merged.name,
            brand: merged.brand,
            size: merged.size,
            image: merged.image,
            ...(merged.barcode !== undefined ? { barcode: merged.barcode } : {}),
            lowThreshold: merged.lowThreshold,
            nameEdited: merged.nameEdited,
            updatedAt: timestamp,
            deleted: true
          };
          await commitOps([
            {
              collection: PANTRY_RECORD_COLLECTIONS.item,
              recordKey: merged.itemKey,
              record: itemMetadataToWire(tombstone)
            }
          ]);
          return ok(true);
        } catch (error) {
          return fail<boolean>(
            'storage',
            `Could not delete shared pantry item: ${errorMessage(error)}`,
            error
          );
        }
      });
    },

    undoMovement(movementId: string): Promise<RepositoryResult<boolean>> {
      return serialize(async () => {
        try {
          if (typeof movementId !== 'string' || !movementId) return ok(false);
          const slash = movementId.indexOf('/');
          if (slash <= 0 || slash === movementId.length - 1) return ok(false);
          const authorDid = movementId.slice(0, slash);
          const recordKey = movementId.slice(slash + 1);
          const records = await readRecordsStrict();
          const target = records.movements.find(
            (entry) => entry.authorDid === authorDid && entry.recordKey === recordKey
          );
          if (!target) return ok(false);
          if (target.undoOf || target.source === 'undo') return ok(false);
          const current = buildSharedPantryView(records);
          const targetView = current.data.movements.find((entry) => entry.id === movementId);
          if (!targetView || targetView.undone) return ok(false);
          const undoRecord: StockMovement = {
            itemKey: target.itemKey,
            itemName: target.itemName,
            delta: 0,
            timestamp: Math.max(Math.max(0, Math.round(clock())), target.timestamp + 1),
            source: 'undo',
            undoOf: { authorDid: target.authorDid, recordKey: target.recordKey }
          };
          await commitOps([
            {
              collection: PANTRY_RECORD_COLLECTIONS.movement,
              record: movementToWire(undoRecord)
            }
          ]);
          return ok(true);
        } catch (error) {
          return fail<boolean>(
            'storage',
            `Could not undo shared movement: ${errorMessage(error)}`,
            error
          );
        }
      });
    },

    applyScanQueue(
      queueItems: QueuedScan[],
      batchId: string
    ): Promise<RepositoryResult<ApplyScanQueueResult>> {
      return serialize(async () => {
        try {
          const canonicalBatchId = cleanText(batchId, MAX_BATCH_ID_LENGTH);
          if (!canonicalBatchId) {
            return fail<ApplyScanQueueResult>('invalid-input', 'Batch id is required');
          }
          const emptyResult = (): ApplyScanQueueResult => ({
            applied: false,
            unitsAdded: 0,
            createdItems: 0,
            updatedItems: 0
          });
          const pending = Array.isArray(queueItems)
            ? queueItems.filter((entry) => entry && entry.count > 0)
            : [];
          if (!pending.length) return ok(emptyResult());

          const records = await readRecordsStrict();
          if (await batchAlreadyCommitted(records, canonicalBatchId)) {
            return ok(emptyResult());
          }

          const merged = mergeAllItemMetadata(records.metadata);
          const folds = foldAllMovements(records.movements);
          const now = Math.max(0, Math.round(clock()));

          type BatchItem = {
            itemKey: ItemKey;
            entry: QueuedScan;
            existing?: MergedItemMetadata;
            barcode?: string;
            count: number;
            order: number;
          };
          const work = new Map<ItemKey, BatchItem>();
          let manualNonce = 0;

          for (let index = 0; index < pending.length; index++) {
            const entry = pending[index]!;
            const count = clampInt(entry.count, 1, 1, 9999);
            const barcode = validBarcodeOf(entry.barcode);
            let itemKey: ItemKey | null;
            let existing: MergedItemMetadata | undefined;
            if (barcode) {
              itemKey = barcodeItemKey(barcode);
              if (!itemKey) continue;
              existing = merged.get(itemKey);
            } else if (isManualItemKey(entry.key)) {
              itemKey = entry.key;
              existing = merged.get(itemKey);
            } else {
              do {
                const seed = now + manualNonce;
                manualNonce += 1;
                itemKey = options.random
                  ? createManualItemKey(seed, options.random(10))
                  : createManualItemKey(seed);
              } while (merged.has(itemKey) || work.has(itemKey));
            }

            const current = work.get(itemKey);
            if (current) {
              current.count = Math.min(9999, current.count + count);
              current.entry = entry;
            } else {
              work.set(itemKey, {
                itemKey,
                entry,
                ...(existing ? { existing } : {}),
                ...(barcode ? { barcode } : {}),
                count,
                order: index
              });
            }
          }

          const ops: PendingOp[] = [];
          const result = emptyResult();
          for (const item of work.values()) {
            const entry = item.entry;
            const timestamp = now + item.order;
            const latest = latestMetadataFor(records, item.itemKey);
            const updatedAt = nextTimestamp(
              latest?.updatedAt ?? item.existing?.updatedAt ?? 0,
              now
            );
            const name = cleanText(entry.name, 160);
            const brand = cleanText(entry.brand, 100);
            const size = cleanText(entry.size, 80);
            const image = cleanImageUrl(entry.image);
            const metadata: ItemMetadata = item.existing
              ? {
                  itemKey: item.existing.itemKey,
                  name: name || item.existing.name,
                  brand,
                  size,
                  image: image || item.existing.image,
                  ...((item.barcode ?? item.existing.barcode) !== undefined
                    ? { barcode: item.barcode ?? item.existing.barcode }
                    : {}),
                  lowThreshold: clampInt(
                    entry.lowThreshold,
                    item.existing.lowThreshold,
                    0,
                    MAX_LOW_THRESHOLD
                  ),
                  nameEdited: Boolean(entry.nameEdited),
                  updatedAt
                }
              : {
                  itemKey: item.itemKey,
                  name: name || 'Unnamed item',
                  brand,
                  size,
                  image,
                  ...(item.barcode !== undefined ? { barcode: item.barcode } : {}),
                  lowThreshold: clampInt(entry.lowThreshold, 0, 0, MAX_LOW_THRESHOLD),
                  nameEdited: Boolean(entry.nameEdited),
                  updatedAt
                };
            const wireItem = itemMetadataToWire(metadata);
            const movement: StockMovement = {
              itemKey: metadata.itemKey,
              itemName: wireItem.name || metadata.name,
              delta: item.count,
              timestamp,
              source: 'scan',
              batchId: canonicalBatchId
            };
            ops.push(
              {
                collection: PANTRY_RECORD_COLLECTIONS.item,
                recordKey: metadata.itemKey,
                record: wireItem
              },
              {
                collection: PANTRY_RECORD_COLLECTIONS.movement,
                record: movementToWire(movement)
              }
            );
            if (item.existing) {
              const currentQuantity = folds.get(item.itemKey)?.quantity ?? 0;
              result.unitsAdded +=
                Math.min(9999, currentQuantity + item.count) - currentQuantity;
              result.updatedItems += 1;
            } else {
              result.unitsAdded += item.count;
              result.createdItems += 1;
            }
          }

          await commitOps(ops);
          result.applied = true;
          return ok(result);
        } catch (error) {
          return fail<ApplyScanQueueResult>(
            'storage',
            `Could not commit shared pantry batch: ${errorMessage(error)}`,
            error
          );
        }
      });
    },

    setShoppingPick(id: string, selected: boolean): Promise<RepositoryResult<string[]>> {
      return serialize(async () => {
        try {
          if (typeof id !== 'string' || !isItemKey(id)) {
            return fail<string[]>('invalid-input', `Invalid pantry item key: ${String(id)}`);
          }
          if (typeof selected !== 'boolean') {
            return fail<string[]>('invalid-input', 'Shopping pick selected must be a boolean');
          }
          const records = await readRecordsStrict();
          if (!mergeAllItemMetadata(records.metadata).has(id)) {
            return fail<string[]>('not-found', `Pantry item not found: ${id}`);
          }
          const { view } = await commitOps(pickOps(records, [{ itemKey: id, selected }]));
          return ok<string[]>([...view.selectedShoppingIds]);
        } catch (error) {
          return fail<string[]>(
            'storage',
            `Could not update shared shopping pick: ${errorMessage(error)}`,
            error
          );
        }
      });
    },

    toggleShoppingPick(id: string): Promise<RepositoryResult<string[]>> {
      return serialize(async () => {
        try {
          if (typeof id !== 'string' || !isItemKey(id)) {
            return fail<string[]>('invalid-input', `Invalid pantry item key: ${String(id)}`);
          }
          const records = await readRecordsStrict();
          if (!mergeAllItemMetadata(records.metadata).has(id)) {
            return fail<string[]>('not-found', `Pantry item not found: ${id}`);
          }
          const current = mergeShoppingPicks(records.picks).get(id);
          const selected = !(current?.selected === true);
          const { view } = await commitOps(pickOps(records, [{ itemKey: id, selected }]));
          return ok<string[]>([...view.selectedShoppingIds]);
        } catch (error) {
          return fail<string[]>(
            'storage',
            `Could not update shared shopping pick: ${errorMessage(error)}`,
            error
          );
        }
      });
    },

    clearShoppingPicks(): Promise<RepositoryResult<string[]>> {
      return serialize(async () => {
        try {
          const records = await readRecordsStrict();
          const selectedKeys = [...mergeShoppingPicks(records.picks).values()]
            .filter((pick) => pick.selected)
            .map((pick) => pick.itemKey);
          if (!selectedKeys.length) {
            const view = await refreshCoreStrict();
            return ok<string[]>([...view.selectedShoppingIds]);
          }
          const ops = pickOps(
            records,
            selectedKeys.map((itemKey) => ({ itemKey, selected: false }))
          );
          const { view } = await commitOps(ops);
          return ok<string[]>([...view.selectedShoppingIds]);
        } catch (error) {
          return fail<string[]>(
            'storage',
            `Could not clear shared shopping picks: ${errorMessage(error)}`,
            error
          );
        }
      });
    }
  };
}
