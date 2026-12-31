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
  type WireItemRecord,
  type WireMovementRecord,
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
import {
  batchPlanKey,
  cacheKey,
  cachePrefix,
  seedOperationKey,
  type SyncScope
} from '../sync/namespaces.ts';
import type { KeyValueStore } from '../sync/keyValueStore.ts';
import { Outbox, type OutboxEntry, type OutboxPutEntry, type OutboxRecord } from '../sync/outbox.ts';
import { parseSeedPlan, type SeedApplyResult, type SeedPlan } from '../sync/seed.ts';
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

const sharedWriteQueues = new WeakMap<KeyValueStore, Map<string, Promise<void>>>();

/**
 * Serialize cache/outbox mutations for one store and scope. Shared repository
 * writes and pull reconciliation use the same per-scope queue so pull can
 * never interleave with a local write and overwrite or prune fresh cache data.
 */
export function serializeSharedPantryWrite<T>(
  store: KeyValueStore,
  scope: SyncScope,
  task: () => Promise<T>
): Promise<T> {
  const key = cachePrefix(scope);
  let existing = sharedWriteQueues.get(store);
  if (!existing) {
    existing = new Map();
    sharedWriteQueues.set(store, existing);
  }
  const queues = existing;
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return run;
}

export type SharedPantryRepositoryOptions = {
  store: KeyValueStore;
  scope: SyncScope;
  /** Injectable clock (milliseconds) shared by records and the outbox. */
  now?: () => number;
  /** Injectable random bytes for deterministic TIDs in tests. */
  random?: (length: number) => Uint8Array;
  /**
   * Called after a local write durably enqueues outbox operations (item
   * metadata, movements, picks, scan batches, seeds). Failed enqueues never
   * notify; observer errors are swallowed so they cannot fail a write.
   */
  onLocalWrite?: () => void;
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
  /**
   * Strict view read for backup/seed/exit: storage failures reject instead of
   * falling back to an empty or partial view.
   */
  loadViewStrict(): Promise<SharedPantryView>;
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
    /**
     * True when every operation in this batch plan is durably present in the
     * cache or outbox. Missing cache records are replayed from outbox entries
     * before returning true so a stale queue can be cleared safely on load.
     */
    isBatchCommitted(batchId: string): Promise<boolean>;
    setShoppingPick(id: string, selected: boolean): Promise<RepositoryResult<string[]>>;
    toggleShoppingPick(id: string): Promise<RepositoryResult<string[]>>;
    clearShoppingPicks(): Promise<RepositoryResult<string[]>>;
    /**
     * Build and commit a local-to-shared seed/merge plan in one serialized
     * operation. The builder receives currently visible shared item keys.
     * A durable per-operation plan/marker makes repeats a no-op.
     */
    applySeedPlan(
      buildPlan: (existingItemKeys: ReadonlySet<ItemKey>) => SeedPlan
    ): Promise<RepositoryResult<SeedApplyResult>>;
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

const BATCH_PLAN_VERSION = 1;

type BatchPlanOp = {
  collection: PantryCollection;
  recordKey?: string;
  record: WireRecord;
};

type BatchPlanResult = {
  unitsAdded: number;
  createdItems: number;
  updatedItems: number;
};

type BatchPlan = {
  version: typeof BATCH_PLAN_VERSION;
  batchId: string;
  ops: BatchPlanOp[];
  result: BatchPlanResult;
};

/** Stable key-order JSON so retried wire payloads compare equal regardless of key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function parseBatchPlan(raw: unknown): BatchPlan | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Partial<BatchPlan>;
  if (candidate.version !== BATCH_PLAN_VERSION) return null;
  if (typeof candidate.batchId !== 'string' || !candidate.batchId) return null;
  if (!Array.isArray(candidate.ops) || !candidate.ops.length) return null;
  if (!candidate.result || typeof candidate.result !== 'object') return null;
  const result = candidate.result as Partial<BatchPlanResult>;
  if (
    typeof result.unitsAdded !== 'number' ||
    typeof result.createdItems !== 'number' ||
    typeof result.updatedItems !== 'number'
  ) {
    return null;
  }
  const ops: BatchPlanOp[] = [];
  for (const value of candidate.ops) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const op = value as Partial<BatchPlanOp>;
    if (typeof op.collection !== 'string' || !COLLECTIONS.has(op.collection)) return null;
    if (op.recordKey !== undefined && typeof op.recordKey !== 'string') return null;
    if (!op.record || typeof op.record !== 'object' || Array.isArray(op.record)) return null;
    if ((op.record as { $type?: unknown }).$type !== op.collection) return null;
    ops.push({
      collection: op.collection as PantryCollection,
      ...(op.recordKey !== undefined ? { recordKey: op.recordKey } : {}),
      record: op.record as WireRecord
    });
  }
  return {
    version: BATCH_PLAN_VERSION,
    batchId: candidate.batchId,
    ops,
    result: {
      unitsAdded: result.unitsAdded,
      createdItems: result.createdItems,
      updatedItems: result.updatedItems
    }
  };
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

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    return serializeSharedPantryWrite(store, scope, task);
  }

  function notifyLocalWrite(): void {
    const listener = options.onLocalWrite;
    if (!listener) return;
    try {
      listener();
    } catch {
      // A write observer must never break a durably enqueued local write.
    }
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

  type PendingOp = BatchPlanOp;

  /**
   * Enqueue operations in order. On failure, roll back only entries created by
   * this call; any rollback failure is surfaced with the remaining outbox ids
   * so partial state is never mistaken for a clean failure.
   */
  async function enqueueOps(ops: PendingOp[]): Promise<OutboxEntry[]> {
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
      if (ops.length) notifyLocalWrite();
      return entries;
    } catch (error) {
      const rollbackFailures: string[] = [];
      for (const entry of entries) {
        try {
          await outbox.ack(scope, entry.id);
        } catch {
          rollbackFailures.push(entry.id);
        }
      }
      if (rollbackFailures.length) {
        throw new Error(
          `${errorMessage(error)}; rollback failed, partial outbox entries remain: ${rollbackFailures.join(', ')}`
        );
      }
      throw error;
    }
  }

  /** True when a cached record already holds this exact payload (or newer metadata). */
  async function cachedEntryCurrent(entry: OutboxPutEntry): Promise<boolean> {
    const raw = await store.get(
      cachedRecordKey(scope, scope.accountDid, entry.collection, entry.recordKey)
    );
    if (raw === undefined) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    const cached = parseCachedSpaceRecord(parsed);
    if (
      cached === null ||
      cached.authorDid !== scope.accountDid ||
      cached.collection !== entry.collection ||
      cached.recordKey !== entry.recordKey
    ) {
      return false;
    }
    if (canonicalJson(cached.record) === canonicalJson(entry.record)) return true;
    if (entry.collection === PANTRY_RECORD_COLLECTIONS.item) {
      const cachedUpdatedAt = (cached.record as { updatedAt?: unknown }).updatedAt;
      const entryUpdatedAt = (entry.record as { updatedAt?: unknown }).updatedAt;
      if (
        typeof cachedUpdatedAt === 'number' &&
        typeof entryUpdatedAt === 'number' &&
        cachedUpdatedAt > entryUpdatedAt
      ) {
        return true;
      }
    }
    return false;
  }

  /** Write cached copies of put entries; `skipCurrent` leaves exact/newer cache records alone. */
  async function writeCachedEntries(
    entries: OutboxEntry[],
    skipCurrent = false
  ): Promise<boolean> {
    let wrote = false;
    for (const entry of entries) {
      if (entry.operation !== 'put') continue;
      if (skipCurrent && (await cachedEntryCurrent(entry))) continue;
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
      wrote = true;
    }
    return wrote;
  }

  /**
   * Enqueue every operation first so a failed enqueue never leaves a phantom
   * optimistic cache update, then write the cached wire records using the
   * exact stable record keys assigned by the outbox and republish the fold.
   */
  async function commitOps(ops: PendingOp[]): Promise<{
    entries: OutboxEntry[];
    view: SharedPantryView;
  }> {
    const entries = await enqueueOps(ops);
    try {
      await writeCachedEntries(entries);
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

  async function loadBatchPlan(batchId: string): Promise<BatchPlan | null> {
    const raw = await store.get(batchPlanKey(scope, batchId));
    if (raw === undefined) return null;
    try {
      return parseBatchPlan(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async function saveBatchPlan(plan: BatchPlan): Promise<void> {
    await store.put(batchPlanKey(scope, plan.batchId), JSON.stringify(plan));
  }

  const SEED_STATE_VERSION = 1;

  type SeedOperationState = {
    version: typeof SEED_STATE_VERSION;
    operationId: string;
    status: 'planned' | 'committed';
    plan: SeedPlan;
  };

  async function loadSeedState(operationId: string): Promise<SeedOperationState | null> {
    const raw = await store.get(seedOperationKey(scope, operationId));
    if (raw === undefined) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<SeedOperationState> & { plan?: unknown };
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      if (parsed.version !== SEED_STATE_VERSION) return null;
      if (parsed.operationId !== operationId) return null;
      if (parsed.status !== 'planned' && parsed.status !== 'committed') return null;
      const plan = parseSeedPlan(parsed.plan);
      if (!plan || plan.operationId !== operationId) return null;
      return {
        version: SEED_STATE_VERSION,
        operationId,
        status: parsed.status,
        plan
      };
    } catch {
      return null;
    }
  }

  async function saveSeedState(state: SeedOperationState): Promise<void> {
    await store.put(seedOperationKey(scope, state.operationId), JSON.stringify(state));
  }

  function seedOpMatchesEntry(op: PendingOp, entry: OutboxPutEntry): boolean {
    if (entry.collection !== op.collection) return false;
    if (op.recordKey !== undefined && entry.recordKey !== op.recordKey) return false;
    return canonicalJson(entry.record) === canonicalJson(op.record);
  }

  function seedOpPresentInCache(op: PendingOp, records: SharedRecords): boolean {
    if (op.collection === PANTRY_RECORD_COLLECTIONS.item) {
      const wire = op.record as WireItemRecord;
      const expected = canonicalJson(wire);
      return records.metadata.some(
        (record) =>
          record.authorDid === scope.accountDid &&
          record.recordKey === wire.itemKey &&
          canonicalJson(itemMetadataToWire(record)) === expected
      );
    }
    if (op.collection === PANTRY_RECORD_COLLECTIONS.movement) {
      const expected = canonicalJson(op.record as WireMovementRecord);
      return records.movements.some(
        (record) =>
          record.authorDid === scope.accountDid &&
          canonicalJson(movementToWire(record)) === expected
      );
    }
    return false;
  }

  function buildBatchPlan(
    records: SharedRecords,
    pending: QueuedScan[],
    canonicalBatchId: string
  ): BatchPlan {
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
    const result: BatchPlanResult = { unitsAdded: 0, createdItems: 0, updatedItems: 0 };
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
            name: entry.nameEdited
              ? name || item.existing.name
              : item.existing.nameEdited
                ? item.existing.name
                : name || item.existing.name,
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
            nameEdited: Boolean(entry.nameEdited) || Boolean(item.existing.nameEdited),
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

    return {
      version: BATCH_PLAN_VERSION,
      batchId: canonicalBatchId,
      ops,
      result
    };
  }

  type BatchOpState = {
    op: PendingOp;
    outboxEntry?: OutboxPutEntry;
    cachePresent: boolean;
    supersededByNewerMetadata: boolean;
    supersedingEntries: OutboxPutEntry[];
  };

  function planOpMatchesOutbox(op: PendingOp, entry: OutboxPutEntry): boolean {
    if (entry.collection !== op.collection) return false;
    if (op.recordKey !== undefined && entry.recordKey !== op.recordKey) return false;
    return canonicalJson(entry.record) === canonicalJson(op.record);
  }

  /** True once a plan op is durable, or a planned metadata op is superseded by newer metadata. */
  function planOpSatisfied(state: BatchOpState): boolean {
    return (
      state.outboxEntry !== undefined ||
      state.cachePresent ||
      state.supersededByNewerMetadata
    );
  }

  /** Replay current outbox records, never a stale planned metadata record superseded by a newer edit. */
  function replayEntriesForStates(states: BatchOpState[]): OutboxEntry[] {
    return states.flatMap((state) => {
      if (state.supersededByNewerMetadata) return state.supersedingEntries;
      return state.outboxEntry ? [state.outboxEntry] : [];
    });
  }

  /**
   * Verify each planned operation is durably present in the outbox or folded
   * cache. A partial enqueue therefore never counts as a committed batch. An
   * item metadata plan op is satisfied when authored metadata for the same item
   * key with a strictly newer `updatedAt` already exists in cache or outbox, so
   * a retry never re-enqueues or replays stale metadata over a newer edit.
   */
  async function inspectBatchPlan(
    plan: BatchPlan,
    records: SharedRecords
  ): Promise<BatchOpState[]> {
    const entries = await outbox.list(scope);
    const putEntries = entries.filter(
      (entry): entry is OutboxPutEntry => entry.operation === 'put'
    );
    return plan.ops.map((op) => {
      const outboxEntry = putEntries.find((entry) => planOpMatchesOutbox(op, entry));
      let cachePresent = false;
      let supersededByNewerMetadata = false;
      let supersedingEntries: OutboxPutEntry[] = [];
      if (op.collection === PANTRY_RECORD_COLLECTIONS.item) {
        const wire = op.record as WireItemRecord;
        const expected = canonicalJson(wire);
        const plannedUpdatedAt = wire.updatedAt;
        cachePresent = records.metadata.some(
          (record) =>
            record.authorDid === scope.accountDid &&
            record.recordKey === wire.itemKey &&
            canonicalJson(itemMetadataToWire(record)) === expected
        );
        if (typeof plannedUpdatedAt === 'number' && Number.isFinite(plannedUpdatedAt)) {
          supersededByNewerMetadata = records.metadata.some(
            (record) =>
              record.authorDid === scope.accountDid &&
              record.recordKey === wire.itemKey &&
              record.itemKey === wire.itemKey &&
              record.updatedAt > plannedUpdatedAt
          );
          supersedingEntries = putEntries.filter((entry) => {
            if (
              entry.collection !== PANTRY_RECORD_COLLECTIONS.item ||
              entry.recordKey !== wire.itemKey
            ) {
              return false;
            }
            const record = entry.record as WireItemRecord;
            return (
              record.itemKey === wire.itemKey &&
              typeof record.updatedAt === 'number' &&
              Number.isFinite(record.updatedAt) &&
              record.updatedAt > plannedUpdatedAt
            );
          });
          if (supersedingEntries.length) supersededByNewerMetadata = true;
        }
      } else if (op.collection === PANTRY_RECORD_COLLECTIONS.movement) {
        const expected = canonicalJson(op.record as WireMovementRecord);
        cachePresent = records.movements.some(
          (record) =>
            record.authorDid === scope.accountDid &&
            canonicalJson(movementToWire(record)) === expected
        );
      }
      return {
        op,
        ...(outboxEntry ? { outboxEntry } : {}),
        cachePresent,
        supersededByNewerMetadata,
        supersedingEntries
      };
    });
  }

  /**
   * Replay missing cached records from durable batch outbox entries without
   * overwriting existing valid cache records, then publish the fold if any
   * record was restored.
   */
  async function replayBatchEntries(entries: OutboxEntry[]): Promise<void> {
    try {
      const wrote = await writeCachedEntries(entries, true);
      if (wrote) await refreshCoreStrict();
    } catch (error) {
      // The operations are durable in the outbox; refresh whatever cache state exists.
      try {
        await refreshCoreStrict();
      } catch {
        // Ignore refresh failure while reporting the cache write failure.
      }
      throw error;
    }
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

    loadViewStrict(): Promise<SharedPantryView> {
      return serialize(refreshCoreStrict);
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
          let plan = await loadBatchPlan(canonicalBatchId);
          if (!plan) {
            plan = buildBatchPlan(records, pending, canonicalBatchId);
            // The plan is the stable key/payload record for retries; persist it
            // before any enqueue so a crash mid-enqueue can complete only the
            // missing operations with identical item keys and records.
            await saveBatchPlan(plan);
          }

          const states = await inspectBatchPlan(plan, records);
          const missing = states.filter((state) => !planOpSatisfied(state));
          const replayEntries = replayEntriesForStates(states);
          if (!missing.length) {
            await replayBatchEntries(replayEntries);
            return ok(emptyResult());
          }

          const newEntries = await enqueueOps(
            missing.map((state) => state.op)
          );
          await replayBatchEntries([...replayEntries, ...newEntries]);
          return ok<ApplyScanQueueResult>({ applied: true, ...plan.result });
        } catch (error) {
          return fail<ApplyScanQueueResult>(
            'storage',
            `Could not commit shared pantry batch: ${errorMessage(error)}`,
            error
          );
        }
      });
    },

    isBatchCommitted(batchId: string): Promise<boolean> {
      return serialize(async () => {
        try {
          const canonicalBatchId = cleanText(batchId, MAX_BATCH_ID_LENGTH);
          if (!canonicalBatchId) return false;
          const plan = await loadBatchPlan(canonicalBatchId);
          if (!plan) return false;
          const records = await readRecordsStrict();
          const states = await inspectBatchPlan(plan, records);
          if (states.some((state) => !planOpSatisfied(state))) {
            return false;
          }
          await replayBatchEntries(replayEntriesForStates(states));
          return true;
        } catch {
          return false;
        }
      });
    },

    applySeedPlan(
      buildPlan: (existingItemKeys: ReadonlySet<ItemKey>) => SeedPlan
    ): Promise<RepositoryResult<SeedApplyResult>> {
      return serialize(async () => {
        try {
          if (typeof buildPlan !== 'function') {
            return fail<SeedApplyResult>('invalid-input', 'Seed plan builder is required');
          }
          const records = await readRecordsStrict();
          const existingItemKeys = new Set<ItemKey>(
            mergeAllItemMetadata(records.metadata).keys()
          );
          let incomingPlan: SeedPlan | null;
          try {
            incomingPlan = parseSeedPlan(buildPlan(existingItemKeys));
          } catch (error) {
            return fail<SeedApplyResult>(
              'invalid-input',
              `Invalid seed plan: ${errorMessage(error)}`,
              error
            );
          }
          if (!incomingPlan) {
            return fail<SeedApplyResult>('invalid-input', 'Invalid seed plan');
          }
          const operationId = incomingPlan.operationId;
          const stored = await loadSeedState(operationId);
          if (stored?.status === 'committed') {
            return ok<SeedApplyResult>({
              applied: false,
              alreadyApplied: true,
              ...stored.plan.result
            });
          }
          const plan = stored?.plan ?? incomingPlan;
          if (!stored) {
            await saveSeedState({
              version: SEED_STATE_VERSION,
              operationId,
              status: 'planned',
              plan
            });
          }
          const putEntries = (await outbox.list(scope)).filter(
            (entry): entry is OutboxPutEntry => entry.operation === 'put'
          );
          const entries: OutboxEntry[] = [];
          const missing: PendingOp[] = [];
          for (const op of plan.ops) {
            const existingEntry = putEntries.find((entry) => seedOpMatchesEntry(op, entry));
            if (op.collection === PANTRY_RECORD_COLLECTIONS.item) {
              const wire = op.record as WireItemRecord;
              const plannedUpdatedAt = wire.updatedAt;
              if (typeof plannedUpdatedAt === 'number' && Number.isFinite(plannedUpdatedAt)) {
                const newerInCache = records.metadata.some(
                  (record) =>
                    record.authorDid === scope.accountDid &&
                    record.recordKey === wire.itemKey &&
                    record.itemKey === wire.itemKey &&
                    record.updatedAt > plannedUpdatedAt
                );
                const supersedingEntries = putEntries.filter((entry) => {
                  if (
                    entry.collection !== PANTRY_RECORD_COLLECTIONS.item ||
                    entry.recordKey !== wire.itemKey
                  ) {
                    return false;
                  }
                  const record = entry.record as WireItemRecord;
                  return (
                    record.itemKey === wire.itemKey &&
                    typeof record.updatedAt === 'number' &&
                    Number.isFinite(record.updatedAt) &&
                    record.updatedAt > plannedUpdatedAt
                  );
                });
                // A planned metadata op superseded by a strictly newer authored
                // metadata record is satisfied: never re-enqueue or replay stale
                // metadata over a newer edit, but still replay the superseding
                // outbox entries so a missing cache record is repaired.
                if (newerInCache || supersedingEntries.length) {
                  entries.push(...supersedingEntries);
                  continue;
                }
              }
            }
            if (existingEntry) {
              entries.push(existingEntry);
              continue;
            }
            if (seedOpPresentInCache(op, records)) continue;
            missing.push(op);
          }
          if (missing.length) {
            const newEntries = await enqueueOps(missing);
            entries.push(...newEntries);
          }
          if (entries.length) await writeCachedEntries(entries, true);
          await refreshCoreStrict();
          await saveSeedState({
            version: SEED_STATE_VERSION,
            operationId,
            status: 'committed',
            plan
          });
          return ok<SeedApplyResult>({
            applied: true,
            alreadyApplied: false,
            ...plan.result
          });
        } catch (error) {
          return fail<SeedApplyResult>(
            'storage',
            `Could not commit shared seed: ${errorMessage(error)}`,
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
