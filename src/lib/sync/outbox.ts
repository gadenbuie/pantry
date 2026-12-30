import { assertRecordKey, isValidRecordKey } from '../shared/keys.ts';
import {
  PANTRY_RECORD_COLLECTIONS,
  type BatchMarkerRecord,
  type ItemMetadataRecord,
  type PantryCollection,
  type ShoppingPickRecord,
  type StockMovementRecord
} from '../shared/records.ts';
import { isValidTid, nextTid } from '../shared/tid.ts';
import { getJson, type KeyValueStore } from './keyValueStore.ts';
import { outboxKey, outboxPrefix, tidStateKey, type SyncScope } from './namespaces.ts';

export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5;
export const DEFAULT_OUTBOX_BASE_DELAY_MS = 1_000;
export const DEFAULT_OUTBOX_MAX_DELAY_MS = 5 * 60_000;
export const DEFAULT_OUTBOX_IN_FLIGHT_LEASE_MS = 30_000;

export type OutboxOperation = 'put' | 'delete';
export type OutboxEntryStatus = 'pending' | 'in_flight' | 'failed';

/** Shared record payloads accepted by the outbox; JSON-serializable objects. */
export type OutboxRecord =
  | ItemMetadataRecord
  | StockMovementRecord
  | ShoppingPickRecord
  | BatchMarkerRecord
  | Readonly<Record<string, unknown>>;

export type OutboxPutInput = {
  operation: 'put';
  collection: PantryCollection;
  recordKey?: string;
  record: OutboxRecord;
};

export type OutboxDeleteInput = {
  operation: 'delete';
  collection: PantryCollection;
  recordKey: string;
};

export type OutboxEnqueueInput = OutboxPutInput | OutboxDeleteInput;

type OutboxEntryBase = {
  version: 1;
  id: string;
  collection: PantryCollection;
  recordKey: string;
  enqueuedAt: number;
  status: OutboxEntryStatus;
  attempts: number;
  nextAttemptAt?: number;
  lastAttemptAt?: number;
  lastError?: string;
  inFlightUntil?: number;
  exhausted?: boolean;
  /** True when the last failure was recoverable (auth/transient/rate-limit/cancel). */
  recoverable?: boolean;
};

export type OutboxPutEntry = OutboxEntryBase & {
  operation: 'put';
  record: OutboxRecord;
};

export type OutboxDeleteEntry = OutboxEntryBase & {
  operation: 'delete';
};

export type OutboxEntry = OutboxPutEntry | OutboxDeleteEntry;

export type OutboxOptions = {
  store: KeyValueStore;
  now?: () => number;
  /** Injectable random source for the 10-bit TID clock id; 2 bytes are requested. */
  random?: (length: number) => Uint8Array;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  inFlightLeaseMs?: number;
};

export type RetryDelayOptions = {
  baseDelayMs?: number;
  maxDelayMs?: number;
};

const PANTRY_COLLECTION_VALUES = new Set<string>(Object.values(PANTRY_RECORD_COLLECTIONS));
const TID_STATE_VERSION = 1;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic outbox order: oldest enqueue first, then stable entry id. */
export function compareOutboxEntries(
  a: Pick<OutboxEntry, 'enqueuedAt' | 'id'>,
  b: Pick<OutboxEntry, 'enqueuedAt' | 'id'>
): number {
  if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt < b.enqueuedAt ? -1 : 1;
  return compareText(a.id, b.id);
}

export type OutboxMarkFailedOptions = {
  /**
   * A recoverable failure (auth, transient, rate-limit, cancel) keeps its
   * backoff but never consumes the permanent retry budget or becomes
   * `exhausted`; the entry stays eligible after `nextAttemptAt` and can be
   * reset immediately with `requeueRecoverable`.
   */
  recoverable?: boolean;
};

/**
 * True when an entry may be attempted at `now`. Entries that already reached
 * `maxAttempts` are never ready, except recoverable failures (which keep
 * retrying with capped backoff), including an entry left `in_flight` by a
 * crash on its final allowed attempt.
 */
export function isOutboxEntryReady(
  entry: Pick<
    OutboxEntry,
    | 'enqueuedAt'
    | 'status'
    | 'attempts'
    | 'nextAttemptAt'
    | 'inFlightUntil'
    | 'exhausted'
    | 'recoverable'
  >,
  now: number,
  maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS
): boolean {
  if (entry.exhausted) return false;
  if (entry.attempts >= maxAttempts && entry.recoverable !== true) return false;
  if (entry.status === 'in_flight') {
    return (entry.inFlightUntil ?? 0) <= now;
  }
  const readyAt = entry.nextAttemptAt ?? entry.enqueuedAt;
  return readyAt <= now;
}

/**
 * True while an outbox entry is still expected to reach the transport:
 * pending, a live in-flight attempt, failed waiting for a retry, or a
 * recoverable failure. Permanently exhausted entries are dead and return
 * false, and so does a non-recoverable entry whose final allowed attempt was
 * interrupted by a crash and whose in-flight lease has expired (no longer
 * ready, so it is only awaiting `recoverInFlight` to mark it exhausted). Dead
 * entries neither loop in the flusher nor pin pull protection at their
 * coordinate.
 */
export function isOutboxEntrySendable(
  entry: Pick<
    OutboxEntry,
    'status' | 'attempts' | 'inFlightUntil' | 'exhausted' | 'recoverable'
  >,
  now = Date.now(),
  maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS
): boolean {
  if (entry.recoverable === true) return true;
  if (entry.exhausted === true) return false;
  if (entry.attempts < maxAttempts) return true;
  // Over the retry budget: only a live in-flight attempt may still succeed;
  // an expired lease from the final attempt is permanently dead.
  return entry.status === 'in_flight' && (entry.inFlightUntil ?? 0) > now;
}

/**
 * True when an outbox entry represents an unacknowledged permanent failure:
 * a non-recoverable failed entry (including exhausted entries after the retry
 * budget) or a non-recoverable final-attempt in-flight lease that expired after
 * a crash. Recoverable failures remain retryable and are not counted here.
 */
export function isOutboxEntryFailed(
  entry: Pick<
    OutboxEntry,
    'status' | 'attempts' | 'inFlightUntil' | 'exhausted' | 'recoverable'
  >,
  now = Date.now(),
  maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS
): boolean {
  if (entry.recoverable === true) return false;
  if (entry.exhausted === true) return true;
  if (entry.status === 'failed') return true;
  if (entry.attempts >= maxAttempts) {
    return !(entry.status === 'in_flight' && (entry.inFlightUntil ?? 0) > now);
  }
  return false;
}

/**
 * Exponential backoff delay for the attempt that just failed (1-based),
 * capped at `maxDelayMs` so retries never grow without bound.
 */
export function computeRetryDelay(attempts: number, options: RetryDelayOptions = {}): number {
  const base = options.baseDelayMs ?? DEFAULT_OUTBOX_BASE_DELAY_MS;
  const max = options.maxDelayMs ?? DEFAULT_OUTBOX_MAX_DELAY_MS;
  const safeBase = Number.isFinite(base) && base > 0 ? base : DEFAULT_OUTBOX_BASE_DELAY_MS;
  const safeMax = Number.isFinite(max) && max > 0 ? Math.max(safeBase, max) : DEFAULT_OUTBOX_MAX_DELAY_MS;
  const safeAttempts = Number.isFinite(attempts) ? Math.max(1, Math.floor(attempts)) : 1;
  const exponent = Math.min(safeAttempts - 1, 30);
  return Math.min(safeMax, safeBase * 2 ** exponent);
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

export function isPantryCollection(value: unknown): value is PantryCollection {
  return typeof value === 'string' && PANTRY_COLLECTION_VALUES.has(value);
}

function isMovementCollection(collection: PantryCollection): boolean {
  return collection === PANTRY_RECORD_COLLECTIONS.movement;
}

function isValidCollectionRecordKey(
  collection: PantryCollection,
  recordKey: unknown
): recordKey is string {
  if (!isValidRecordKey(recordKey)) return false;
  return !isMovementCollection(collection) || isValidTid(recordKey);
}

function assertCollectionRecordKey(
  collection: PantryCollection,
  recordKey: unknown
): asserts recordKey is string {
  assertRecordKey(recordKey, 'record key');
  if (isMovementCollection(collection) && !isValidTid(recordKey)) {
    throw new Error('Invalid movement record key: must be a TID');
  }
}

type TidState = {
  version: typeof TID_STATE_VERSION;
  lastTid: string;
};

function isTidState(value: unknown): value is TidState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Partial<TidState>;
  return state.version === TID_STATE_VERSION && isValidTid(state.lastTid);
}

function cloneJson<T>(value: T, label: string): T {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new Error(`Invalid ${label}: must be JSON-serializable`);
  }
  if (json === undefined) throw new Error(`Invalid ${label}: must be JSON-serializable`);
  return JSON.parse(json) as T;
}

function assertJsonObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${label}: must be a JSON object`);
  }
}

function normalizeError(error: unknown): string {
  let message: string;
  if (error instanceof Error) message = error.message || error.name;
  else if (typeof error === 'string') message = error;
  else {
    try {
      message = JSON.stringify(error);
    } catch {
      message = String(error);
    }
  }
  return (message || 'Unknown outbox error').slice(0, 500);
}

function isOutboxEntry(value: unknown): value is OutboxEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<OutboxEntry>;
  if (entry.version !== 1) return false;
  if (typeof entry.id !== 'string' || !entry.id) return false;
  if (entry.operation !== 'put' && entry.operation !== 'delete') return false;
  if (!isPantryCollection(entry.collection)) return false;
  if (!isValidCollectionRecordKey(entry.collection, entry.recordKey)) return false;
  if (typeof entry.enqueuedAt !== 'number' || !Number.isFinite(entry.enqueuedAt)) return false;
  if (entry.status !== 'pending' && entry.status !== 'in_flight' && entry.status !== 'failed') return false;
  if (typeof entry.attempts !== 'number' || !Number.isInteger(entry.attempts) || entry.attempts < 0) return false;
  if (entry.recoverable !== undefined && typeof entry.recoverable !== 'boolean') return false;
  if (entry.operation === 'put') {
    if (!entry.record || typeof entry.record !== 'object' || Array.isArray(entry.record)) return false;
  }
  return true;
}

function positiveNumber(value: number | undefined, fallback: number, label: string, integer = false): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    throw new Error(`Invalid outbox ${label}: ${String(value)}`);
  }
  return value;
}

/**
 * Durable outbox state machine for shared pantry writes.
 *
 * Every entry lives under `outboxKey(scope, entryId)` in the KeyValueStore, so
 * each transition is one atomic key write/delete. Retrying an entry reuses the
 * same entry id, recordKey, and JSON payload stored at enqueue time, which
 * keeps a retried put idempotent. A pending entry left `in_flight` by a crash
 * becomes ready again once its lease expires (and can be reset explicitly with
 * `recoverInFlight`).
 */
export class Outbox {
  private readonly store: KeyValueStore;
  private readonly now: () => number;
  private readonly clockId: number;
  private readonly tidChains = new Map<string, Promise<unknown>>();
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly inFlightLeaseMs: number;

  constructor(options: OutboxOptions) {
    if (!options || !options.store) throw new Error('Outbox requires a KeyValueStore');
    this.store = options.store;
    this.now = options.now ?? (() => Date.now());
    const random = options.random ?? randomBytes;
    const clockBytes = random(2);
    this.clockId = (((clockBytes[0] ?? 0) << 2) | ((clockBytes[1] ?? 0) & 0x03)) & 0x3ff;
    this.maxAttempts = positiveNumber(options.maxAttempts, DEFAULT_OUTBOX_MAX_ATTEMPTS, 'maxAttempts', true);
    this.baseDelayMs = positiveNumber(options.baseDelayMs, DEFAULT_OUTBOX_BASE_DELAY_MS, 'baseDelayMs');
    this.maxDelayMs = positiveNumber(options.maxDelayMs, DEFAULT_OUTBOX_MAX_DELAY_MS, 'maxDelayMs');
    if (this.maxDelayMs < this.baseDelayMs) {
      throw new Error('Invalid outbox maxDelayMs: must be at least baseDelayMs');
    }
    this.inFlightLeaseMs = positiveNumber(
      options.inFlightLeaseMs,
      DEFAULT_OUTBOX_IN_FLIGHT_LEASE_MS,
      'inFlightLeaseMs'
    );
  }

  private clock(): number {
    const value = Math.trunc(this.now());
    return Number.isFinite(value) ? value : Date.now();
  }

  /**
   * Issue one or more genuine atproto TIDs (13-character lowercase base32) for
   * a scope. The last issued TID is persisted under the scope so keys stay
   * monotonic and unique across reloads even with a fixed clock and random.
   */
  private issueTids(scope: SyncScope, count: number): Promise<string[]> {
    const stateKey = tidStateKey(scope);
    const previous = this.tidChains.get(stateKey) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        const stored = await getJson<unknown>(this.store, stateKey);
        let previousTid = isTidState(stored) ? stored.lastTid : undefined;
        const issued: string[] = [];
        for (let i = 0; i < count; i++) {
          const tid = nextTid(this.clock(), this.clockId, previousTid);
          issued.push(tid);
          previousTid = tid;
        }
        if (previousTid !== undefined) {
          const state: TidState = { version: TID_STATE_VERSION, lastTid: previousTid };
          await this.store.put(stateKey, JSON.stringify(state));
        }
        return issued;
      });
    this.tidChains.set(stateKey, run.then(() => undefined, () => undefined));
    return run;
  }

  private async save(scope: SyncScope, entry: OutboxEntry): Promise<OutboxEntry> {
    const json = JSON.stringify(entry);
    await this.store.put(outboxKey(scope, entry.id), json);
    return JSON.parse(json) as OutboxEntry;
  }

  private async load(scope: SyncScope, entryId: string): Promise<OutboxEntry | undefined> {
    const value = await getJson<unknown>(this.store, outboxKey(scope, entryId));
    return isOutboxEntry(value) ? value : undefined;
  }

  private async requireEntry(scope: SyncScope, entryId: string): Promise<OutboxEntry> {
    const entry = await this.load(scope, entryId);
    if (!entry) throw new Error(`Unknown outbox entry: ${entryId}`);
    return entry;
  }

  /**
   * Persist a new pending operation. Stable rkeys/TIDs are generated once here
   * (or accepted from the caller / record coordinates) and stored on the entry
   * so retries send exactly the same key and record.
   */
  async enqueue(scope: SyncScope, input: OutboxEnqueueInput): Promise<OutboxEntry> {
    outboxPrefix(scope);
    if (!input || typeof input !== 'object') throw new Error('Invalid outbox operation');
    if (!isPantryCollection(input.collection)) {
      throw new Error(`Invalid outbox collection: ${String(input.collection)}`);
    }
    const collection = input.collection;

    const enqueuedAt = this.clock();
    let recordKey: string | undefined;
    let record: OutboxRecord | undefined;

    if (input.operation === 'delete') {
      assertCollectionRecordKey(collection, input.recordKey);
      recordKey = input.recordKey;
    } else if (input.operation === 'put') {
      assertJsonObject(input.record, 'outbox record');
      const clonedRecord = cloneJson(input.record, 'outbox record');
      const recordCoordinate = (clonedRecord as { recordKey?: unknown }).recordKey;
      const recordAuthor = (clonedRecord as { authorDid?: unknown }).authorDid;
      if (typeof recordAuthor === 'string' && recordAuthor !== scope.accountDid) {
        throw new Error('Outbox record author DID does not match the sync scope account');
      }

      if (input.recordKey !== undefined) {
        assertCollectionRecordKey(collection, input.recordKey);
        if (typeof recordCoordinate === 'string' && recordCoordinate !== input.recordKey) {
          throw new Error('Outbox record key does not match the record coordinates');
        }
        recordKey = input.recordKey;
      } else if (typeof recordCoordinate === 'string') {
        assertCollectionRecordKey(collection, recordCoordinate);
        recordKey = recordCoordinate;
      } else if (isMovementCollection(collection)) {
        // Movement record keys are generated as TIDs below.
      } else {
        const recordItemKey = (clonedRecord as { itemKey?: unknown }).itemKey;
        if (typeof recordItemKey !== 'string' || !recordItemKey) {
          throw new Error(`Outbox ${collection} put requires a record key or itemKey`);
        }
        assertRecordKey(recordItemKey, 'item key');
        recordKey = recordItemKey;
      }
      record = clonedRecord;
    } else {
      throw new Error(`Invalid outbox operation: ${String((input as { operation?: unknown }).operation)}`);
    }

    const generated = await this.issueTids(scope, recordKey === undefined ? 2 : 1);
    let cursor = 0;
    if (recordKey === undefined) recordKey = generated[cursor++]!;
    const id = generated[cursor]!;

    const base = {
      version: 1 as const,
      id,
      collection,
      recordKey,
      enqueuedAt,
      status: 'pending' as const,
      attempts: 0,
      nextAttemptAt: enqueuedAt
    };
    const entry: OutboxEntry =
      input.operation === 'put'
        ? { ...base, operation: 'put', record: record as OutboxRecord }
        : { ...base, operation: 'delete' };
    return this.save(scope, entry);
  }

  async get(scope: SyncScope, entryId: string): Promise<OutboxEntry | undefined> {
    return this.load(scope, entryId);
  }

  /** All entries in one scope, in deterministic enqueue order. */
  async list(scope: SyncScope): Promise<OutboxEntry[]> {
    const prefix = outboxPrefix(scope);
    const keys = await this.store.listKeys(prefix);
    const entries: OutboxEntry[] = [];
    for (const key of keys) {
      let entryId: string;
      try {
        entryId = decodeURIComponent(key.slice(prefix.length));
      } catch {
        continue;
      }
      const value = await getJson<unknown>(this.store, key);
      if (isOutboxEntry(value) && value.id === entryId) entries.push(value);
    }
    return entries.sort(compareOutboxEntries);
  }

  /**
   * Entries ready to attempt at `now`, sorted deterministically. Retry-delayed
   * and exhausted entries are omitted; an expired in-flight lease is included
   * so a crash mid-flight cannot strand an entry, unless that interrupted
   * attempt already used the final allowed attempt.
   */
  async listReady(scope: SyncScope, now = this.clock()): Promise<OutboxEntry[]> {
    const entries = await this.list(scope);
    return entries.filter((entry) => isOutboxEntryReady(entry, now, this.maxAttempts));
  }

  /**
   * True when `entry` can still reach the transport at `now` under this
   * outbox's retry bound. Excludes permanently exhausted entries and expired
   * final-attempt in-flight leases so they cannot pin pull protection.
   */
  isSendable(
    entry: Pick<
      OutboxEntry,
      'status' | 'attempts' | 'inFlightUntil' | 'exhausted' | 'recoverable'
    >,
    now = this.clock()
  ): boolean {
    return isOutboxEntrySendable(entry, now, this.maxAttempts);
  }

  /** Transition a ready entry to in-flight and record the attempt start. */
  async markInFlight(scope: SyncScope, entryId: string, now = this.clock()): Promise<OutboxEntry> {
    const entry = await this.requireEntry(scope, entryId);
    if (!isOutboxEntryReady(entry, now, this.maxAttempts)) {
      throw new Error(`Outbox entry is not ready: ${entryId}`);
    }
    const updated: OutboxEntry = {
      ...entry,
      status: 'in_flight',
      attempts: entry.attempts + 1,
      lastAttemptAt: now,
      inFlightUntil: now + this.inFlightLeaseMs
    };
    delete updated.nextAttemptAt;
    delete updated.lastError;
    delete updated.exhausted;
    return this.save(scope, updated);
  }

  /**
   * Mark an in-flight attempt failed. Permanent failures stay queued for a
   * bounded retry and become `exhausted` after `maxAttempts`; recoverable
   * failures keep bounded backoff but never exhaust the retry budget.
   */
  async markFailed(
    scope: SyncScope,
    entryId: string,
    error: unknown,
    now = this.clock(),
    options: OutboxMarkFailedOptions = {}
  ): Promise<OutboxEntry> {
    const entry = await this.requireEntry(scope, entryId);
    if (entry.status !== 'in_flight') {
      throw new Error(`Outbox entry is not in flight: ${entryId}`);
    }
    const recoverable = options.recoverable === true;
    const attempts = Math.max(1, entry.attempts);
    const exhausted = !recoverable && attempts >= this.maxAttempts;
    const updated: OutboxEntry = {
      ...entry,
      status: 'failed',
      attempts,
      lastError: normalizeError(error)
    };
    delete updated.inFlightUntil;
    if (recoverable) {
      updated.recoverable = true;
      delete updated.exhausted;
      updated.nextAttemptAt = now + computeRetryDelay(attempts, {
        baseDelayMs: this.baseDelayMs,
        maxDelayMs: this.maxDelayMs
      });
    } else {
      delete updated.recoverable;
      if (exhausted) {
        updated.exhausted = true;
        delete updated.nextAttemptAt;
      } else {
        updated.nextAttemptAt = now + computeRetryDelay(attempts, {
          baseDelayMs: this.baseDelayMs,
          maxDelayMs: this.maxDelayMs
        });
        delete updated.exhausted;
      }
    }
    return this.save(scope, updated);
  }

  /**
   * Reset failed recoverable entries to pending with a fresh retry budget so
   * the next flush retries immediately (for example after re-auth, the network
   * coming back online, or a manual refresh). Permanently failed/exhausted
   * entries and live in-flight attempts are left untouched.
   */
  async requeueRecoverable(
    scope: SyncScope,
    now = this.clock()
  ): Promise<OutboxEntry[]> {
    const entries = await this.list(scope);
    const requeued: OutboxEntry[] = [];
    for (const entry of entries) {
      if (entry.recoverable !== true || entry.status === 'in_flight') continue;
      const updated: OutboxEntry = {
        ...entry,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now
      };
      delete updated.exhausted;
      delete updated.inFlightUntil;
      delete updated.lastError;
      delete updated.recoverable;
      requeued.push(await this.save(scope, updated));
    }
    return requeued.sort(compareOutboxEntries);
  }

  /** Acknowledge success by atomically removing the entry from the outbox. */
  async ack(scope: SyncScope, entryId: string): Promise<void> {
    await this.store.delete(outboxKey(scope, entryId));
  }

  /**
   * Reset expired in-flight entries (interrupted by a crash) so they are
   * ready to retry; attempts that already exhausted the retry bound stay
   * failed instead of looping forever.
   */
  async recoverInFlight(scope: SyncScope, now = this.clock()): Promise<OutboxEntry[]> {
    const entries = await this.list(scope);
    const recovered: OutboxEntry[] = [];
    for (const entry of entries) {
      if (entry.status !== 'in_flight') continue;
      if ((entry.inFlightUntil ?? 0) > now) continue;
      const recoverable = entry.recoverable === true;
      const exhausted = !recoverable && entry.attempts >= this.maxAttempts;
      const updated: OutboxEntry = {
        ...entry,
        status: exhausted ? 'failed' : 'pending'
      };
      delete updated.inFlightUntil;
      if (exhausted) {
        updated.exhausted = true;
        delete updated.nextAttemptAt;
        if (!updated.lastError) updated.lastError = 'Outbox attempt interrupted';
      } else {
        updated.nextAttemptAt = now;
        delete updated.exhausted;
      }
      recovered.push(await this.save(scope, updated));
    }
    return recovered.sort(compareOutboxEntries);
  }
}

/**
 * Coalesce concurrent triggers so only one flush/task runs at a time. Calls
 * made while a task is active share that task's promise and do not start new
 * work; after it settles (resolve or reject) the next call starts fresh.
 */
export class SingleFlight {
  private active: Promise<unknown> | null = null;

  get isActive(): boolean {
    return this.active !== null;
  }

  run<T>(task: () => Promise<T> | T): Promise<T> {
    if (this.active) return this.active as Promise<T>;
    const guarded = Promise.resolve().then(task);
    const tracked: Promise<T> = guarded.finally(() => {
      if (this.active === tracked) this.active = null;
    });
    this.active = tracked;
    return tracked;
  }
}

export function createSingleFlight(): SingleFlight {
  return new SingleFlight();
}
