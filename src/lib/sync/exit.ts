import type { DataProfile } from '../profile.ts';
import { PANTRY_NSIDS, PANTRY_RECORD_COLLECTIONS, type PantryCollection } from '../shared/records.ts';
import {
  tryWireToDomain,
  type WireRecord
} from '../atproto/records.ts';
import type {
  SpaceAgentLike,
  SpaceTransport,
  TransportListFailure,
  TransportRecord,
  SkippedTransportRecord
} from '../atproto/transport.ts';
import type { KeyValueStore } from './keyValueStore.ts';
import { assertSyncScope, cachePrefix, type SyncScope } from './namespaces.ts';
import {
  parseCachedSpaceRecord,
  type SharedPantryReadRepository,
  type SharedPantryRepository
} from '../repository/sharedPantryRepository.ts';
import type { SharedPantryView } from '../shared/view.ts';
import type { PantryData } from '../types.ts';
import { fail, type RepositoryResult } from '../repository/pantryRepository.ts';
import { seedSharedPantry, type SeedApplyResult } from './seed.ts';

export const OWN_RECORDS_EXPORT_VERSION = 1;
export const OWN_RECORDS_EXPORT_KIND = 'pantry-own-records';

/** Raw wire record plus the schema/URI coordinates needed to replay or inspect it. */
export type OwnRecordEntry = {
  authorDid: string;
  /** Lexicon collection NSID (the record schema). */
  collection: PantryCollection;
  recordKey: string;
  /** Canonical at:// URI (or the Space transport-reported URI). */
  uri: string;
  cid?: string;
  /** Raw wire payload, unmodified from the cache/transport. */
  record: WireRecord;
};

/** Schema metadata recorded alongside the raw records; contains no credentials. */
export type OwnRecordsExportSchema = {
  space: typeof PANTRY_NSIDS.space;
  item: typeof PANTRY_NSIDS.item;
  movement: typeof PANTRY_NSIDS.movement;
  shoppingPick: typeof PANTRY_NSIDS.shoppingPick;
};

/** Member-controlled export of the signed-in account's own authored records. */
export type OwnRecordsBackup = {
  version: typeof OWN_RECORDS_EXPORT_VERSION;
  kind: typeof OWN_RECORDS_EXPORT_KIND;
  exportedAt: string;
  profile: DataProfile;
  accountDid: string;
  spaceUri: string;
  schema: OwnRecordsExportSchema;
  /** True when cache or transport access was partial/failed. */
  partial: boolean;
  warnings: string[];
  records: OwnRecordEntry[];
};

export type ReadOwnCachedRecordsResult = {
  records: OwnRecordEntry[];
  warnings: string[];
  /** False when a storage read failed or a cached entry was corrupt/malformed. */
  complete: boolean;
};

export type FetchOwnTransportRecordsResult = {
  records: OwnRecordEntry[];
  failures: TransportListFailure[];
  skipped: SkippedTransportRecord[];
  /** Set when the transport call threw (auth/transient/etc.); never rethrown here. */
  error?: string;
};

export type OwnRecordsCollection = {
  records: OwnRecordEntry[];
  warnings: string[];
  partial: boolean;
  transportStatus: 'skipped' | 'ok' | 'failed';
};

export type CollectOwnRecordsOptions = {
  store: KeyValueStore;
  scope: SyncScope;
  /** Optional transport + agent; when absent or failing, cached own records are used. */
  transport?: SpaceTransport | null;
  agent?: SpaceAgentLike | null;
  /** Defaults to `scope.spaceUri`. */
  spaceUri?: string;
};

export type ExportOwnRecordsOptions = CollectOwnRecordsOptions & {
  /** Injectable clock for deterministic exports. */
  now?: Date | number | string;
  /** Defaults to `scope.profile`. */
  profile?: DataProfile;
};

export type ReSeedNewSpaceOptions = {
  /** Stable caller operation id forwarded to the idempotent seed converter. */
  operationId: string;
  /** Injectable clock in milliseconds (number or function). */
  now?: number | (() => number);
  /** Injectable 10-byte random source for deterministic manual item keys in tests. */
  random?: (length: number) => Uint8Array;
};

export type FoldedViewSource =
  | PantryData
  | SharedPantryView
  | Pick<SharedPantryReadRepository, 'loadViewStrict'>;

const COLLECTION_ORDER = new Map<PantryCollection, number>(
  Object.values(PANTRY_RECORD_COLLECTIONS).map((collection, index) => [collection, index])
);

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareOwnRecords(a: OwnRecordEntry, b: OwnRecordEntry): number {
  return (
    compareText(a.authorDid, b.authorDid) ||
    (COLLECTION_ORDER.get(a.collection) ?? 0) - (COLLECTION_ORDER.get(b.collection) ?? 0) ||
    compareText(a.recordKey, b.recordKey)
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return typeof error === 'string' ? error : 'Unknown exit error';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPantryCollection(value: unknown): value is PantryCollection {
  return typeof value === 'string' && COLLECTION_ORDER.has(value as PantryCollection);
}

function assertProfile(profile: unknown): asserts profile is DataProfile {
  if (profile !== 'dev' && profile !== 'prod') {
    throw new Error(`Invalid export profile: ${String(profile)}`);
  }
}

function toDate(now: Date | number | string | undefined): Date {
  if (now === undefined) return new Date();
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new Error('Invalid export timestamp');
  return date;
}

/** Canonical public record URI for one authored record. */
export function ownRecordUri(
  authorDid: string,
  collection: PantryCollection,
  recordKey: string
): string {
  return `at://${authorDid}/${collection}/${recordKey}`;
}

function recordTimestamp(record: WireRecord): number {
  if (record.$type === PANTRY_RECORD_COLLECTIONS.item) {
    return typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : 0;
  }
  return typeof record.timestamp === 'number' && Number.isFinite(record.timestamp)
    ? record.timestamp
    : 0;
}

function identityKey(entry: Pick<OwnRecordEntry, 'authorDid' | 'collection' | 'recordKey'>): string {
  return `${entry.authorDid}\u0000${entry.collection}\u0000${entry.recordKey}`;
}

function cloneRecord<T>(record: T): T {
  return JSON.parse(JSON.stringify(record)) as T;
}

function toEntry(
  authorDid: string,
  collection: PantryCollection,
  recordKey: string,
  record: WireRecord,
  uri?: string,
  cid?: string
): OwnRecordEntry {
  return {
    authorDid,
    collection,
    recordKey,
    uri:
      typeof uri === 'string' && uri.length > 0
        ? uri
        : ownRecordUri(authorDid, collection, recordKey),
    ...(typeof cid === 'string' && cid.length > 0 ? { cid } : {}),
    record: cloneRecord(record)
  };
}

/**
 * Read the signed-in account's own records from the local scope cache only.
 * Never touches the network and never throws for individual storage/corrupt
 * entry failures; `complete` reports whether a storage read failed.
 */
export async function readOwnCachedRecords(
  store: KeyValueStore,
  scope: SyncScope
): Promise<ReadOwnCachedRecordsResult> {
  assertSyncScope(scope);
  const prefix = cachePrefix(scope);
  const records: OwnRecordEntry[] = [];
  const warnings: string[] = [];
  let complete = true;
  let keys: string[] = [];
  try {
    keys = await store.listKeys(prefix);
  } catch (error) {
    return {
      records,
      warnings: [`Could not list cached records: ${errorMessage(error)}`],
      complete: false
    };
  }
  for (const key of keys) {
    let raw: string | undefined;
    try {
      raw = await store.get(key);
    } catch (error) {
      complete = false;
      warnings.push(`Could not read cached record ${key}: ${errorMessage(error)}`);
      continue;
    }
    if (raw === undefined) continue;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      complete = false;
      warnings.push('Skipped corrupt cached record entry');
      continue;
    }
    const parsed = parseCachedSpaceRecord(parsedJson);
    if (!parsed) {
      complete = false;
      warnings.push('Skipped malformed cached record entry');
      continue;
    }
    // Own records only: another member's cached records never enter the export.
    if (parsed.authorDid !== scope.accountDid) continue;
    const coordinates = { authorDid: parsed.authorDid, recordKey: parsed.recordKey };
    if (!tryWireToDomain(parsed.record, coordinates)) {
      complete = false;
      warnings.push(
        `Skipped invalid cached record ${parsed.collection}/${parsed.recordKey}`
      );
      continue;
    }
    records.push(
      toEntry(
        parsed.authorDid,
        parsed.collection,
        parsed.recordKey,
        parsed.record
      )
    );
  }
  records.sort(compareOwnRecords);
  return { records, warnings, complete };
}

/**
 * Fetch the signed-in account's own records from an available Space transport.
 * Never throws: transport failures are returned in `error` so callers can fall
 * back to the cached copy. Foreign-author records are filtered out.
 */
export async function fetchOwnTransportRecords(
  transport: SpaceTransport,
  agent: SpaceAgentLike,
  spaceUri: string,
  accountDid: string,
  options: { signal?: AbortSignal } = {}
): Promise<FetchOwnTransportRecordsResult> {
  if (!transport || typeof transport.listAllRecords !== 'function') {
    return {
      records: [],
      failures: [],
      skipped: [],
      error: 'Space transport does not support listing records'
    };
  }
  try {
    const result = await transport.listAllRecords(agent, spaceUri, {
      authorDid: accountDid,
      ...(options.signal !== undefined ? { signal: options.signal } : {})
    });
    const records: OwnRecordEntry[] = [];
    const skipped: SkippedTransportRecord[] = Array.isArray(result.skipped)
      ? [...result.skipped]
      : [];
    for (const entry of result.records as readonly TransportRecord[]) {
      if (!entry || entry.authorDid !== accountDid) continue;
      if (!isPantryCollection(entry.collection)) {
        skipped.push({
          authorDid: entry.authorDid,
          recordKey: entry.recordKey,
          reason: 'Unsupported record collection'
        });
        continue;
      }
      const coordinates = { authorDid: entry.authorDid, recordKey: entry.recordKey };
      if (!tryWireToDomain(entry.value, coordinates)) {
        skipped.push({
          authorDid: entry.authorDid,
          collection: entry.collection,
          recordKey: entry.recordKey,
          reason: 'Invalid wire record'
        });
        continue;
      }
      records.push(
        toEntry(
          entry.authorDid,
          entry.collection,
          entry.recordKey,
          entry.value,
          entry.uri,
          entry.cid
        )
      );
    }
    records.sort(compareOwnRecords);
    return {
      records,
      failures: Array.isArray(result.failures) ? result.failures : [],
      skipped
    };
  } catch (error) {
    return {
      records: [],
      failures: [],
      skipped: [],
      error: errorMessage(error)
    };
  }
}

/**
 * Combine cached own records with an optional transport read. A transport
 * failure (or per-author/collection failures) falls back to the cached copy
 * and marks the result `partial`; offline export works with no transport.
 * For a conflicting identity, the record with the newer timestamp wins (cache
 * wins ties so unflushed local edits are preserved).
 */
export async function collectOwnRecords(
  options: CollectOwnRecordsOptions
): Promise<OwnRecordsCollection> {
  const { store, scope } = options;
  assertSyncScope(scope);
  const cacheResult = await readOwnCachedRecords(store, scope);
  const warnings = [...cacheResult.warnings];
  let partial = !cacheResult.complete;
  let transportStatus: OwnRecordsCollection['transportStatus'] = 'skipped';
  const merged = new Map<string, OwnRecordEntry>();
  for (const entry of cacheResult.records) merged.set(identityKey(entry), entry);

  const spaceUri = options.spaceUri ?? scope.spaceUri;
  if (options.transport && options.agent) {
    const fetched = await fetchOwnTransportRecords(
      options.transport,
      options.agent,
      spaceUri,
      scope.accountDid
    );
    if (fetched.error) {
      transportStatus = 'failed';
      partial = true;
      warnings.push(`Space transport unavailable; exported cached own records: ${fetched.error}`);
    } else {
      transportStatus = 'ok';
      if (fetched.failures.length) {
        partial = true;
        for (const failure of fetched.failures) {
          warnings.push(
            `Could not list ${failure.authorDid}/${failure.collection}: ${failure.error.message}`
          );
        }
      }
      if (fetched.skipped.length) {
        partial = true;
        warnings.push(`Transport skipped ${fetched.skipped.length} invalid record(s)`);
      }
      for (const entry of fetched.records) {
        const key = identityKey(entry);
        const existing = merged.get(key);
        if (!existing) {
          merged.set(key, entry);
          continue;
        }
        const nextTs = recordTimestamp(entry.record);
        const existingTs = recordTimestamp(existing.record);
        if (nextTs > existingTs) {
          merged.set(key, entry);
        } else if (nextTs === existingTs && !existing.cid && entry.cid) {
          merged.set(key, { ...existing, cid: entry.cid });
        }
      }
    }
  }

  const records = [...merged.values()].sort(compareOwnRecords);
  return { records, warnings, partial, transportStatus };
}

/**
 * Export the member's own authored records as a JSON-serializable backup with
 * raw records plus schema/URI metadata. Works offline from the cache; when a
 * transport is supplied it is queried opportunistically and failures fall back
 * to the cached copy (`partial: true`). Never deletes or modifies local data,
 * other members' records, or includes agent/session credentials.
 */
export async function exportOwnRecords(
  options: ExportOwnRecordsOptions
): Promise<OwnRecordsBackup> {
  const { store, scope } = options;
  assertSyncScope(scope);
  const profile = options.profile ?? scope.profile;
  assertProfile(profile);
  const date = toDate(options.now);
  const collection = await collectOwnRecords({ ...options, store, scope });
  const spaceUri = options.spaceUri ?? scope.spaceUri;
  return {
    version: OWN_RECORDS_EXPORT_VERSION,
    kind: OWN_RECORDS_EXPORT_KIND,
    exportedAt: date.toISOString(),
    profile,
    accountDid: scope.accountDid,
    spaceUri,
    schema: { ...PANTRY_NSIDS },
    partial: collection.partial,
    warnings: [...collection.warnings],
    records: collection.records.map((entry) => toEntry(
      entry.authorDid,
      entry.collection,
      entry.recordKey,
      entry.record,
      entry.uri,
      entry.cid
    ))
  };
}

/** Pretty-print own-records export JSON. */
export function serializeOwnRecordsBackup(backup: OwnRecordsBackup): string {
  return JSON.stringify(backup, null, 2);
}

/** Filename matching the local/shared backup naming for an own-records export. */
export function ownRecordsFilename(
  profile: DataProfile,
  now?: Date | number | string
): string {
  assertProfile(profile);
  const date = toDate(now).toISOString().slice(0, 10);
  return `pantry-${profile}-own-records-${date}.json`;
}

function parseEntry(raw: unknown, accountDid: string): OwnRecordEntry | null {
  if (!isObject(raw)) return null;
  const authorDid = raw.authorDid;
  if (authorDid !== accountDid) return null;
  const collection = raw.collection;
  if (!isPantryCollection(collection)) return null;
  const recordKey = raw.recordKey;
  if (typeof recordKey !== 'string' || !recordKey) return null;
  const record = raw.record;
  if (!isObject(record) || record.$type !== collection) return null;
  if (!tryWireToDomain(record, { authorDid, recordKey })) return null;
  const uri = raw.uri;
  if (typeof uri !== 'string' || !uri) return null;
  if (raw.cid !== undefined && typeof raw.cid !== 'string') return null;
  return {
    authorDid,
    collection,
    recordKey,
    uri,
    ...(typeof raw.cid === 'string' && raw.cid ? { cid: raw.cid } : {}),
    record: cloneRecord(record) as WireRecord
  };
}

/**
 * Parse and validate own-records export JSON text or an already-parsed object.
 * Returns null for malformed JSON/shape or any record not authored by the
 * backup account. Never mutates the input.
 */
export function parseOwnRecordsBackup(input: unknown): OwnRecordsBackup | null {
  let raw = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch {
      return null;
    }
  }
  if (!isObject(raw)) return null;
  if (raw.version !== OWN_RECORDS_EXPORT_VERSION) return null;
  if (raw.kind !== OWN_RECORDS_EXPORT_KIND) return null;
  if (typeof raw.exportedAt !== 'string' || Number.isNaN(Date.parse(raw.exportedAt))) return null;
  if (raw.profile !== 'dev' && raw.profile !== 'prod') return null;
  if (typeof raw.accountDid !== 'string' || !raw.accountDid) return null;
  if (typeof raw.spaceUri !== 'string' || !raw.spaceUri) return null;
  if (typeof raw.partial !== 'boolean') return null;
  if (!Array.isArray(raw.warnings) || raw.warnings.some((w) => typeof w !== 'string')) return null;
  const schema = raw.schema;
  if (!isObject(schema)) return null;
  for (const key of Object.keys(PANTRY_NSIDS) as Array<keyof typeof PANTRY_NSIDS>) {
    if (schema[key] !== PANTRY_NSIDS[key]) return null;
  }
  if (!Array.isArray(raw.records)) return null;
  const accountDid = raw.accountDid;
  const records: OwnRecordEntry[] = [];
  for (const value of raw.records) {
    const entry = parseEntry(value, accountDid);
    if (!entry) return null;
    records.push(entry);
  }
  records.sort(compareOwnRecords);
  return {
    version: OWN_RECORDS_EXPORT_VERSION,
    kind: OWN_RECORDS_EXPORT_KIND,
    exportedAt: raw.exportedAt,
    profile: raw.profile,
    accountDid,
    spaceUri: raw.spaceUri,
    schema: { ...PANTRY_NSIDS },
    partial: raw.partial,
    warnings: [...raw.warnings],
    records
  };
}

function isPantryData(value: unknown): value is PantryData {
  return (
    isObject(value) &&
    Array.isArray(value.items) &&
    Array.isArray(value.movements)
  );
}

function isStrictViewSource(
  source: unknown
): source is Pick<SharedPantryReadRepository, 'loadViewStrict'> {
  return (
    !!source &&
    typeof source === 'object' &&
    typeof (source as { loadViewStrict?: unknown }).loadViewStrict === 'function'
  );
}

/**
 * Resolve the current folded pantry view data from a repository
 * (`loadViewStrict`), a `SharedPantryView` (`{ data, selectedShoppingIds }`),
 * or `PantryData`. Storage failures propagate instead of resolving an empty or
 * partial view. Visible items are already folded; tombstones are absent.
 */
export async function resolveFoldedViewData(source: FoldedViewSource): Promise<PantryData> {
  if (!source || typeof source !== 'object') {
    throw new Error('A folded pantry view source is required');
  }
  if (isStrictViewSource(source)) {
    const view = await source.loadViewStrict();
    if (!view || !isPantryData(view.data)) {
      throw new Error('Folded pantry view has no valid data');
    }
    return view.data;
  }
  const maybeView = source as { data?: unknown };
  if (isObject(source) && isPantryData(maybeView.data)) return maybeView.data;
  if (isPantryData(source)) return source;
  throw new Error('Invalid folded pantry view source');
}

/**
 * Re-seed a brand-new Space repository from the current folded pantry view via
 * the seed converter. Produces usable own-authored item metadata and opening
 * movements for every visible item (zero-quantity items get metadata only).
 * Never deletes local data or writes to the old Space; only `repository` is
 * written through the idempotent seed plan.
 */
export async function reSeedNewSpace(
  repository: SharedPantryRepository,
  source: FoldedViewSource,
  options: ReSeedNewSpaceOptions
): Promise<RepositoryResult<SeedApplyResult>> {
  if (!repository || typeof repository.applySeedPlan !== 'function') {
    return fail<SeedApplyResult>('invalid-input', 'A new shared pantry repository is required');
  }
  let data: PantryData;
  try {
    data = await resolveFoldedViewData(source);
  } catch (error) {
    return fail<SeedApplyResult>(
      isStrictViewSource(source) ? 'storage' : 'invalid-input',
      `Could not read folded pantry view for new Space: ${errorMessage(error)}`,
      error
    );
  }
  try {
    return await seedSharedPantry(repository, data, {
      mode: 'seed',
      operationId: options?.operationId ?? '',
      ...(options?.now !== undefined ? { now: options.now } : {}),
      ...(options?.random ? { random: options.random } : {})
    });
  } catch (error) {
    return fail<SeedApplyResult>(
      'invalid-input',
      `Could not re-seed new Space: ${errorMessage(error)}`
    );
  }
}
