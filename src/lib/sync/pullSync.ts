import {
  itemMetadataToWire,
  movementToWire,
  shoppingPickToWire,
  tryWireToItemMetadata,
  tryWireToMovement,
  tryWireToShoppingPick,
  type WireRecord
} from '../atproto/records.ts';
import type { SpaceWriter } from '../atproto/space.ts';
import {
  normalizeTransportError,
  TransportError,
  type SpaceAgentLike,
  type SpaceTransport,
  type SkippedTransportRecord,
  type TransportErrorKind,
  type TransportRecord
} from '../atproto/transport.ts';
import {
  CACHED_SPACE_RECORD_VERSION,
  cachedRecordKey,
  parseCachedSpaceRecord,
  serializeSharedPantryWrite,
  type CachedSpaceRecord
} from '../repository/sharedPantryRepository.ts';
import {
  PANTRY_RECORD_COLLECTIONS,
  type PantryCollection
} from '../shared/records.ts';
import type { KeyValueStore } from './keyValueStore.ts';
import { cachePrefix, type SyncScope } from './namespaces.ts';
import { Outbox } from './outbox.ts';

export const PULL_COLLECTIONS: readonly PantryCollection[] = [
  PANTRY_RECORD_COLLECTIONS.item,
  PANTRY_RECORD_COLLECTIONS.movement,
  PANTRY_RECORD_COLLECTIONS.shoppingPick
];

export type PullSyncTransport = Pick<SpaceTransport, 'listWriters' | 'listRecordPage'>;

export type PullSyncStatus = 'ok' | 'partial' | 'failed';

export type PullFailureKind = TransportErrorKind | 'storage' | 'refold';

export type PullSyncFailure = {
  /** Which stage of the pull failed. */
  scope: 'writers' | 'records' | 'cache' | 'refold';
  authorDid?: string;
  collection?: PantryCollection;
  kind: PullFailureKind;
  code?: string;
  retryable: boolean;
  message: string;
};

export type PullSyncSummary = {
  status: PullSyncStatus;
  /** Active writer DIDs resolved from the Space writer set, sorted ascending. */
  writers: string[];
  /** Writer DIDs reported removed by the Space writer set, sorted ascending. */
  removedWriters: string[];
  /** Valid records in completed per-writer listings. */
  fetched: number;
  /** Cache records written (new or changed). */
  upserted: number;
  /** Remote records whose cached copy already matched. */
  unchanged: number;
  /** Stale cached records deleted because they were absent from a complete listing. */
  deleted: number;
  /**
   * Own pending-outbox or concurrently changed coordinates left untouched
   * instead of overwritten/deleted.
   */
  protected: number;
  skipped: SkippedTransportRecord[];
  failures: PullSyncFailure[];
  /** True when the refold notification hook ran after cache mutations. */
  refreshed: boolean;
};

export type PullSharedPantryOptions = {
  store: KeyValueStore;
  scope: SyncScope;
  transport: PullSyncTransport;
  agent: SpaceAgentLike;
  /** Collections to reconcile wholesale; defaults to all three Pantry collections. */
  collections?: readonly PantryCollection[];
  /** Optional page-size hint passed to writer and record listing calls. */
  limit?: number;
  signal?: AbortSignal;
  /** Called after cache mutations so the folded view can be republished. */
  onRefold?: () => unknown | Promise<unknown>;
};

type CachedEntry = {
  key: string;
  raw: string;
  envelope: CachedSpaceRecord;
};

type MappedRecord = {
  collection: PantryCollection;
  recordKey: string;
  wire: WireRecord;
};

type PairRecords = {
  records: MappedRecord[];
  skipped: SkippedTransportRecord[];
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'Unknown pull sync error';
}

/** Stable key-order JSON used to compare cached and remote wire payloads. */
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

function collectionKey(authorDid: string, collection: PantryCollection): string {
  return `${authorDid}/${collection}`;
}

/** Unique coordinate key for one authored record (DIDs and collections contain no slash). */
function coordinateKey(
  authorDid: string,
  collection: PantryCollection,
  recordKey: string
): string {
  return `${authorDid}/${collection}/${recordKey}`;
}

function resolveWriters(writers: readonly SpaceWriter[]): {
  active: string[];
  removed: string[];
} {
  // Same contract as transport.listWriters: a repo appearing again supersedes
  // its earlier entry, so the last entry is current.
  const current = new Map<string, SpaceWriter>();
  for (const writer of writers) {
    if (!writer || typeof writer !== 'object') continue;
    if (typeof writer.did !== 'string' || !writer.did) continue;
    if (writer.status !== 'active' && writer.status !== 'removed') continue;
    current.delete(writer.did);
    current.set(writer.did, writer);
  }
  const active: string[] = [];
  const removed: string[] = [];
  for (const writer of current.values()) {
    if (writer.status === 'active') active.push(writer.did);
    else removed.push(writer.did);
  }
  active.sort(compareText);
  removed.sort(compareText);
  return { active, removed };
}

function canonicalWireFor(
  collection: PantryCollection,
  authorDid: string,
  recordKey: string,
  value: unknown
): WireRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if ((value as { $type?: unknown }).$type !== collection) return null;
  const coordinates = { authorDid, recordKey };
  switch (collection) {
    case PANTRY_RECORD_COLLECTIONS.item: {
      const domain = tryWireToItemMetadata(value, coordinates);
      return domain ? itemMetadataToWire(domain) : null;
    }
    case PANTRY_RECORD_COLLECTIONS.movement: {
      const domain = tryWireToMovement(value, coordinates);
      return domain ? movementToWire(domain) : null;
    }
    case PANTRY_RECORD_COLLECTIONS.shoppingPick: {
      const domain = tryWireToShoppingPick(value, coordinates);
      return domain ? shoppingPickToWire(domain) : null;
    }
    default:
      return null;
  }
}

function mapListedRecord(
  authorDid: string,
  collection: PantryCollection,
  record: TransportRecord
): { mapped?: MappedRecord; skipped?: SkippedTransportRecord } {
  if (!record || typeof record !== 'object') {
    return {
      skipped: {
        authorDid,
        collection,
        reason: 'Record entry must be an object'
      }
    };
  }
  const recordKey = record.recordKey;
  const skip = (reason: string, key?: string): { skipped: SkippedTransportRecord } => ({
    skipped: {
      authorDid,
      collection,
      ...(typeof key === 'string' && key ? { recordKey: key } : {}),
      reason
    }
  });
  if (record.authorDid !== authorDid) {
    return skip('Record author does not match the listed writer', recordKey);
  }
  if (record.collection !== collection) {
    return skip('Record collection does not match the listed collection', recordKey);
  }
  if (typeof recordKey !== 'string' || !recordKey) {
    return skip('Invalid record key');
  }
  if (
    !record.value ||
    typeof record.value !== 'object' ||
    Array.isArray(record.value) ||
    (record.value as { $type?: unknown }).$type !== collection
  ) {
    return skip('Malformed or mismatched wire record', recordKey);
  }
  let wire: WireRecord | null;
  try {
    wire = canonicalWireFor(collection, authorDid, recordKey, record.value);
  } catch {
    wire = null;
  }
  if (!wire) return skip('Malformed or mismatched wire record', recordKey);
  return { mapped: { collection, recordKey, wire } };
}

function normalizePageSkipped(
  page: unknown,
  authorDid: string,
  collection: PantryCollection
): SkippedTransportRecord[] {
  if (!page || typeof page !== 'object') return [];
  const raw = (page as { skipped?: unknown }).skipped;
  if (!Array.isArray(raw)) return [];
  const skipped: SkippedTransportRecord[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as {
      authorDid?: unknown;
      collection?: unknown;
      recordKey?: unknown;
      reason?: unknown;
    };
    skipped.push({
      authorDid: typeof item.authorDid === 'string' ? item.authorDid : authorDid,
      ...(typeof item.collection === 'string'
        ? { collection: item.collection }
        : { collection }),
      ...(typeof item.recordKey === 'string' ? { recordKey: item.recordKey } : {}),
      reason: typeof item.reason === 'string' ? item.reason : 'Malformed record skipped'
    });
  }
  return skipped;
}

function isFatalPullError(error: TransportError): boolean {
  return error.kind === 'auth' || error.kind === 'rate-limit' || error.code === 'aborted';
}

function transportFailure(
  scope: 'writers' | 'records',
  error: TransportError,
  extra: { authorDid?: string; collection?: PantryCollection } = {}
): PullSyncFailure {
  return {
    scope,
    ...(extra.authorDid !== undefined ? { authorDid: extra.authorDid } : {}),
    ...(extra.collection !== undefined ? { collection: extra.collection } : {}),
    kind: error.kind,
    ...(error.code !== undefined ? { code: error.code } : {}),
    retryable: error.retryable,
    message: error.message
  };
}

async function listPairRecords(
  options: PullSharedPantryOptions,
  authorDid: string,
  collection: PantryCollection
): Promise<PairRecords> {
  const records: MappedRecord[] = [];
  const skipped: SkippedTransportRecord[] = [];
  const seenRecordKeys = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (;;) {
    const pageOptions: {
      authorDid: string;
      collection: PantryCollection;
      limit?: number;
      cursor?: string;
      signal?: AbortSignal;
    } = { authorDid, collection };
    if (options.limit !== undefined) pageOptions.limit = options.limit;
    if (cursor !== undefined) pageOptions.cursor = cursor;
    if (options.signal !== undefined) pageOptions.signal = options.signal;

    const page = await options.transport.listRecordPage(
      options.agent,
      options.scope.spaceUri,
      pageOptions
    );
    if (!page || typeof page !== 'object' || !Array.isArray(page.records)) {
      throw new TransportError({
        kind: 'permanent',
        code: 'InvalidResponse',
        retryable: false,
        message: 'listRecordPage must return a records array'
      });
    }

    skipped.push(...normalizePageSkipped(page, authorDid, collection));

    for (const record of page.records) {
      const result = mapListedRecord(authorDid, collection, record);
      if (result.skipped) {
        skipped.push(result.skipped);
        continue;
      }
      const mapped = result.mapped;
      if (!mapped || seenRecordKeys.has(mapped.recordKey)) continue;
      seenRecordKeys.add(mapped.recordKey);
      records.push(mapped);
    }

    const nextCursor =
      typeof page.cursor === 'string' && page.cursor.length > 0 ? page.cursor : undefined;
    if (
      nextCursor === undefined ||
      nextCursor === cursor ||
      seenCursors.has(nextCursor)
    ) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return { records, skipped };
}

async function readCachedEntries(
  store: KeyValueStore,
  scope: SyncScope
): Promise<Map<string, CachedEntry>> {
  const entries = new Map<string, CachedEntry>();
  const keys = await store.listKeys(cachePrefix(scope));
  for (const key of keys) {
    const raw = await store.get(key);
    if (raw === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const envelope = parseCachedSpaceRecord(parsed);
    if (!envelope) continue;
    entries.set(key, { key, raw, envelope });
  }
  return entries;
}

async function readPendingOutboxCoordinates(
  store: KeyValueStore,
  scope: SyncScope
): Promise<Set<string>> {
  const outbox = new Outbox({ store });
  const entries = await outbox.list(scope);
  const protectedCoordinates = new Set<string>();
  for (const entry of entries) {
    // Any retained outbox entry means the local cache still holds an
    // unacknowledged write. Pending, recoverable, permanently failed, and
    // exhausted entries (plus expired final-attempt crash leases) all protect
    // their coordinate until the entry is acknowledged or removed, so pull
    // cannot silently prune local data that never reached the transport.
    protectedCoordinates.add(
      coordinateKey(scope.accountDid, entry.collection, entry.recordKey)
    );
  }
  return protectedCoordinates;
}

function changedSinceBaseline(
  baseline: ReadonlyMap<string, string>,
  cacheKey: string,
  currentRaw: string | undefined
): boolean {
  return baseline.get(cacheKey) !== currentRaw;
}

/**
 * Pull household records from the Space writer set into the scoped cache and
 * notify the fold to republish.
 *
 * Pulls are wholesale listings per active writer repo and collection, with
 * cursor pagination. Every listing completes before any cache mutation:
 * - auth/rate-limit/abort failures (and writer-listing failures) return
 *   `failed` with the previous cache untouched;
 * - other per-author/collection failures leave that pair's cached records
 *   untouched while healthy pairs merge, reporting `partial`;
 * - records absent from a complete listing are removed from the cache, and
 *   cached records of writers reported removed are pruned;
 * - own coordinates with any retained outbox entry (pending, recoverable,
 *   permanently failed, or exhausted) are never overwritten or deleted, so
 *   pull cannot erase unflushed local writes until they are acknowledged or
 *   removed from the outbox;
 * - the cache and protected-outbox coordinate baseline are snapshotted before
 *   network listings, and any coordinate whose cached payload changed since
 *   that baseline, or that had an outbox entry at baseline or reconcile time,
 *   is never overwritten or deleted. A local write that is flushed and
 *   acknowledged while pull listings are in flight therefore cannot be erased
 *   by the stale listing;
 * - malformed listed records are skipped and reported, never cached, and a
 *   skipped listed record key leaves any previously verified cached copy at
 *   that coordinate intact instead of deleting it as absent;
 * - cache write failures roll back staged changes before returning `failed`.
 *
 * Quantity is never cached or written here; cached wire records are folded to
 * derive quantity and status on read. `onRefold` runs only after mutations.
 */
export async function pullSharedPantry(
  options: PullSharedPantryOptions
): Promise<PullSyncSummary> {
  const { store, scope, transport, agent } = options;
  // Validate scope up front and fail before touching network or cache.
  cachePrefix(scope);

  const collections =
    options.collections && options.collections.length > 0
      ? [...new Set(options.collections)]
      : PULL_COLLECTIONS;

  const skipped: SkippedTransportRecord[] = [];
  const failures: PullSyncFailure[] = [];
  let fetched = 0;
  let upserted = 0;
  let unchanged = 0;
  let deleted = 0;
  let refreshed = false;
  let writers: string[] = [];
  let removedWriters: string[] = [];

  const summary = (
    status: PullSyncStatus,
    protectedCount = 0
  ): PullSyncSummary => ({
    status,
    writers,
    removedWriters,
    fetched,
    upserted,
    unchanged,
    deleted,
    protected: protectedCount,
    skipped,
    failures,
    refreshed
  });

  // 0. Snapshot the cache and sendable-outbox coordinates before any network
  //    listing, under the shared write queue so a concurrent local write is
  //    either included in the baseline or visibly changes the cache later.
  let baselineCache: Map<string, string>;
  let baselineProtectedCoordinates: Set<string>;
  try {
    const baseline = await serializeSharedPantryWrite(store, scope, async () => {
      const cached = await readCachedEntries(store, scope);
      const pending = await readPendingOutboxCoordinates(store, scope);
      return {
        cache: new Map([...cached].map(([key, entry]) => [key, entry.raw])),
        pending
      };
    });
    baselineCache = baseline.cache;
    baselineProtectedCoordinates = baseline.pending;
  } catch (error) {
    failures.push({
      scope: 'cache',
      kind: 'storage',
      retryable: true,
      message: `Could not read shared pantry cache: ${errorMessage(error)}`
    });
    return summary('failed');
  }

  // 1. Resolve the writer set.
  let writerEntries: SpaceWriter[];
  try {
    const writerOptions: { limit?: number; signal?: AbortSignal } = {};
    if (options.limit !== undefined) writerOptions.limit = options.limit;
    if (options.signal !== undefined) writerOptions.signal = options.signal;
    writerEntries = await transport.listWriters(agent, scope.spaceUri, writerOptions);
  } catch (error) {
    failures.push(transportFailure('writers', normalizeTransportError(error)));
    return summary('failed');
  }
  const resolved = resolveWriters(Array.isArray(writerEntries) ? writerEntries : []);
  writers = resolved.active;
  removedWriters = resolved.removed;

  // 2. List every active writer/collection pair. Complete listings only; a
  //    pair that fails mid-pagination is discarded and its cache left intact.
  const listings = new Map<string, PairRecords>();
  const failedAuthors = new Set<string>();

  for (const authorDid of writers) {
    for (const collection of collections) {
      if (options.signal?.aborted) {
        const aborted = new TransportError({
          kind: 'transient',
          code: 'aborted',
          retryable: false,
          message: 'Space pull aborted',
          cause: options.signal.reason
        });
        failures.push(transportFailure('records', aborted, { authorDid, collection }));
        return summary('failed');
      }
      try {
        const pair = await listPairRecords(options, authorDid, collection);
        listings.set(collectionKey(authorDid, collection), pair);
        skipped.push(...pair.skipped);
        fetched += pair.records.length;
      } catch (error) {
        const transportError = normalizeTransportError(error);
        if (isFatalPullError(transportError)) {
          // Auth, rate-limit, or abort: discard the whole pull so the previous
          // cache stays intact rather than committing a partial snapshot.
          failures.push(
            transportFailure('records', transportError, { authorDid, collection })
          );
          return summary('failed');
        }
        // A repo snapshot is reconciled all-or-nothing: any failed collection
        // leaves every cached record authored by that writer intact.
        failedAuthors.add(authorDid);
        failures.push(
          transportFailure('records', transportError, { authorDid, collection })
        );
      }
    }
  }

  // 3. Reconcile cache under the shared per-store/scope write queue so a
  //    concurrent local repository write either lands first (its pending outbox
  //    entries are then protected) or waits until this pull finishes.
  type ReconcileOutcome = { failed: boolean; protectedCount: number };
  const outcome = await serializeSharedPantryWrite(
    store,
    scope,
    async (): Promise<ReconcileOutcome> => {
      // Read the existing cache and pending outbox writes before reconciling.
      let cachedEntries: Map<string, CachedEntry>;
      let protectedCoordinates: Set<string>;
      try {
        cachedEntries = await readCachedEntries(store, scope);
        const currentPending = await readPendingOutboxCoordinates(store, scope);
        // Protect coordinates with a sendable outbox entry now OR at baseline:
        // an entry acknowledged while listings were in flight still means the
        // stale listing may predate its acknowledged write.
        protectedCoordinates = new Set([
          ...baselineProtectedCoordinates,
          ...currentPending
        ]);
      } catch (error) {
        failures.push({
          scope: 'cache',
          kind: 'storage',
          retryable: true,
          message: `Could not read shared pantry cache: ${errorMessage(error)}`
        });
        return { failed: true, protectedCount: 0 };
      }

      // 4. Stage cache upserts and deletes from complete listings only.
      const puts = new Map<string, { raw: string; previous: string | undefined }>();
      const deletes = new Map<string, { previous: string }>();
      const blockedCoordinates = new Set<string>();
      const selectedCollections = new Set(collections);

      for (const authorDid of writers) {
        if (failedAuthors.has(authorDid)) continue;
        for (const collection of collections) {
          const key = collectionKey(authorDid, collection);
          const pair = listings.get(key) ?? { records: [], skipped: [] };
          const remoteRecordKeys = new Set<string>();

          for (const record of pair.records) {
            remoteRecordKeys.add(record.recordKey);
          }
          // A record present in the listing but skipped as malformed or
          // unverifiable still occupies its coordinate remotely, so keep any
          // previously verified cache copy rather than treating it as absent.
          for (const entry of pair.skipped) {
            if (typeof entry.recordKey === 'string' && entry.recordKey) {
              remoteRecordKeys.add(entry.recordKey);
            }
          }

          for (const record of pair.records) {
            const coordinate = coordinateKey(authorDid, collection, record.recordKey);
            if (authorDid === scope.accountDid && protectedCoordinates.has(coordinate)) {
              blockedCoordinates.add(coordinate);
              continue;
            }
            const cacheKey = cachedRecordKey(scope, authorDid, collection, record.recordKey);
            const existing = cachedEntries.get(cacheKey);
            if (changedSinceBaseline(baselineCache, cacheKey, existing?.raw)) {
              blockedCoordinates.add(coordinate);
              continue;
            }
            if (
              existing &&
              canonicalJson(existing.envelope.record) === canonicalJson(record.wire)
            ) {
              unchanged += 1;
              continue;
            }
            const envelope: CachedSpaceRecord = {
              version: CACHED_SPACE_RECORD_VERSION,
              authorDid,
              collection,
              recordKey: record.recordKey,
              record: record.wire
            };
            puts.set(cacheKey, {
              raw: JSON.stringify(envelope),
              previous: existing?.raw
            });
          }

          for (const entry of cachedEntries.values()) {
            const envelope = entry.envelope;
            if (envelope.authorDid !== authorDid || envelope.collection !== collection) continue;
            if (remoteRecordKeys.has(envelope.recordKey)) continue;
            const coordinate = coordinateKey(authorDid, collection, envelope.recordKey);
            if (authorDid === scope.accountDid && protectedCoordinates.has(coordinate)) {
              blockedCoordinates.add(coordinate);
              continue;
            }
            if (changedSinceBaseline(baselineCache, entry.key, entry.raw)) {
              blockedCoordinates.add(coordinate);
              continue;
            }
            if (!puts.has(entry.key)) deletes.set(entry.key, { previous: entry.raw });
          }
        }
      }

      // Writers explicitly reported removed by the Space writer set are pruned
      // from the cache (except protected own pending or concurrently changed writes).
      for (const removedDid of removedWriters) {
        for (const entry of cachedEntries.values()) {
          const envelope = entry.envelope;
          if (envelope.authorDid !== removedDid) continue;
          if (!selectedCollections.has(envelope.collection)) continue;
          const coordinate = coordinateKey(removedDid, envelope.collection, envelope.recordKey);
          if (removedDid === scope.accountDid && protectedCoordinates.has(coordinate)) {
            blockedCoordinates.add(coordinate);
            continue;
          }
          if (changedSinceBaseline(baselineCache, entry.key, entry.raw)) {
            blockedCoordinates.add(coordinate);
            continue;
          }
          if (!puts.has(entry.key)) deletes.set(entry.key, { previous: entry.raw });
        }
      }

      // 5. Apply staged mutations (puts before deletes) with rollback on failure.
      const sortedPuts = [...puts.entries()].sort(([a], [b]) => compareText(a, b));
      const sortedDeletes = [...deletes.entries()].sort(([a], [b]) => compareText(a, b));
      const applied: Array<{ key: string; previous: string | undefined }> = [];

      if (sortedPuts.length > 0 || sortedDeletes.length > 0) {
        try {
          for (const [key, put] of sortedPuts) {
            await store.put(key, put.raw);
            applied.push({ key, previous: put.previous });
          }
          for (const [key, removal] of sortedDeletes) {
            await store.delete(key);
            applied.push({ key, previous: removal.previous });
          }
        } catch (error) {
          const rollbackFailures: string[] = [];
          for (const change of applied.reverse()) {
            try {
              if (change.previous === undefined) await store.delete(change.key);
              else await store.put(change.key, change.previous);
            } catch {
              rollbackFailures.push(change.key);
            }
          }
          const rollbackNote = rollbackFailures.length
            ? `; rollback failed for ${rollbackFailures.length} cache record(s)`
            : '';
          failures.push({
            scope: 'cache',
            kind: 'storage',
            retryable: true,
            message: `Could not update shared pantry cache: ${errorMessage(error)}${rollbackNote}`
          });
          return { failed: true, protectedCount: blockedCoordinates.size };
        }
        upserted = sortedPuts.length;
        deleted = sortedDeletes.length;
      }

      return { failed: false, protectedCount: blockedCoordinates.size };
    }
  );
  if (outcome.failed) return summary('failed', outcome.protectedCount);

  // 6. Publish the folded view through the injected refold hook.
  if ((upserted > 0 || deleted > 0) && options.onRefold) {
    try {
      await options.onRefold();
      refreshed = true;
    } catch (error) {
      failures.push({
        scope: 'refold',
        kind: 'refold',
        retryable: true,
        message: `Could not refresh folded pantry view: ${errorMessage(error)}`
      });
    }
  }

  // 7. Summarize outcome.
  let status: PullSyncStatus;
  if (writers.length === 0 || failedAuthors.size === 0) {
    status = 'ok';
  } else if (failedAuthors.size < writers.length) {
    status = 'partial';
  } else {
    status = 'failed';
  }
  if (failures.length > 0 && status === 'ok') status = 'partial';

  return summary(status, outcome.protectedCount);
}
