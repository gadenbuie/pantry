import {
  PANTRY_MOVEMENT_NSID,
  PANTRY_RECORD_COLLECTIONS,
  PANTRY_SPACE_NSID,
  type ItemMetadata,
  type PantryCollection,
  type RecordCoordinates,
  type ShoppingPick,
  type StockMovement
} from '../shared/records.ts';
import { isValidRecordKey } from '../shared/keys.ts';
import { isValidTid, nextTid } from '../shared/tid.ts';
import {
  domainToWire,
  wireToDomain,
  WireRecordError,
  type DomainRecord,
  type WireRecord
} from './records.ts';
import {
  normalizeSpaceError,
  parseSpaceUri,
  type ParsedSpaceUri,
  type SpaceAgentLike,
  type SpaceWriter
} from './space.ts';

export { assertRecordKey, isValidRecordKey } from '../shared/keys.ts';
export { isValidTid, nextTid } from '../shared/tid.ts';
export type { SpaceAgentLike } from './space.ts';

/**
 * Record transport boundary over the official `@atproto/lex-space`
 * `SpaceClient` (which extends `SpaceReader`). The SDK is imported lazily on
 * the first operation, and tests inject a fake `SpaceTransportSdkBindings`, so
 * importing this module or constructing a transport never loads the SDK or
 * makes a network call.
 *
 * Stable record keys (item keys, pick keys, and movement TIDs) are generated
 * and stored by the outbox before calling this transport. Transport validates
 * keys, writes/reads records at explicit coordinates, and classifies failures;
 * it does not fold records or decide sync order.
 */
export const ALL_PANTRY_COLLECTIONS: readonly PantryCollection[] = [
  PANTRY_RECORD_COLLECTIONS.item,
  PANTRY_RECORD_COLLECTIONS.movement,
  PANTRY_RECORD_COLLECTIONS.shoppingPick
];

const COLLECTION_ORDER = new Map<PantryCollection, number>(
  ALL_PANTRY_COLLECTIONS.map((collection, index) => [collection, index])
);

const COLLECTION_VALUES = new Set<string>(ALL_PANTRY_COLLECTIONS);
const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;

/** The five stable failure classes the transport boundary exposes. */
export type TransportErrorKind = 'auth' | 'transient' | 'rate-limit' | 'conflict' | 'permanent';

export interface TransportErrorOptions {
  readonly kind: TransportErrorKind;
  readonly code?: string;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly message: string;
  readonly cause?: unknown;
}

/**
 * Classified transport failure. `kind` decides how callers react (re-auth,
 * retry with backoff, resolve a conflict, or surface a permanent failure);
 * callers must preserve local pantry data and pending outbox entries for every
 * kind.
 */
export class TransportError extends Error {
  readonly kind: TransportErrorKind;
  readonly code?: string;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(options: TransportErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'TransportError';
    this.kind = options.kind;
    this.code = options.code;
    this.status = options.status;
    this.retryable =
      options.retryable ?? (options.kind === 'transient' || options.kind === 'rate-limit');
  }
}

export function isTransportError(error: unknown): error is TransportError {
  return error instanceof TransportError;
}

const KIND_MAP: Record<
  'auth' | 'session' | 'transient' | 'rate-limit' | 'conflict' | 'permanent' | 'config' | 'authority',
  TransportErrorKind
> = {
  auth: 'auth',
  session: 'auth',
  transient: 'transient',
  'rate-limit': 'rate-limit',
  conflict: 'conflict',
  permanent: 'permanent',
  config: 'permanent',
  authority: 'permanent'
};

/**
 * Normalize SDK, OAuth, fetch, XRPC, verification, and validation failures into
 * the five transport classes. Reuses the Space lifecycle classifier so both
 * adapters agree on Token, OAuth, Fetch, and Xrpc error shapes, including
 * minified-safe fallbacks, without importing the SDK here.
 */
export function normalizeTransportError(error: unknown): TransportError {
  if (error instanceof TransportError) return error;
  const spaceError = normalizeSpaceError(error);
  const cause = spaceError.cause !== undefined ? spaceError.cause : error;
  return new TransportError({
    kind: KIND_MAP[spaceError.kind],
    code: spaceError.code,
    status: spaceError.status,
    retryable: spaceError.retryable,
    message: spaceError.message,
    cause
  });
}

function invalidRequest(message: string, code = 'InvalidRequest'): TransportError {
  return new TransportError({ kind: 'permanent', code, retryable: false, message });
}

function invalidResponse(message: string): TransportError {
  return new TransportError({ kind: 'permanent', code: 'InvalidResponse', retryable: false, message });
}

function invalidRecord(message: string, code = 'InvalidRecord'): TransportError {
  return new TransportError({ kind: 'permanent', code, retryable: false, message });
}

function unauthenticated(message = 'An authenticated atproto agent is required'): TransportError {
  return new TransportError({ kind: 'auth', code: 'unauthenticated', retryable: false, message });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidDid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 2048 &&
    !value.endsWith(':') &&
    !value.endsWith('%') &&
    DID_PATTERN.test(value)
  );
}

function assertAgent(agent: unknown): SpaceAgentLike {
  if (
    !isObject(agent) ||
    !isValidDid(agent.did) ||
    typeof agent.fetchHandler !== 'function'
  ) {
    throw unauthenticated();
  }
  return agent as unknown as SpaceAgentLike;
}

export function isPantryCollection(value: unknown): value is PantryCollection {
  return typeof value === 'string' && COLLECTION_VALUES.has(value);
}

function assertCollection(value: unknown): PantryCollection {
  if (!isPantryCollection(value)) {
    throw invalidRequest(`Invalid Pantry collection: ${String(value)}`, 'InvalidCollection');
  }
  return value;
}

function assertAuthorDid(value: unknown): string {
  if (!isValidDid(value)) throw invalidRequest('Invalid author DID', 'InvalidDid');
  return value;
}

/**
 * Validate a record key for its collection: any valid atproto rkey for item
 * metadata and shopping picks, and a TID for append-only movements.
 */
function assertRecordKeyForCollection(collection: PantryCollection, value: unknown): string {
  if (!isValidRecordKey(value)) {
    throw invalidRequest(`Invalid ${collection} record key`, 'InvalidRecordKey');
  }
  if (collection === PANTRY_MOVEMENT_NSID && !isValidTid(value)) {
    throw invalidRequest('Movement record key must be a TID', 'InvalidRecordKey');
  }
  return value;
}

// ---------------------------------------------------------------------------
// Official SDK bindings (loaded lazily, injectable for fake-backed tests)
// ---------------------------------------------------------------------------

export interface TransportListRecordsParams {
  readonly repo: string;
  readonly collection?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

export interface TransportGetRecordOptions {
  readonly repo?: string;
  readonly signal?: AbortSignal;
}

export interface TransportWriteOptions {
  readonly signal?: AbortSignal;
}

/**
 * Subset of `SpaceClient` (and inherited `SpaceReader`) used here. Methods are
 * intentionally structural so fakes can emulate either the raw XRPC methods
 * (returning `{ body: ... }`) or the flattened typed-helper results.
 */
export interface TransportSpaceClientLike {
  readonly uri?: string;
  writers(options?: {
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
  }): AsyncIterable<unknown>;
  listRecords(params: TransportListRecordsParams): Promise<unknown>;
  getRecord(
    collection: string,
    rkey: string,
    options?: TransportGetRecordOptions
  ): Promise<unknown>;
  putRecord(
    record: Record<string, unknown>,
    rkey: string,
    options?: TransportWriteOptions
  ): Promise<unknown>;
  deleteRecord(
    collection: string,
    rkey: string,
    options?: TransportWriteOptions
  ): Promise<unknown>;
}

export interface TransportSpaceClientClassLike {
  openSpace(
    spaceType: unknown,
    spaceUri: string,
    options: { agent: SpaceAgentLike }
  ): TransportSpaceClientLike;
}

/** The subset of `@atproto/lex-space` and `@atproto/lex` the transport uses. */
export interface SpaceTransportSdkBindings {
  SpaceClient: TransportSpaceClientClassLike;
  pantrySpaceType: unknown;
}

export interface CreateSpaceTransportOptions {
  /** Injectable SDK loader; defaults to a lazy dynamic import of the official packages. */
  loadSdk?: () => Promise<SpaceTransportSdkBindings>;
}

/**
 * Lazy official SDK loader: importing this module never loads `@atproto/lex`
 * or `@atproto/lex-space`. Raw `*Record` methods are used so validation runs
 * through the shared Pantry wire mappers (`src/lib/atproto/records.ts`);
 * `SpaceClient` extends `SpaceReader` and routes cross-repo reads through
 * short-lived Space credentials.
 */
export async function loadOfficialTransportSdk(): Promise<SpaceTransportSdkBindings> {
  const [lexSpace, lex] = await Promise.all([import('@atproto/lex-space'), import('@atproto/lex')]);
  const pantrySpaceType = lex.l.space('tid', PANTRY_SPACE_NSID, []);
  return {
    SpaceClient: lexSpace.SpaceClient,
    pantrySpaceType
  } as unknown as SpaceTransportSdkBindings;
}

// ---------------------------------------------------------------------------
// Public transport shapes
// ---------------------------------------------------------------------------

/** A listed or fetched record with its stable per-author coordinates. */
export interface TransportRecord {
  readonly authorDid: string;
  readonly collection: PantryCollection;
  readonly recordKey: string;
  readonly uri?: string;
  readonly cid?: string;
  /** Validated wire payload; cached raw and mapped to domain on read. */
  readonly value: WireRecord;
}

export interface SkippedTransportRecord {
  readonly authorDid: string;
  readonly collection?: string;
  readonly recordKey?: string;
  readonly reason: string;
}

export interface TransportListFailure {
  readonly authorDid: string;
  readonly collection: PantryCollection;
  readonly error: TransportError;
}

export interface TransportRecordPage {
  readonly authorDid: string;
  readonly collection: PantryCollection;
  readonly records: TransportRecord[];
  readonly cursor?: string;
  readonly skipped: SkippedTransportRecord[];
}

export interface TransportListResult {
  readonly records: TransportRecord[];
  readonly failures: TransportListFailure[];
  readonly skipped: SkippedTransportRecord[];
}

export interface ListTransportWritersOptions {
  readonly limit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

export interface ListTransportPageOptions {
  readonly authorDid: string;
  readonly collection: PantryCollection;
  readonly limit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

export interface ListTransportRecordsOptions {
  /** Restrict to one collection; omit to list all three Pantry collections. */
  readonly collection?: PantryCollection;
  /**
   * Restrict to one already-resolved writer repo. When omitted, the Space
   * writer set is read and active writers are listed in ascending DID order.
   */
  readonly authorDid?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export type TransportRecordInput =
  | WireRecord
  | DomainRecord
  | Readonly<Record<string, unknown>>;

export interface GetTransportRecordOptions {
  readonly authorDid: string;
  readonly collection: PantryCollection;
  readonly recordKey: string;
  readonly signal?: AbortSignal;
}

export interface PutTransportRecordInput {
  readonly collection: PantryCollection;
  /** Explicit rkey stored by the outbox; repeated puts overwrite idempotently. */
  readonly recordKey: string;
  readonly record: TransportRecordInput;
  readonly signal?: AbortSignal;
}

export interface DeleteTransportRecordInput {
  readonly collection: PantryCollection;
  readonly recordKey: string;
  readonly signal?: AbortSignal;
}

export interface PutTransportRecordResult {
  readonly uri: string;
  readonly cid: string;
}

export interface SpaceTransport {
  /** Read the Space writer set (`repoWrite`/`repoRemoved`, last entry current). */
  listWriters(
    agent: SpaceAgentLike,
    spaceUri: string,
    options?: ListTransportWritersOptions
  ): Promise<SpaceWriter[]>;

  /** Read one page of one writer repo's collection. */
  listRecordPage(
    agent: SpaceAgentLike,
    spaceUri: string,
    options: ListTransportPageOptions
  ): Promise<TransportRecordPage>;

  /**
   * List records across the Space writer set (or one explicit author), following
   * cursors for every repo/collection. Results are sorted deterministically by
   * author DID, collection, then record key. Auth and rate-limit failures abort
   * the call; per-author/collection failures are returned alongside healthy
   * results.
   */
  listAllRecords(
    agent: SpaceAgentLike,
    spaceUri: string,
    options?: ListTransportRecordsOptions
  ): Promise<TransportListResult>;

  /** Fetch one record by author DID and rkey; `null` when `RecordNotFound`. */
  getRecord(
    agent: SpaceAgentLike,
    spaceUri: string,
    options: GetTransportRecordOptions
  ): Promise<TransportRecord | null>;

  /**
   * Create or update a record at an explicit rkey in the signed-in member's
   * repo. Wire records are validated through the shared mapper; domain records
   * are converted with `domainToWire`.
   */
  putRecord(
    agent: SpaceAgentLike,
    spaceUri: string,
    input: PutTransportRecordInput
  ): Promise<PutTransportRecordResult>;

  /** Delete a record at an explicit rkey; deleting an absent key is a no-op. */
  deleteRecord(
    agent: SpaceAgentLike,
    spaceUri: string,
    input: DeleteTransportRecordInput
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// Wire/response helpers
// ---------------------------------------------------------------------------

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareTransportRecords(a: TransportRecord, b: TransportRecord): number {
  return (
    compareText(a.authorDid, b.authorDid) ||
    (COLLECTION_ORDER.get(a.collection) ?? 0) - (COLLECTION_ORDER.get(b.collection) ?? 0) ||
    compareText(a.recordKey, b.recordKey)
  );
}

/**
 * Raw SDK methods return `XrpcResponse` (`{ body, status, headers }`) while the
 * typed helpers return the flattened/validated body. Accept both shapes.
 * `XrpcResponse.body` is a prototype getter, so detect it with `in` rather than
 * an own-property check.
 */
function unwrapResponseBody(response: unknown): unknown {
  if (isObject(response) && 'body' in response) {
    return response.body;
  }
  return response;
}

function clonePlainRecord(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw invalidRequest('Record must be a JSON object');
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw invalidRequest('Record must be JSON-serializable');
  }
  if (json === undefined) throw invalidRequest('Record must be JSON-serializable');
  const parsed: unknown = JSON.parse(json);
  if (!isObject(parsed)) throw invalidRequest('Record must be a JSON object');
  return parsed;
}

function mapWriterEntry(entry: unknown): SpaceWriter | null {
  if (!isObject(entry)) return null;
  const type = entry.$type;
  if (type === 'com.atproto.space.defs#repoWrite') {
    if (
      typeof entry.repo !== 'string' ||
      typeof entry.spaceRev !== 'string' ||
      typeof entry.repoRev !== 'string'
    ) {
      throw invalidResponse('Malformed repoWrite entry in writer set');
    }
    return {
      did: entry.repo,
      status: 'active',
      spaceRev: entry.spaceRev,
      repoRev: entry.repoRev,
      ...(entry.data instanceof Uint8Array ? { data: entry.data } : {})
    };
  }
  if (type === 'com.atproto.space.defs#repoRemoved') {
    if (typeof entry.repo !== 'string' || typeof entry.spaceRev !== 'string') {
      throw invalidResponse('Malformed repoRemoved entry in writer set');
    }
    return { did: entry.repo, status: 'removed', spaceRev: entry.spaceRev };
  }
  return null;
}

function validateWireRecord(
  value: unknown,
  collection: PantryCollection,
  coordinates: RecordCoordinates
): WireRecord | null {
  if (!isObject(value)) return null;
  if (value.$type !== collection) return null;
  try {
    wireToDomain(value, coordinates);
  } catch (error) {
    if (error instanceof WireRecordError) return null;
    throw error;
  }
  return value as unknown as WireRecord;
}

function parseRecordPage(
  body: unknown,
  authorDid: string,
  collection: PantryCollection
): TransportRecordPage {
  if (!isObject(body) || !Array.isArray(body.records)) {
    throw invalidResponse('listRecords response must include a records array');
  }
  const cursor =
    typeof body.cursor === 'string' && body.cursor.length > 0 ? body.cursor : undefined;
  const records: TransportRecord[] = [];
  const skipped: SkippedTransportRecord[] = [];
  for (const item of body.records) {
    if (!isObject(item)) {
      skipped.push({ authorDid, collection, reason: 'Record entry must be an object' });
      continue;
    }
    const itemCollection = typeof item.collection === 'string' ? item.collection : undefined;
    const recordKey = typeof item.rkey === 'string' ? item.rkey : undefined;
    if (item.valid === false) {
      skipped.push({
        authorDid,
        ...(itemCollection !== undefined ? { collection: itemCollection } : { collection }),
        ...(recordKey !== undefined ? { recordKey } : {}),
        reason: 'Record failed lexicon validation'
      });
      continue;
    }
    if (itemCollection !== collection) {
      skipped.push({
        authorDid,
        collection: itemCollection ?? collection,
        ...(recordKey !== undefined ? { recordKey } : {}),
        reason: `Unexpected collection ${String(itemCollection ?? 'missing')}`
      });
      continue;
    }
    if (recordKey === undefined || !isValidRecordKey(recordKey)) {
      skipped.push({
        authorDid,
        collection,
        ...(recordKey !== undefined ? { recordKey } : {}),
        reason: 'Invalid record key'
      });
      continue;
    }
    if (collection === PANTRY_MOVEMENT_NSID && !isValidTid(recordKey)) {
      skipped.push({
        authorDid,
        collection,
        recordKey,
        reason: 'Movement record key must be a TID'
      });
      continue;
    }
    const value = validateWireRecord(item.value, collection, { authorDid, recordKey });
    if (!value) {
      skipped.push({
        authorDid,
        collection,
        recordKey,
        reason: 'Malformed or mismatched wire record'
      });
      continue;
    }
    records.push({
      authorDid,
      collection,
      recordKey,
      ...(typeof item.cid === 'string' ? { cid: item.cid } : {}),
      ...(typeof item.uri === 'string' ? { uri: item.uri } : {}),
      value
    });
  }
  return {
    authorDid,
    collection,
    records,
    ...(cursor !== undefined ? { cursor } : {}),
    skipped
  };
}

function toWireForCollection(collection: PantryCollection, domain: DomainRecord): WireRecord {
  if (collection === PANTRY_RECORD_COLLECTIONS.item) {
    return domainToWire(domain as ItemMetadata);
  }
  if (collection === PANTRY_RECORD_COLLECTIONS.movement) {
    return domainToWire(domain as StockMovement);
  }
  return domainToWire(domain as ShoppingPick);
}

function rawDomainToWire(raw: Record<string, unknown>): WireRecord {
  if (Object.hasOwn(raw, 'delta') || Object.hasOwn(raw, 'source')) {
    return domainToWire(raw as unknown as StockMovement);
  }
  if (Object.hasOwn(raw, 'selected')) {
    return domainToWire(raw as unknown as ShoppingPick);
  }
  return domainToWire(raw as unknown as ItemMetadata);
}

function preparePutRecord(
  collection: PantryCollection,
  coordinates: RecordCoordinates,
  input: unknown
): WireRecord {
  const raw = clonePlainRecord(input);
  let candidate: unknown;
  if (Object.hasOwn(raw, '$type')) {
    if (raw.$type !== collection) {
      throw invalidRequest(
        `Record $type ${String(raw.$type)} does not match collection ${collection}`
      );
    }
    candidate = raw;
  } else {
    try {
      candidate = rawDomainToWire(raw);
    } catch (error) {
      if (error instanceof WireRecordError) throw invalidRequest(error.message);
      throw error;
    }
    if (!isObject(candidate) || candidate.$type !== collection) {
      throw invalidRequest(`Record does not belong to collection ${collection}`);
    }
  }

  let domain: DomainRecord;
  try {
    domain = wireToDomain(candidate, coordinates);
  } catch (error) {
    if (error instanceof WireRecordError) throw invalidRequest(error.message);
    throw error;
  }
  return toWireForCollection(collection, domain);
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/**
 * Build a record transport backed by the official Space SDK adapter.
 * Construction is inert: the SDK loader runs on the first operation and the
 * opened `SpaceClient` is cached per agent+Space so short-lived space
 * credentials are reused across reads.
 */
export function createSpaceTransport(options: CreateSpaceTransportOptions = {}): SpaceTransport {
  const loadSdk = options.loadSdk ?? loadOfficialTransportSdk;
  let sdkPromise: Promise<SpaceTransportSdkBindings> | null = null;
  const clients = new WeakMap<object, Map<string, TransportSpaceClientLike>>();

  function ensureSdk(): Promise<SpaceTransportSdkBindings> {
    if (!sdkPromise) {
      sdkPromise = loadSdk().catch((error) => {
        sdkPromise = null;
        throw error;
      });
    }
    return sdkPromise;
  }

  async function clientFor(
    agent: SpaceAgentLike,
    space: ParsedSpaceUri
  ): Promise<TransportSpaceClientLike> {
    const sdk = await ensureSdk();
    let bySpace = clients.get(agent);
    if (!bySpace) {
      bySpace = new Map();
      clients.set(agent, bySpace);
    }
    let client = bySpace.get(space.uri);
    if (!client) {
      client = sdk.SpaceClient.openSpace(sdk.pantrySpaceType, space.uri, { agent });
      if (!isObject(client)) throw invalidResponse('SpaceClient.openSpace returned no client');
      bySpace.set(space.uri, client);
    }
    return client;
  }

  function requireMethod(
    client: TransportSpaceClientLike,
    method: keyof TransportSpaceClientLike
  ): void {
    if (typeof (client as unknown as Record<string, unknown>)[method] !== 'function') {
      throw invalidResponse(`Opened Space client does not support ${String(method)}`);
    }
  }

  async function withTransport<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw normalizeTransportError(error);
    }
  }

  async function readWriters(
    agent: SpaceAgentLike,
    space: ParsedSpaceUri,
    listOptions: ListTransportWritersOptions = {}
  ): Promise<SpaceWriter[]> {
    const client = await clientFor(agent, space);
    requireMethod(client, 'writers');
    const writersOptions: { limit?: number; cursor?: string; signal?: AbortSignal } = {};
    if (listOptions.limit !== undefined) writersOptions.limit = listOptions.limit;
    if (listOptions.cursor !== undefined) writersOptions.cursor = listOptions.cursor;
    if (listOptions.signal !== undefined) writersOptions.signal = listOptions.signal;

    const writers = new Map<string, SpaceWriter>();
    for await (const entry of client.writers(writersOptions)) {
      const mapped = mapWriterEntry(entry);
      if (!mapped) continue;
      // A repo updated during iteration may appear again; last entry is current.
      if (writers.has(mapped.did)) writers.delete(mapped.did);
      writers.set(mapped.did, mapped);
    }
    return [...writers.values()];
  }

  async function fetchRecordPage(
    agent: SpaceAgentLike,
    space: ParsedSpaceUri,
    params: ListTransportPageOptions
  ): Promise<TransportRecordPage> {
    const client = await clientFor(agent, space);
    requireMethod(client, 'listRecords');
    const request: {
      repo: string;
      collection: string;
      limit?: number;
      cursor?: string;
      signal?: AbortSignal;
    } = { repo: params.authorDid, collection: params.collection };
    if (params.limit !== undefined) request.limit = params.limit;
    if (params.cursor !== undefined) request.cursor = params.cursor;
    if (params.signal !== undefined) request.signal = params.signal;
    const raw = await client.listRecords(request);
    return parseRecordPage(unwrapResponseBody(raw), params.authorDid, params.collection);
  }

  return {
    listWriters(agentInput, spaceUri, listOptions = {}) {
      return withTransport(async () => {
        const agent = assertAgent(agentInput);
        const space = parseSpaceUri(spaceUri);
        return readWriters(agent, space, listOptions);
      });
    },

    listRecordPage(agentInput, spaceUri, pageOptions) {
      return withTransport(async () => {
        const agent = assertAgent(agentInput);
        const space = parseSpaceUri(spaceUri);
        if (pageOptions === null || typeof pageOptions !== 'object') {
          throw invalidRequest('listRecordPage options are required');
        }
        const authorDid = assertAuthorDid(pageOptions.authorDid);
        const collection = assertCollection(pageOptions.collection);
        return fetchRecordPage(agent, space, {
          authorDid,
          collection,
          ...(pageOptions.limit !== undefined ? { limit: pageOptions.limit } : {}),
          ...(pageOptions.cursor !== undefined ? { cursor: pageOptions.cursor } : {}),
          ...(pageOptions.signal !== undefined ? { signal: pageOptions.signal } : {})
        });
      });
    },

    listAllRecords(agentInput, spaceUri, listOptions = {}) {
      return withTransport(async () => {
        const agent = assertAgent(agentInput);
        const space = parseSpaceUri(spaceUri);
        if (listOptions === null || typeof listOptions !== 'object') {
          throw invalidRequest('listAllRecords options must be an object');
        }

        const collections: PantryCollection[] =
          listOptions.collection !== undefined
            ? [assertCollection(listOptions.collection)]
            : [...ALL_PANTRY_COLLECTIONS];

        let authors: string[];
        if (listOptions.authorDid !== undefined) {
          authors = [assertAuthorDid(listOptions.authorDid)];
        } else {
          const writers = await readWriters(
            agent,
            space,
            listOptions.signal !== undefined ? { signal: listOptions.signal } : {}
          );
          authors = writers
            .filter((writer): writer is Extract<SpaceWriter, { status: 'active' }> => writer.status === 'active')
            .map((writer) => writer.did);
        }
        authors = [...new Set(authors)].sort(compareText);

        const records: TransportRecord[] = [];
        const failures: TransportListFailure[] = [];
        const skipped: SkippedTransportRecord[] = [];

        for (const authorDid of authors) {
          for (const collection of collections) {
            let cursor: string | undefined;
            const seenCursors = new Set<string>();
            const seenRecordKeys = new Set<string>();
            try {
              for (;;) {
                if (listOptions.signal?.aborted) {
                  throw new TransportError({
                    kind: 'transient',
                    code: 'aborted',
                    retryable: false,
                    message: 'Space transport listing aborted',
                    cause: listOptions.signal.reason
                  });
                }
                const page = await fetchRecordPage(agent, space, {
                  authorDid,
                  collection,
                  ...(listOptions.limit !== undefined ? { limit: listOptions.limit } : {}),
                  ...(cursor !== undefined ? { cursor } : {}),
                  ...(listOptions.signal !== undefined ? { signal: listOptions.signal } : {})
                });
                for (const record of page.records) {
                  if (seenRecordKeys.has(record.recordKey)) continue;
                  seenRecordKeys.add(record.recordKey);
                  records.push(record);
                }
                skipped.push(...page.skipped);
                const nextCursor = page.cursor;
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
            } catch (error) {
              const transportError = normalizeTransportError(error);
              if (
                transportError.kind === 'auth' ||
                transportError.kind === 'rate-limit' ||
                transportError.code === 'aborted'
              ) {
                throw transportError;
              }
              failures.push({ authorDid, collection, error: transportError });
            }
          }
        }

        records.sort(compareTransportRecords);
        return { records, failures, skipped };
      });
    },

    getRecord(agentInput, spaceUri, getOptions) {
      return withTransport(async () => {
        const agent = assertAgent(agentInput);
        const space = parseSpaceUri(spaceUri);
        if (getOptions === null || typeof getOptions !== 'object') {
          throw invalidRequest('getRecord options are required');
        }
        const authorDid = assertAuthorDid(getOptions.authorDid);
        const collection = assertCollection(getOptions.collection);
        const recordKey = assertRecordKeyForCollection(collection, getOptions.recordKey);
        const coordinates = { authorDid, recordKey };
        const client = await clientFor(agent, space);
        requireMethod(client, 'getRecord');

        let raw: unknown;
        try {
          raw = await client.getRecord(collection, recordKey, {
            repo: authorDid,
            ...(getOptions.signal !== undefined ? { signal: getOptions.signal } : {})
          });
        } catch (error) {
          const normalized = normalizeTransportError(error);
          if (normalized.kind === 'permanent' && normalized.code === 'RecordNotFound') {
            return null;
          }
          throw normalized;
        }

        const body = unwrapResponseBody(raw);
        if (!isObject(body)) throw invalidResponse('getRecord response must be an object');
        const value = validateWireRecord(body.value, collection, coordinates);
        if (!value) throw invalidRecord('getRecord returned a malformed or mismatched wire record');
        return {
          authorDid,
          collection,
          recordKey,
          ...(typeof body.uri === 'string' ? { uri: body.uri } : {}),
          ...(typeof body.cid === 'string' ? { cid: body.cid } : {}),
          value
        };
      });
    },

    putRecord(agentInput, spaceUri, input) {
      return withTransport(async () => {
        const agent = assertAgent(agentInput);
        const space = parseSpaceUri(spaceUri);
        if (input === null || typeof input !== 'object') {
          throw invalidRequest('putRecord input is required');
        }
        const collection = assertCollection(input.collection);
        const recordKey = assertRecordKeyForCollection(collection, input.recordKey);
        const coordinates = { authorDid: agent.did, recordKey };
        const wire = preparePutRecord(collection, coordinates, input.record);
        const client = await clientFor(agent, space);
        requireMethod(client, 'putRecord');
        const raw = await client.putRecord(
          wire as unknown as Record<string, unknown>,
          recordKey,
          input.signal !== undefined ? { signal: input.signal } : undefined
        );
        const body = unwrapResponseBody(raw);
        if (
          !isObject(body) ||
          typeof body.uri !== 'string' ||
          typeof body.cid !== 'string'
        ) {
          throw invalidResponse('putRecord response must include uri and cid');
        }
        return { uri: body.uri, cid: body.cid };
      });
    },

    deleteRecord(agentInput, spaceUri, input) {
      return withTransport(async () => {
        const agent = assertAgent(agentInput);
        const space = parseSpaceUri(spaceUri);
        if (input === null || typeof input !== 'object') {
          throw invalidRequest('deleteRecord input is required');
        }
        const collection = assertCollection(input.collection);
        const recordKey = assertRecordKeyForCollection(collection, input.recordKey);
        const client = await clientFor(agent, space);
        requireMethod(client, 'deleteRecord');
        await client.deleteRecord(
          collection,
          recordKey,
          input.signal !== undefined ? { signal: input.signal } : undefined
        );
      });
    }
  };
}
