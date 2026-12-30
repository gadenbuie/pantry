import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { XrpcResponse } from '@atproto/lex';
import {
  ALL_PANTRY_COLLECTIONS,
  TransportError,
  createSpaceTransport,
  isPantryCollection,
  isTransportError,
  loadOfficialTransportSdk,
  normalizeTransportError,
  type ListTransportPageOptions,
  type ListTransportRecordsOptions,
  type SpaceAgentLike,
  type SpaceTransport,
  type SpaceTransportSdkBindings,
  type TransportErrorKind,
  type TransportGetRecordOptions,
  type TransportListRecordsParams,
  type TransportRecord,
  type TransportSpaceClientLike,
  type TransportWriteOptions
} from '../src/lib/atproto/transport.ts';
import {
  assertRecordKey,
  isValidRecordKey,
  isValidTid,
  nextTid
} from '../src/lib/atproto/transport.ts';
import {
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID,
  PANTRY_SHOPPING_PICK_NSID,
  PANTRY_SPACE_NSID
} from '../src/lib/shared/records.ts';
import { createManualItemKey } from '../src/lib/shared/keys.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const TRANSPORT_SOURCE = readFileSync(
  resolve(REPO_ROOT, 'src/lib/atproto/transport.ts'),
  'utf8'
);

const AUTHORITY_DID = 'did:plc:pantritransportauth12345';
const MEMBER_A = 'did:plc:pantritransportmemberaa1';
const MEMBER_B = 'did:plc:pantritransportmemberbb2';
const MEMBER_C = 'did:plc:pantritransportmembercc3';
const SPACE_TID = '3jzfcijpj2z2a';
const TID_1 = '3jzfcijpj2z2b';
const TID_2 = '3jzfcijpj2z2c';
const TID_3 = '3jzfcijpj2z2d';
const TID_4 = '3jzfcijpj2z2e';
const SPACE_URI = `at:space/${AUTHORITY_DID}/${PANTRY_SPACE_NSID}/${SPACE_TID}`;
const ITEM_KEY_A = 'bc-4006381333931';
const ITEM_KEY_B = 'bc-036000291452';

const EMPTY_FIELDS = {
  brand: '',
  size: '',
  image: '',
  lowThreshold: 0,
  nameEdited: false,
  updatedAt: 1
};

function itemWire(itemKey = ITEM_KEY_A, overrides: Record<string, unknown> = {}) {
  return {
    $type: PANTRY_ITEM_NSID,
    itemKey,
    name: 'Milk',
    ...EMPTY_FIELDS,
    ...overrides
  };
}

function movementWire(
  itemKey = ITEM_KEY_A,
  overrides: Record<string, unknown> = {}
) {
  return {
    $type: PANTRY_MOVEMENT_NSID,
    itemKey,
    itemName: 'Milk',
    delta: 1,
    timestamp: 100,
    source: 'scan',
    ...overrides
  };
}

function pickWire(itemKey = ITEM_KEY_A, overrides: Record<string, unknown> = {}) {
  return {
    $type: PANTRY_SHOPPING_PICK_NSID,
    itemKey,
    selected: true,
    timestamp: 100,
    ...overrides
  };
}

function makeAgent(did = MEMBER_A): SpaceAgentLike {
  return {
    did,
    fetchHandler: async () => {
      throw new Error('live agent fetch is forbidden in tests');
    }
  };
}

// ---------------------------------------------------------------------------
// Fake SDK errors (documented names/shapes, no live SDK import)
// ---------------------------------------------------------------------------

class TokenRefreshError extends Error {
  sub = MEMBER_A;
  constructor(message = 'refresh failed') {
    super(message);
  }
}
class TokenRevokedError extends Error {
  sub = MEMBER_A;
  constructor(message = 'session revoked') {
    super(message);
  }
}
class TokenInvalidError extends Error {
  sub = MEMBER_A;
  constructor(message = 'session invalid') {
    super(message);
  }
}
class OAuthResponseError extends Error {
  response: { status: number };
  status: number;
  payload: { error: string };
  error: string;
  errorDescription: string;
  constructor(status: number, error: string, message = `${status} ${error}`) {
    super(message);
    this.status = status;
    this.response = { status };
    this.payload = { error };
    this.error = error;
    this.errorDescription = message;
  }
}
class FetchError extends Error {
  statusCode = 0;
}
class FetchRequestError extends Error {
  statusCode = 0;
}
class FetchResponseError extends Error {
  statusCode = 503;
}
class XrpcResponseError extends Error {
  status: number;
  error: string;
  headers = {};
  payload: unknown;
  body: unknown;
  #retryable: boolean;
  constructor(
    options: {
      status: number;
      error: string;
      message?: string;
      retryable?: boolean;
    }
  ) {
    super(options.message ?? `${options.status} ${options.error}`);
    this.status = options.status;
    this.error = options.error;
    this.payload = { error: options.error, message: options.message };
    this.body = this.payload;
    this.#retryable = options.retryable ?? false;
  }
  shouldRetry(): boolean {
    return this.#retryable;
  }
}
class XrpcAuthenticationError extends XrpcResponseError {
  wwwAuthenticate = 'Bearer';
  constructor(message = 'authentication required') {
    super({ status: 401, error: 'AuthenticationRequired', message });
  }
}
class XrpcFetchError extends Error {
  error = 'InternalServerError';
  #retryable: boolean;
  constructor(retryable = true, message = 'network failed', cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.#retryable = retryable;
  }
  shouldRetry(): boolean {
    return this.#retryable;
  }
}
class XrpcInvalidResponseError extends Error {
  status: number;
  error = 'InvalidResponse';
  #retryable: boolean;
  constructor(status: number, retryable: boolean) {
    super('invalid response');
    this.status = status;
    this.#retryable = retryable;
  }
  shouldRetry(): boolean {
    return this.#retryable;
  }
}
class XrpcInternalError extends Error {
  error = 'InternalServerError';
  shouldRetry(): boolean {
    return false;
  }
}
class LexValidationError extends Error {
  constructor(message = 'validation failed') {
    super(message);
  }
}
class SpaceRepoVerificationError extends Error {
  constructor(message = 'verification failed') {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Fake Space backend / SDK
// ---------------------------------------------------------------------------

interface CallRecord {
  method: string;
  args: unknown[];
}

interface StoredRecord {
  collection: string;
  rkey: string;
  cid: string;
  value: Record<string, unknown>;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stableCid(collection: string, rkey: string, value: unknown): string {
  const encoded = Buffer.from(JSON.stringify({ collection, rkey, value })).toString('base64url');
  return `bafy${encoded.slice(0, 16)}`;
}

class FakeBackend {
  readonly records = new Map<string, StoredRecord>();
  writers: unknown[] = [];
  pageSize = 2;
  responseShape: 'xrpc' | 'flat' = 'xrpc';
  readonly failures = new Map<string, unknown>();
  readonly calls: CallRecord[] = [];
  readonly sdkCalls: CallRecord[] = [];
  putResponseShape: 'xrpc' | 'flat' = 'xrpc';
  getResponseShape: 'xrpc' | 'flat' = 'xrpc';
  listResponseShape: 'xrpc' | 'flat' = 'xrpc';
  deleteResponseShape: 'xrpc' | 'flat' = 'xrpc';

  private recordKey(spaceUri: string, repo: string, collection: string, rkey: string): string {
    return `${spaceUri}|${repo}|${collection}|${rkey}`;
  }

  seed(
    repo: string,
    collection: string,
    rkey: string,
    value: Record<string, unknown>,
    spaceUri = SPACE_URI
  ): void {
    const key = this.recordKey(spaceUri, repo, collection, rkey);
    this.records.set(key, {
      collection,
      rkey,
      cid: stableCid(collection, rkey, value),
      value: cloneJson(value)
    });
  }

  stored(repo: string, collection: string, rkey: string, spaceUri = SPACE_URI): StoredRecord | undefined {
    return this.records.get(this.recordKey(spaceUri, repo, collection, rkey));
  }

  countForRepo(repo: string): number {
    let count = 0;
    for (const key of this.records.keys()) {
      if (key.includes(`|${repo}|`)) count += 1;
    }
    return count;
  }

  fail(key: string, error: unknown): void {
    this.failures.set(key, error);
  }

  takeFailure(key: string): { error: unknown } | null {
    if (!this.failures.has(key)) return null;
    return { error: this.failures.get(key) };
  }
}

class FakeSpaceClient implements TransportSpaceClientLike {
  readonly uri: string;
  private readonly agent: SpaceAgentLike;
  private readonly backend: FakeBackend;

  constructor(uri: string, agent: SpaceAgentLike, backend: FakeBackend) {
    this.uri = uri;
    this.agent = agent;
    this.backend = backend;
  }

  async *writers(options?: {
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
  }): AsyncIterable<unknown> {
    this.backend.calls.push({ method: 'writers', args: [options] });
    const failure = this.backend.takeFailure('writers');
    if (failure) throw failure.error;
    for (const entry of this.backend.writers) yield cloneJson(entry);
  }

  async listRecords(params: TransportListRecordsParams): Promise<unknown> {
    this.backend.calls.push({ method: 'listRecords', args: [cloneJson(params)] });
    const failure =
      this.backend.takeFailure(`listRecords:${params.repo}:${params.collection}`) ??
      this.backend.takeFailure(`listRecords:${params.repo}`);
    if (failure) throw failure.error;

    const collection = params.collection;
    const entries = [...this.backend.records.entries()]
      .filter(([key, record]) => {
        const [spaceUri, repo, recCollection] = key.split('|');
        return (
          spaceUri === this.uri &&
          repo === params.repo &&
          (collection === undefined || recCollection === collection) &&
          record.collection === recCollection
        );
      })
      .map(([, record]) => record)
      .sort((a, b) =>
        a.collection === b.collection
          ? a.rkey < b.rkey
            ? -1
            : a.rkey > b.rkey
              ? 1
              : 0
          : a.collection < b.collection
            ? -1
            : 1
      );

    let offset = 0;
    if (params.cursor !== undefined) {
      const match = /^c:(\d+)$/.exec(params.cursor);
      if (!match) {
        throw new XrpcResponseError({
          status: 400,
          error: 'InvalidCursor',
          message: 'invalid cursor'
        });
      }
      offset = Number(match[1]);
    }
    const size = params.limit ?? this.backend.pageSize;
    const page = entries.slice(offset, offset + size);
    const nextOffset = offset + page.length;
    const cursor = nextOffset < entries.length ? `c:${nextOffset}` : undefined;
    const body = {
      records: page.map((record) => ({
        collection: record.collection,
        rkey: record.rkey,
        cid: record.cid,
        value: cloneJson(record.value)
      })),
      ...(cursor !== undefined ? { cursor } : {})
    };
    if (this.backend.listResponseShape === 'xrpc') {
      return { status: 200, headers: {}, body };
    }
    return body;
  }

  async getRecord(
    collection: string,
    rkey: string,
    options?: TransportGetRecordOptions
  ): Promise<unknown> {
    const repo = options?.repo ?? this.agent.did;
    this.backend.calls.push({
      method: 'getRecord',
      args: [collection, rkey, cloneJson(options ?? {})]
    });
    const failure =
      this.backend.takeFailure(`getRecord:${repo}:${collection}:${rkey}`) ??
      this.backend.takeFailure(`getRecord:${repo}`);
    if (failure) throw failure.error;

    const record = this.backend.stored(repo, collection, rkey, this.uri);
    if (!record) {
      throw new XrpcResponseError({
        status: 400,
        error: 'RecordNotFound',
        message: 'Record not found'
      });
    }
    const body = {
      uri: `at://${repo}/${collection}/${rkey}`,
      cid: record.cid,
      value: cloneJson(record.value)
    };
    if (this.backend.getResponseShape === 'xrpc') {
      return { status: 200, headers: {}, body };
    }
    return body;
  }

  async putRecord(
    record: Record<string, unknown>,
    rkey: string,
    options?: TransportWriteOptions
  ): Promise<unknown> {
    const collection = String(record.$type);
    const repo = this.agent.did;
    this.backend.calls.push({
      method: 'putRecord',
      args: [cloneJson(record), rkey, cloneJson(options ?? {})]
    });
    const failure =
      this.backend.takeFailure(`putRecord:${repo}:${collection}`) ??
      this.backend.takeFailure(`putRecord:${repo}`);
    if (failure) throw failure.error;

    const value = cloneJson(record);
    const cid = stableCid(collection, rkey, value);
    this.backend.records.set(
      `${this.uri}|${repo}|${collection}|${rkey}`,
      { collection, rkey, cid, value }
    );
    const body = {
      uri: `at://${repo}/${collection}/${rkey}`,
      cid,
      validationStatus: 'valid'
    };
    if (this.backend.putResponseShape === 'xrpc') {
      return { status: 200, headers: {}, body };
    }
    return body;
  }

  async deleteRecord(
    collection: string,
    rkey: string,
    options?: TransportWriteOptions
  ): Promise<unknown> {
    const repo = this.agent.did;
    this.backend.calls.push({
      method: 'deleteRecord',
      args: [collection, rkey, cloneJson(options ?? {})]
    });
    const failure =
      this.backend.takeFailure(`deleteRecord:${repo}:${collection}`) ??
      this.backend.takeFailure(`deleteRecord:${repo}`);
    if (failure) throw failure.error;

    this.backend.records.delete(`${this.uri}|${repo}|${collection}|${rkey}`);
    if (this.backend.deleteResponseShape === 'xrpc') {
      return { status: 200, headers: {}, body: {} };
    }
    return undefined;
  }
}

function createHarness() {
  const backend = new FakeBackend();
  let loadCount = 0;
  let openCount = 0;
  const sdk: SpaceTransportSdkBindings = {
    SpaceClient: {
      openSpace(spaceType, spaceUri, options) {
        openCount += 1;
        backend.sdkCalls.push({
          method: 'openSpace',
          args: [spaceType, spaceUri, options.agent.did]
        });
        return new FakeSpaceClient(spaceUri, options.agent, backend);
      }
    },
    pantrySpaceType: { $spaceType: PANTRY_SPACE_NSID, key: 'tid' }
  };
  const transport = createSpaceTransport({
    loadSdk: async () => {
      loadCount += 1;
      return sdk;
    }
  });
  return {
    backend,
    transport,
    sdk,
    loadCount: () => loadCount,
    openCount: () => openCount
  };
}

async function expectTransportError(
  promise: Promise<unknown> | (() => Promise<unknown>),
  expected: {
    kind: TransportErrorKind;
    code?: string;
    status?: number;
    retryable?: boolean;
  }
): Promise<TransportError> {
  let caught: unknown;
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof TransportError, `expected TransportError, got ${String(caught)}`);
  assert.equal(caught.kind, expected.kind);
  if (expected.code !== undefined) assert.equal(caught.code, expected.code);
  if (expected.status !== undefined) assert.equal(caught.status, expected.status);
  if (expected.retryable !== undefined) assert.equal(caught.retryable, expected.retryable);
  return caught;
}

// ---------------------------------------------------------------------------
// Lazy loading, purity, and no live calls
// ---------------------------------------------------------------------------

test('transport module is pure, lazy, and never calls fetchHandler', async () => {
  assert.equal(TRANSPORT_SOURCE.includes("import('@atproto/lex-space')"), true);
  assert.equal(TRANSPORT_SOURCE.includes("import('@atproto/lex')"), true);
  assert.equal(/\bfrom\s+['"]@atproto\//.test(TRANSPORT_SOURCE), false);
  assert.equal(typeof loadOfficialTransportSdk, 'function');
  assert.equal(ALL_PANTRY_COLLECTIONS.length, 3);
  assert.equal(isPantryCollection(PANTRY_ITEM_NSID), true);
  assert.equal(isPantryCollection(PANTRY_SPACE_NSID), false);

  const { transport, loadCount, openCount, backend } = createHarness();
  assert.equal(loadCount(), 0);
  const agent = makeAgent();
  const result = await transport.listAllRecords(agent, SPACE_URI, {
    collection: PANTRY_ITEM_NSID
  });
  assert.equal(result.records.length, 0);
  assert.equal(loadCount(), 1);
  assert.equal(openCount(), 1);
  // Second operation reuses the loaded SDK and opened SpaceClient.
  await transport.listAllRecords(agent, SPACE_URI, { collection: PANTRY_ITEM_NSID });
  assert.equal(loadCount(), 1);
  assert.equal(openCount(), 1);
  assert.equal(backend.calls.some((call) => call.method === 'writers'), true);
});

test('invalid input is rejected before loading the SDK', async () => {
  const { transport, loadCount } = createHarness();
  const agent = makeAgent();
  await expectTransportError(
    transport.putRecord(agent, SPACE_URI, {
      collection: PANTRY_ITEM_NSID,
      recordKey: 'bad/key',
      record: itemWire()
    }),
    { kind: 'permanent', code: 'InvalidRecordKey' }
  );
  await expectTransportError(
    transport.putRecord(agent, SPACE_URI, {
      collection: PANTRY_MOVEMENT_NSID,
      recordKey: ITEM_KEY_A,
      record: movementWire()
    }),
    { kind: 'permanent', code: 'InvalidRecordKey' }
  );
  await expectTransportError(
    transport.listRecordPage(agent, SPACE_URI, {
      authorDid: MEMBER_A,
      collection: PANTRY_SPACE_NSID as never
    }),
    { kind: 'permanent', code: 'InvalidCollection' }
  );
  assert.equal(loadCount(), 0);
});

// ---------------------------------------------------------------------------
// Writer-set listing and deterministic cross-author pagination
// ---------------------------------------------------------------------------

test('listWriters maps repoWrite/repoRemoved entries with last entry current', async () => {
  const { transport, backend } = createHarness();
  backend.writers = [
    {
      $type: 'com.atproto.space.defs#repoWrite',
      repo: MEMBER_B,
      repoRev: TID_1,
      spaceRev: TID_1,
      data: new Uint8Array([1])
    },
    {
      $type: 'com.atproto.space.defs#repoRemoved',
      repo: MEMBER_C,
      spaceRev: TID_2
    },
    {
      $type: 'com.atproto.space.defs#repoWrite',
      repo: MEMBER_B,
      repoRev: TID_3,
      spaceRev: TID_3
    },
    {
      $type: 'com.atproto.space.defs#repoWrite',
      repo: MEMBER_A,
      repoRev: TID_4,
      spaceRev: TID_4
    },
    { $type: 'com.atproto.space.defs#futureEntry', repo: 'ignored' }
  ];

  const writers = await transport.listWriters(makeAgent(), SPACE_URI);
  assert.deepEqual(
    writers.map((writer) => [writer.did, writer.status, writer.spaceRev]),
    [
      [MEMBER_C, 'removed', TID_2],
      [MEMBER_B, 'active', TID_3],
      [MEMBER_A, 'active', TID_4]
    ]
  );
  const activeB = writers.find((writer) => writer.did === MEMBER_B);
  assert.equal(activeB?.status === 'active' ? activeB.repoRev : undefined, TID_3);
});

test('listAllRecords paginates across writers and orders deterministically by author', async () => {
  const { transport, backend } = createHarness();
  backend.pageSize = 5;
  backend.writers = [
    { $type: 'com.atproto.space.defs#repoWrite', repo: MEMBER_B, repoRev: TID_1, spaceRev: TID_1 },
    { $type: 'com.atproto.space.defs#repoRemoved', repo: MEMBER_C, spaceRev: TID_2 },
    { $type: 'com.atproto.space.defs#repoWrite', repo: MEMBER_A, repoRev: TID_3, spaceRev: TID_3 }
  ];
  backend.seed(MEMBER_B, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire(ITEM_KEY_A, { name: 'B milk' }));
  backend.seed(MEMBER_B, PANTRY_ITEM_NSID, ITEM_KEY_B, itemWire(ITEM_KEY_B, { name: 'B oats' }));
  backend.seed(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire(ITEM_KEY_A, { name: 'A milk' }));
  backend.seed(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_B, itemWire(ITEM_KEY_B, { name: 'A oats' }));
  backend.seed(MEMBER_C, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire(ITEM_KEY_A, { name: 'C removed' }));

  const result = await transport.listAllRecords(makeAgent(), SPACE_URI, {
    collection: PANTRY_ITEM_NSID,
    limit: 1
  });
  assert.equal(result.failures.length, 0);
  assert.equal(result.skipped.length, 0);
  assert.deepEqual(
    result.records.map((record) => [record.authorDid, record.recordKey]),
    [
      [MEMBER_A, ITEM_KEY_B],
      [MEMBER_A, ITEM_KEY_A],
      [MEMBER_B, ITEM_KEY_B],
      [MEMBER_B, ITEM_KEY_A]
    ].sort((a, b) =>
      a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1
    )
  );
  assert.equal((result.records[0].value as { name?: string }).name, 'A oats');
  assert.ok(result.records.every((record) => record.cid?.startsWith('bafy')));

  const listCalls = backend.calls.filter((call) => call.method === 'listRecords');
  assert.equal(listCalls.length, 4, 'two pages per active author and none for removed writer');
  assert.deepEqual(
    listCalls.map((call) => (call.args[0] as TransportListRecordsParams).cursor ?? null),
    [null, 'c:1', null, 'c:1']
  );
  assert.equal(
    listCalls.every((call) => (call.args[0] as TransportListRecordsParams).collection === PANTRY_ITEM_NSID),
    true
  );
});

test('listAllRecords without a collection lists all Pantry collections deterministically', async () => {
  const { transport, backend } = createHarness();
  backend.pageSize = 10;
  backend.writers = [
    { $type: 'com.atproto.space.defs#repoWrite', repo: MEMBER_B, repoRev: TID_1, spaceRev: TID_1 },
    { $type: 'com.atproto.space.defs#repoWrite', repo: MEMBER_A, repoRev: TID_2, spaceRev: TID_2 }
  ];
  backend.seed(MEMBER_B, PANTRY_SHOPPING_PICK_NSID, ITEM_KEY_A, pickWire());
  backend.seed(MEMBER_B, PANTRY_MOVEMENT_NSID, TID_1, movementWire());
  backend.seed(MEMBER_B, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire());
  backend.seed(MEMBER_A, PANTRY_MOVEMENT_NSID, TID_2, movementWire());
  backend.seed(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire());

  const result = await transport.listAllRecords(makeAgent(), SPACE_URI);
  assert.equal(result.failures.length, 0);
  assert.deepEqual(
    result.records.map((record) => [record.authorDid, record.collection, record.recordKey]),
    [
      [MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A],
      [MEMBER_A, PANTRY_MOVEMENT_NSID, TID_2],
      [MEMBER_B, PANTRY_ITEM_NSID, ITEM_KEY_A],
      [MEMBER_B, PANTRY_MOVEMENT_NSID, TID_1],
      [MEMBER_B, PANTRY_SHOPPING_PICK_NSID, ITEM_KEY_A]
    ]
  );
});

test('listRecordPage handles both XrpcResponse.body and flattened typed results', async () => {
  const { transport, backend } = createHarness();
  backend.seed(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire());
  backend.seed(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_B, itemWire(ITEM_KEY_B));

  backend.listResponseShape = 'xrpc';
  const xrpcPage = await transport.listRecordPage(makeAgent(), SPACE_URI, {
    authorDid: MEMBER_A,
    collection: PANTRY_ITEM_NSID,
    limit: 1
  });
  assert.equal(xrpcPage.records.length, 1);
  assert.equal(xrpcPage.cursor, 'c:1');

  backend.listResponseShape = 'flat';
  const nextPage = await transport.listRecordPage(makeAgent(), SPACE_URI, {
    authorDid: MEMBER_A,
    collection: PANTRY_ITEM_NSID,
    limit: 1,
    cursor: xrpcPage.cursor
  });
  assert.equal(xrpcPage.records[0].recordKey, ITEM_KEY_B);
  assert.equal(nextPage.records.length, 1);
  assert.equal(nextPage.records[0].recordKey, ITEM_KEY_A);
  assert.equal(nextPage.cursor, undefined);
});

test('listRecordPage skips malformed, mismatched, and schema-invalid records', async () => {
  const { transport, backend } = createHarness();
  backend.seed(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire());
  backend.seed(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_B, {
    $type: PANTRY_ITEM_NSID,
    itemKey: 'not-an-item-key'
  });
  backend.seed(MEMBER_A, PANTRY_MOVEMENT_NSID, TID_1, movementWire());
  backend.seed(MEMBER_A, PANTRY_MOVEMENT_NSID, TID_2, movementWire());
  backend.writers = [];

  const page = await transport.listRecordPage(makeAgent(), SPACE_URI, {
    authorDid: MEMBER_A,
    collection: PANTRY_ITEM_NSID,
    limit: 10
  });
  assert.deepEqual(page.records.map((record) => record.recordKey), [ITEM_KEY_A]);
  assert.equal(page.skipped.length, 1);
  assert.equal(page.skipped[0].recordKey, ITEM_KEY_B);

  // Typed list result can flag invalid entries with valid:false.
  const typedPage = {
    records: [
      { collection: PANTRY_ITEM_NSID, rkey: ITEM_KEY_A, cid: 'cid1', valid: true, value: itemWire() },
      { collection: PANTRY_ITEM_NSID, rkey: ITEM_KEY_B, cid: 'cid2', valid: false, error: new Error('bad') }
    ]
  };
  const testTransport = createSpaceTransport({
    loadSdk: async () => ({
      SpaceClient: {
        openSpace: () =>
          ({
            uri: SPACE_URI,
            async *writers() {},
            listRecords: async () => typedPage,
            getRecord: async () => ({}),
            putRecord: async () => ({}),
            deleteRecord: async () => ({})
          }) satisfies TransportSpaceClientLike
      },
      pantrySpaceType: {}
    })
  });
  const typedResult = await testTransport.listRecordPage(makeAgent(), SPACE_URI, {
    authorDid: MEMBER_A,
    collection: PANTRY_ITEM_NSID
  });
  assert.equal(typedResult.records.length, 1);
  assert.equal(typedResult.skipped.length, 1);
  assert.match(typedResult.skipped[0].reason, /lexicon validation/i);
});

test('listAllRecords stops on repeated cursor and ignores extra ledger fields', async () => {
  const { transport } = createHarness();
  let calls = 0;
  const repeated = createSpaceTransport({
    loadSdk: async () => ({
      SpaceClient: {
        openSpace: () =>
          ({
            uri: SPACE_URI,
            async *writers() {},
            listRecords: async () => {
              calls += 1;
              return {
                status: 200,
                headers: {},
                body: {
                  records: [
                    {
                      collection: PANTRY_ITEM_NSID,
                      rkey: ITEM_KEY_A,
                      cid: 'cid-a',
                      value: itemWire()
                    }
                  ],
                  cursor: 'stuck'
                }
              };
            },
            getRecord: async () => ({}),
            putRecord: async () => ({}),
            deleteRecord: async () => ({})
          }) satisfies TransportSpaceClientLike
      },
      pantrySpaceType: {}
    })
  });
  const result = await repeated.listAllRecords(makeAgent(), SPACE_URI, {
    authorDid: MEMBER_A,
    collection: PANTRY_ITEM_NSID
  });
  assert.equal(calls, 2, 'stops after the repeated cursor is observed once');
  assert.equal(result.records.length, 1, 'duplicate page records are not appended twice');
  assert.equal(transport !== repeated, true);
});

test('unwraps real SDK XrpcResponse prototype body getter for list, get, and put', async () => {
  const pageBody = {
    records: [
      {
        collection: PANTRY_ITEM_NSID,
        rkey: ITEM_KEY_A,
        cid: 'cid-a',
        value: itemWire()
      }
    ],
    cursor: 'next'
  };
  const getBody = {
    uri: `at://${MEMBER_A}/${PANTRY_ITEM_NSID}/${ITEM_KEY_A}`,
    cid: 'cid-a',
    value: itemWire()
  };
  const putBody = {
    uri: `at://${MEMBER_A}/${PANTRY_ITEM_NSID}/${ITEM_KEY_A}`,
    cid: 'cid-b'
  };
  const makeResponse = (body: unknown) =>
    new XrpcResponse({} as never, 200, new Headers(), {
      encoding: 'application/json',
      body: body as never
    });
  const sample = makeResponse(pageBody);
  assert.equal(Object.hasOwn(sample, 'body'), false);
  assert.equal('body' in sample, true);

  const testTransport = createSpaceTransport({
    loadSdk: async () => ({
      SpaceClient: {
        openSpace: () =>
          ({
            uri: SPACE_URI,
            async *writers() {},
            listRecords: async () => makeResponse(pageBody),
            getRecord: async () => makeResponse(getBody),
            putRecord: async () => makeResponse(putBody),
            deleteRecord: async () => makeResponse(undefined)
          }) satisfies TransportSpaceClientLike
      },
      pantrySpaceType: {}
    })
  });

  const page = await testTransport.listRecordPage(makeAgent(), SPACE_URI, {
    authorDid: MEMBER_A,
    collection: PANTRY_ITEM_NSID
  });
  assert.equal(page.records.length, 1);
  assert.equal(page.records[0].recordKey, ITEM_KEY_A);
  assert.equal(page.cursor, 'next');

  const fetched = await testTransport.getRecord(makeAgent(), SPACE_URI, {
    authorDid: MEMBER_A,
    collection: PANTRY_ITEM_NSID,
    recordKey: ITEM_KEY_A
  });
  assert.ok(fetched);
  assert.equal(fetched.cid, 'cid-a');
  assert.equal(fetched.recordKey, ITEM_KEY_A);

  const put = await testTransport.putRecord(makeAgent(), SPACE_URI, {
    collection: PANTRY_ITEM_NSID,
    recordKey: ITEM_KEY_A,
    record: itemWire()
  });
  assert.deepEqual(put, { uri: putBody.uri, cid: 'cid-b' });
});

// ---------------------------------------------------------------------------
// Fetch, put, delete
// ---------------------------------------------------------------------------

test('getRecord fetches by author/rkey with both response shapes and returns null when absent', async () => {
  const { transport, backend } = createHarness();
  backend.seed(MEMBER_B, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire(ITEM_KEY_A, { name: 'Shared' }));

  backend.getResponseShape = 'xrpc';
  const fetched = await transport.getRecord(makeAgent(), SPACE_URI, {
    authorDid: MEMBER_B,
    collection: PANTRY_ITEM_NSID,
    recordKey: ITEM_KEY_A
  });
  assert.ok(fetched);
  assert.equal(fetched.authorDid, MEMBER_B);
  assert.equal(fetched.recordKey, ITEM_KEY_A);
  assert.equal((fetched.value as { name?: string }).name, 'Shared');
  assert.equal(fetched.uri, `at://${MEMBER_B}/${PANTRY_ITEM_NSID}/${ITEM_KEY_A}`);

  backend.getResponseShape = 'flat';
  const fetchedFlat = await transport.getRecord(makeAgent(), SPACE_URI, {
    authorDid: MEMBER_B,
    collection: PANTRY_ITEM_NSID,
    recordKey: ITEM_KEY_A
  });
  assert.deepEqual(fetchedFlat, fetched);

  const missing = await transport.getRecord(makeAgent(), SPACE_URI, {
    authorDid: MEMBER_B,
    collection: PANTRY_ITEM_NSID,
    recordKey: ITEM_KEY_B
  });
  assert.equal(missing, null);
});

test('getRecord rejects malformed records with a permanent error', async () => {
  const { transport } = createHarness();
  const bad = createSpaceTransport({
    loadSdk: async () => ({
      SpaceClient: {
        openSpace: () =>
          ({
            uri: SPACE_URI,
            async *writers() {},
            listRecords: async () => ({}),
            getRecord: async () => ({
              status: 200,
              headers: {},
              body: {
                uri: 'at://x',
                cid: 'cid',
                value: { $type: PANTRY_ITEM_NSID, itemKey: 'not-an-item-key' }
              }
            }),
            putRecord: async () => ({}),
            deleteRecord: async () => ({})
          }) satisfies TransportSpaceClientLike
      },
      pantrySpaceType: {}
    })
  });
  assert.notEqual(transport, bad);
  await expectTransportError(
    bad.getRecord(makeAgent(), SPACE_URI, {
      authorDid: MEMBER_A,
      collection: PANTRY_ITEM_NSID,
      recordKey: ITEM_KEY_A
    }),
    { kind: 'permanent', code: 'InvalidRecord' }
  );
});

test('putRecord converts domain records to wire, uses explicit rkey, and is idempotent', async () => {
  const { transport, backend } = createHarness();
  const agent = makeAgent(MEMBER_A);
  const domainItem = {
    itemKey: ITEM_KEY_A,
    name: 'Oats',
    brand: 'Mill',
    size: '500g',
    image: '',
    lowThreshold: 2,
    nameEdited: true,
    updatedAt: 1234,
    authorDid: MEMBER_A,
    recordKey: ITEM_KEY_A
  };

  backend.putResponseShape = 'xrpc';
  const first = await transport.putRecord(agent, SPACE_URI, {
    collection: PANTRY_ITEM_NSID,
    recordKey: ITEM_KEY_A,
    record: domainItem
  });
  assert.ok(first.uri.endsWith(`/${PANTRY_ITEM_NSID}/${ITEM_KEY_A}`));
  assert.ok(first.cid.startsWith('bafy'));
  const stored = backend.stored(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A);
  assert.ok(stored);
  assert.equal(stored.value.$type, PANTRY_ITEM_NSID);
  assert.equal(stored.value.name, 'Oats');
  assert.equal('authorDid' in stored.value, false);
  assert.equal('recordKey' in stored.value, false);

  // Repeated put with the same stored rkey and payload overwrites idempotently.
  backend.putResponseShape = 'flat';
  const second = await transport.putRecord(agent, SPACE_URI, {
    collection: PANTRY_ITEM_NSID,
    recordKey: ITEM_KEY_A,
    record: domainItem
  });
  assert.deepEqual(second, first);
  assert.equal(backend.countForRepo(MEMBER_A), 1);
  const putCalls = backend.calls.filter((call) => call.method === 'putRecord');
  assert.equal(putCalls.length, 2);
  assert.deepEqual(
    putCalls.map((call) => call.args[1]),
    [ITEM_KEY_A, ITEM_KEY_A]
  );
  assert.deepEqual(putCalls[0].args[0], putCalls[1].args[0]);

  // Movement writes require a TID rkey; shopping picks use any valid key.
  const movement = {
    itemKey: ITEM_KEY_A,
    itemName: 'Oats',
    delta: -1,
    timestamp: 2000,
    source: 'use' as never,
    authorDid: MEMBER_A,
    recordKey: TID_1
  };
  await expectTransportError(
    transport.putRecord(agent, SPACE_URI, {
      collection: PANTRY_MOVEMENT_NSID,
      recordKey: ITEM_KEY_A,
      record: { ...movement, source: 'manual' }
    }),
    { kind: 'permanent', code: 'InvalidRecordKey' }
  );
  await transport.putRecord(agent, SPACE_URI, {
    collection: PANTRY_MOVEMENT_NSID,
    recordKey: TID_1,
    record: { ...movement, source: 'manual' }
  });
  assert.equal(
    backend.stored(MEMBER_A, PANTRY_MOVEMENT_NSID, TID_1)?.value.source,
    'manual'
  );

  const pick = {
    itemKey: ITEM_KEY_B,
    selected: true,
    timestamp: 3000,
    authorDid: MEMBER_A,
    recordKey: ITEM_KEY_B
  };
  await transport.putRecord(agent, SPACE_URI, {
    collection: PANTRY_SHOPPING_PICK_NSID,
    recordKey: ITEM_KEY_B,
    record: pick
  });
  const storedPick = backend.stored(MEMBER_A, PANTRY_SHOPPING_PICK_NSID, ITEM_KEY_B);
  assert.equal(storedPick?.value.$type, PANTRY_SHOPPING_PICK_NSID);
  assert.equal(storedPick?.value.selected, true);
});

test('putRecord accepts wire records, validates collection matching, and rejects invalid keys', async () => {
  const { transport, backend } = createHarness();
  const agent = makeAgent();

  const result = await transport.putRecord(agent, SPACE_URI, {
    collection: PANTRY_ITEM_NSID,
    recordKey: ITEM_KEY_A,
    record: itemWire()
  });
  assert.ok(result.cid);
  assert.equal(backend.stored(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A)?.value.name, 'Milk');

  await expectTransportError(
    transport.putRecord(agent, SPACE_URI, {
      collection: PANTRY_ITEM_NSID,
      recordKey: ITEM_KEY_A,
      record: { ...itemWire(), $type: PANTRY_SHOPPING_PICK_NSID }
    }),
    { kind: 'permanent', code: 'InvalidRequest' }
  );
  await expectTransportError(
    transport.putRecord(agent, SPACE_URI, {
      collection: PANTRY_ITEM_NSID,
      recordKey: ITEM_KEY_A,
      record: movementWire()
    }),
    { kind: 'permanent', code: 'InvalidRequest' }
  );
  await expectTransportError(
    transport.putRecord(agent, SPACE_URI, {
      collection: PANTRY_ITEM_NSID,
      recordKey: '__proto__',
      record: itemWire()
    }),
    { kind: 'permanent', code: 'InvalidRecordKey' }
  );
  await expectTransportError(
    transport.putRecord(agent, SPACE_URI, {
      collection: PANTRY_ITEM_NSID,
      recordKey: 'a'.repeat(513),
      record: itemWire()
    }),
    { kind: 'permanent', code: 'InvalidRecordKey' }
  );
});

test('putRecord and deleteRecord reject malformed SDK responses/use explicit keys', async () => {
  const { transport, backend } = createHarness();
  const agent = makeAgent();
  backend.seed(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire());
  backend.seed(MEMBER_A, PANTRY_MOVEMENT_NSID, TID_1, movementWire());

  await transport.deleteRecord(agent, SPACE_URI, {
    collection: PANTRY_ITEM_NSID,
    recordKey: ITEM_KEY_A
  });
  assert.equal(backend.stored(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A), undefined);
  // Deleting again (already absent) is a no-op.
  await transport.deleteRecord(agent, SPACE_URI, {
    collection: PANTRY_ITEM_NSID,
    recordKey: ITEM_KEY_A
  });
  await expectTransportError(
    transport.deleteRecord(agent, SPACE_URI, {
      collection: PANTRY_MOVEMENT_NSID,
      recordKey: ITEM_KEY_A
    }),
    { kind: 'permanent', code: 'InvalidRecordKey' }
  );
  await transport.deleteRecord(agent, SPACE_URI, {
    collection: PANTRY_MOVEMENT_NSID,
    recordKey: TID_1
  });
  assert.equal(backend.stored(MEMBER_A, PANTRY_MOVEMENT_NSID, TID_1), undefined);

  backend.deleteResponseShape = 'flat';
  await transport.deleteRecord(agent, SPACE_URI, {
    collection: PANTRY_MOVEMENT_NSID,
    recordKey: TID_1
  });

  const badPut = createSpaceTransport({
    loadSdk: async () => ({
      SpaceClient: {
        openSpace: () =>
          ({
            uri: SPACE_URI,
            async *writers() {},
            listRecords: async () => ({}),
            getRecord: async () => ({}),
            putRecord: async () => ({ status: 200, headers: {}, body: { uri: 'at://x' } }),
            deleteRecord: async () => ({})
          }) satisfies TransportSpaceClientLike
      },
      pantrySpaceType: {}
    })
  });
  assert.notEqual(transport, badPut);
  await expectTransportError(
    badPut.putRecord(agent, SPACE_URI, {
      collection: PANTRY_ITEM_NSID,
      recordKey: ITEM_KEY_A,
      record: itemWire()
    }),
    { kind: 'permanent', code: 'InvalidResponse' }
  );
});

// ---------------------------------------------------------------------------
// Shared TID/rkey validation helpers
// ---------------------------------------------------------------------------

test('TID/rkey helpers accept generated TIDs and item keys, and reject invalid keys', async () => {
  const tid = nextTid(1_700_000_000_000, 42);
  assert.equal(isValidTid(tid), true);
  assert.equal(isValidRecordKey(tid), true);
  const second = nextTid(1_700_000_000_000, 42, tid);
  assert.equal(second > tid, true);
  assert.equal(isValidTid(second), true);

  const manualKey = createManualItemKey();
  assert.equal(isValidRecordKey(manualKey), true);
  assert.equal(isValidRecordKey(ITEM_KEY_A), true);
  assert.equal(isValidRecordKey('bad/key'), false);
  assert.equal(isValidRecordKey('.'), false);
  assert.equal(isValidRecordKey('..'), false);
  assert.equal(isValidRecordKey('__proto__'), false);
  assert.equal(isValidRecordKey(''), false);
  assertRecordKey(manualKey);

  const { transport, backend } = createHarness();
  const agent = makeAgent();
  await transport.putRecord(agent, SPACE_URI, {
    collection: PANTRY_MOVEMENT_NSID,
    recordKey: tid,
    record: movementWire(ITEM_KEY_A, { source: 'manual' })
  });
  assert.ok(backend.stored(MEMBER_A, PANTRY_MOVEMENT_NSID, tid));
  await transport.putRecord(agent, SPACE_URI, {
    collection: PANTRY_ITEM_NSID,
    recordKey: manualKey,
    record: itemWire(manualKey)
  });
  assert.ok(backend.stored(MEMBER_A, PANTRY_ITEM_NSID, manualKey));
});

// ---------------------------------------------------------------------------
// Error classification and partial failures
// ---------------------------------------------------------------------------

test('normalizeTransportError maps SDK, OAuth, fetch, XRPC, and validation errors', () => {
  const cases: Array<{
    name: string;
    error: unknown;
    expected: {
      kind: TransportErrorKind;
      code?: string;
      status?: number;
      retryable?: boolean;
    };
  }> = [
    {
      name: 'TokenRefreshError',
      error: new TokenRefreshError(),
      expected: { kind: 'auth', retryable: false }
    },
    {
      name: 'TokenRevokedError',
      error: new TokenRevokedError(),
      expected: { kind: 'auth', retryable: false }
    },
    {
      name: 'TokenInvalidError',
      error: new TokenInvalidError(),
      expected: { kind: 'auth', retryable: false }
    },
    {
      name: 'OAuthResponseError 429',
      error: new OAuthResponseError(429, 'RateLimitExceeded'),
      expected: { kind: 'rate-limit', code: 'RateLimitExceeded', status: 429, retryable: true }
    },
    {
      name: 'OAuthResponseError 503',
      error: new OAuthResponseError(503, 'temporarily_unavailable'),
      expected: { kind: 'transient', status: 503, retryable: true }
    },
    {
      name: 'OAuthResponseError invalid_grant',
      error: new OAuthResponseError(400, 'invalid_grant'),
      expected: { kind: 'auth', code: 'invalid_grant', retryable: false }
    },
    {
      name: 'OAuthResponseError invalid_scope',
      error: new OAuthResponseError(400, 'invalid_scope'),
      expected: { kind: 'permanent', code: 'invalid_scope', retryable: false }
    },
    {
      name: 'FetchError',
      error: new FetchError('network down'),
      expected: { kind: 'transient', retryable: true }
    },
    {
      name: 'FetchRequestError',
      error: new FetchRequestError('request failed'),
      expected: { kind: 'transient', retryable: true }
    },
    {
      name: 'FetchResponseError',
      error: new FetchResponseError('response failed'),
      expected: { kind: 'transient', retryable: true }
    },
    {
      name: 'XrpcAuthenticationError 401',
      error: new XrpcAuthenticationError(),
      expected: { kind: 'auth', code: 'AuthenticationRequired', status: 401, retryable: false }
    },
    {
      name: 'XrpcResponseError 429',
      error: new XrpcResponseError({ status: 429, error: 'RateLimitExceeded', retryable: true }),
      expected: { kind: 'rate-limit', code: 'RateLimitExceeded', status: 429, retryable: true }
    },
    {
      name: 'XrpcResponseError 500',
      error: new XrpcResponseError({ status: 500, error: 'InternalServerError', retryable: true }),
      expected: { kind: 'transient', code: 'InternalServerError', status: 500, retryable: true }
    },
    {
      name: 'XrpcResponseError RecordAlreadyExists',
      error: new XrpcResponseError({ status: 400, error: 'RecordAlreadyExists' }),
      expected: { kind: 'conflict', code: 'RecordAlreadyExists', retryable: false }
    },
    {
      name: 'XrpcResponseError 409',
      error: new XrpcResponseError({ status: 409, error: 'Conflict' }),
      expected: { kind: 'conflict', status: 409, retryable: false }
    },
    {
      name: 'XrpcResponseError RecordNotFound',
      error: new XrpcResponseError({ status: 400, error: 'RecordNotFound' }),
      expected: { kind: 'permanent', code: 'RecordNotFound', retryable: false }
    },
    {
      name: 'XrpcResponseError SpaceNotFound',
      error: new XrpcResponseError({ status: 400, error: 'SpaceNotFound' }),
      expected: { kind: 'permanent', code: 'SpaceNotFound', retryable: false }
    },
    {
      name: 'XrpcResponseError SpaceDeleted',
      error: new XrpcResponseError({ status: 400, error: 'SpaceDeleted' }),
      expected: { kind: 'permanent', code: 'SpaceDeleted', retryable: false }
    },
    {
      name: 'XrpcFetchError retryable',
      error: new XrpcFetchError(true),
      expected: { kind: 'transient', retryable: true }
    },
    {
      name: 'XrpcFetchError permanent',
      error: new XrpcFetchError(false),
      expected: { kind: 'permanent', retryable: false }
    },
    {
      name: 'XrpcFetchError wrapping TokenRefreshError',
      error: new XrpcFetchError(true, 'network failed', new TokenRefreshError()),
      expected: { kind: 'auth', code: 'TokenRefreshError', retryable: false }
    },
    {
      name: 'XrpcFetchError wrapping TokenRevokedError',
      error: new XrpcFetchError(true, 'network failed', new TokenRevokedError()),
      expected: { kind: 'auth', code: 'TokenRevokedError', retryable: false }
    },
    {
      name: 'XrpcFetchError wrapping OAuth invalid_grant',
      error: new XrpcFetchError(true, 'network failed', new OAuthResponseError(400, 'invalid_grant')),
      expected: { kind: 'auth', code: 'invalid_grant', status: 400, retryable: false }
    },
    {
      name: 'XrpcFetchError wrapping AbortError',
      error: new XrpcFetchError(
        true,
        'network failed',
        Object.assign(new Error('aborted'), { name: 'AbortError' })
      ),
      expected: { kind: 'transient', code: 'aborted', retryable: false }
    },
    {
      name: 'XrpcInvalidResponseError 502',
      error: new XrpcInvalidResponseError(502, true),
      expected: { kind: 'transient', status: 502, retryable: true }
    },
    {
      name: 'XrpcInvalidResponseError 200',
      error: new XrpcInvalidResponseError(200, false),
      expected: { kind: 'permanent', status: 200, retryable: false }
    },
    {
      name: 'XrpcInternalError',
      error: new XrpcInternalError('internal'),
      expected: { kind: 'permanent', code: 'InternalServerError', retryable: false }
    },
    {
      name: 'LexValidationError',
      error: new LexValidationError(),
      expected: { kind: 'permanent', code: 'LexValidationError', retryable: false }
    },
    {
      name: 'SpaceRepoVerificationError',
      error: new SpaceRepoVerificationError(),
      expected: { kind: 'permanent', retryable: false }
    },
    {
      name: 'AbortError',
      error: Object.assign(new Error('aborted'), { name: 'AbortError' }),
      expected: { kind: 'transient', code: 'aborted', retryable: false }
    },
    {
      name: 'TypeError',
      error: new TypeError('bad schema'),
      expected: { kind: 'permanent', code: 'InvalidRequest', retryable: false }
    },
    {
      name: 'unknown',
      error: new Error('mystery'),
      expected: { kind: 'permanent', retryable: false }
    }
  ];

  for (const testCase of cases) {
    const normalized = normalizeTransportError(testCase.error);
    assert.ok(isTransportError(normalized), `${testCase.name} did not classify`);
    assert.equal(normalized.kind, testCase.expected.kind, testCase.name);
    if (testCase.expected.code !== undefined) {
      assert.equal(normalized.code, testCase.expected.code, testCase.name);
    }
    if (testCase.expected.status !== undefined) {
      assert.equal(normalized.status, testCase.expected.status, testCase.name);
    }
    if (testCase.expected.retryable !== undefined) {
      assert.equal(normalized.retryable, testCase.expected.retryable, testCase.name);
    }
  }
  // Already-classified errors pass through unchanged.
  const existing = new TransportError({ kind: 'conflict', code: 'RecordAlreadyExists', message: 'exists' });
  assert.equal(normalizeTransportError(existing), existing);
});

test('listAllRecords returns partial results with classified per-author failures', async () => {
  const { transport, backend } = createHarness();
  backend.pageSize = 10;
  backend.writers = [
    { $type: 'com.atproto.space.defs#repoWrite', repo: MEMBER_A, repoRev: TID_1, spaceRev: TID_1 },
    { $type: 'com.atproto.space.defs#repoWrite', repo: MEMBER_B, repoRev: TID_2, spaceRev: TID_2 }
  ];
  backend.seed(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire());
  backend.seed(MEMBER_B, PANTRY_ITEM_NSID, ITEM_KEY_B, itemWire(ITEM_KEY_B));
  backend.fail(`listRecords:${MEMBER_B}:${PANTRY_ITEM_NSID}`, new XrpcFetchError(true));

  const result = await transport.listAllRecords(makeAgent(), SPACE_URI, {
    collection: PANTRY_ITEM_NSID
  });
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].authorDid, MEMBER_A);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].authorDid, MEMBER_B);
  assert.equal(result.failures[0].collection, PANTRY_ITEM_NSID);
  assert.ok(result.failures[0].error instanceof TransportError);
  assert.equal(result.failures[0].error.kind, 'transient');
  assert.equal(result.failures[0].error.retryable, true);
});

test('listAllRecords aborts on auth or rate-limit failures; methods classify SDK errors', async () => {
  const { transport, backend } = createHarness();
  backend.writers = [
    { $type: 'com.atproto.space.defs#repoWrite', repo: MEMBER_A, repoRev: TID_1, spaceRev: TID_1 },
    { $type: 'com.atproto.space.defs#repoWrite', repo: MEMBER_B, repoRev: TID_2, spaceRev: TID_2 }
  ];
  backend.seed(MEMBER_A, PANTRY_ITEM_NSID, ITEM_KEY_A, itemWire());
  backend.seed(MEMBER_B, PANTRY_ITEM_NSID, ITEM_KEY_B, itemWire(ITEM_KEY_B));

  backend.fail(`listRecords:${MEMBER_A}:${PANTRY_ITEM_NSID}`, new XrpcAuthenticationError());
  await expectTransportError(
    transport.listAllRecords(makeAgent(), SPACE_URI, { collection: PANTRY_ITEM_NSID }),
    { kind: 'auth', status: 401, retryable: false }
  );

  backend.failures.clear();
  backend.fail(`listRecords:${MEMBER_A}:${PANTRY_ITEM_NSID}`, new XrpcResponseError({
    status: 429,
    error: 'RateLimitExceeded',
    retryable: true
  }));
  await expectTransportError(
    transport.listAllRecords(makeAgent(), SPACE_URI, { collection: PANTRY_ITEM_NSID }),
    { kind: 'rate-limit', status: 429, retryable: true }
  );

  backend.failures.clear();
  backend.fail('writers', new XrpcFetchError(true));
  await expectTransportError(transport.listWriters(makeAgent(), SPACE_URI), {
    kind: 'transient',
    retryable: true
  });
  backend.failures.clear();

  backend.fail(
    `listRecords:${MEMBER_A}:${PANTRY_ITEM_NSID}`,
    new XrpcFetchError(true, 'network failed', new TokenRefreshError())
  );
  await expectTransportError(
    transport.listAllRecords(makeAgent(), SPACE_URI, { collection: PANTRY_ITEM_NSID }),
    { kind: 'auth', code: 'TokenRefreshError', retryable: false }
  );

  backend.failures.clear();
  backend.fail(
    `listRecords:${MEMBER_A}:${PANTRY_ITEM_NSID}`,
    new XrpcFetchError(
      true,
      'network failed',
      Object.assign(new Error('aborted'), { name: 'AbortError' })
    )
  );
  await expectTransportError(
    transport.listAllRecords(makeAgent(), SPACE_URI, { collection: PANTRY_ITEM_NSID }),
    { kind: 'transient', code: 'aborted', retryable: false }
  );
  backend.failures.clear();

  backend.fail(
    `putRecord:${MEMBER_A}:${PANTRY_ITEM_NSID}`,
    new XrpcResponseError({ status: 400, error: 'SpaceNotFound' })
  );
  await expectTransportError(
    transport.putRecord(makeAgent(), SPACE_URI, {
      collection: PANTRY_ITEM_NSID,
      recordKey: ITEM_KEY_A,
      record: itemWire()
    }),
    { kind: 'permanent', code: 'SpaceNotFound' }
  );
  backend.failures.clear();

  backend.fail(
    `deleteRecord:${MEMBER_A}:${PANTRY_ITEM_NSID}`,
    new XrpcResponseError({ status: 429, error: 'RateLimitExceeded', retryable: true })
  );
  await expectTransportError(
    transport.deleteRecord(makeAgent(), SPACE_URI, {
      collection: PANTRY_ITEM_NSID,
      recordKey: ITEM_KEY_A
    }),
    { kind: 'rate-limit', code: 'RateLimitExceeded', retryable: true }
  );
  backend.failures.clear();

  backend.fail(
    `getRecord:${MEMBER_B}:${PANTRY_ITEM_NSID}:${ITEM_KEY_B}`,
    new TokenRevokedError()
  );
  await expectTransportError(
    transport.getRecord(makeAgent(), SPACE_URI, {
      authorDid: MEMBER_B,
      collection: PANTRY_ITEM_NSID,
      recordKey: ITEM_KEY_B
    }),
    { kind: 'auth', retryable: false }
  );
});

test('transport validates agents, Space URIs, and aborted listings', async () => {
  const { transport } = createHarness();
  await expectTransportError(
    transport.listWriters({ did: MEMBER_A, fetchHandler: undefined } as never, SPACE_URI),
    { kind: 'auth', code: 'unauthenticated' }
  );
  await expectTransportError(transport.listWriters(makeAgent(), 'not-a-space'), {
    kind: 'permanent',
    code: 'InvalidSpaceUri'
  });

  const controller = new AbortController();
  controller.abort();
  await expectTransportError(
    transport.listAllRecords(makeAgent(), SPACE_URI, {
      authorDid: MEMBER_A,
      collection: PANTRY_ITEM_NSID,
      signal: controller.signal
    }),
    { kind: 'transient', code: 'aborted', retryable: false }
  );
});

test('listing supports per-author explicit scope and valid page options types', async () => {
  const { transport, backend } = createHarness();
  backend.seed(MEMBER_A, PANTRY_MOVEMENT_NSID, TID_1, movementWire());
  backend.seed(MEMBER_B, PANTRY_MOVEMENT_NSID, TID_2, movementWire());
  backend.writers = [
    { $type: 'com.atproto.space.defs#repoWrite', repo: MEMBER_A, repoRev: TID_1, spaceRev: TID_1 }
  ];

  const pageOptions: ListTransportPageOptions = {
    authorDid: MEMBER_B,
    collection: PANTRY_MOVEMENT_NSID
  };
  const page = await transport.listRecordPage(makeAgent(), SPACE_URI, pageOptions);
  assert.equal(page.records.length, 1);
  assert.equal(page.records[0].recordKey, TID_2);

  const listOptions: ListTransportRecordsOptions = {
    authorDid: MEMBER_B,
    collection: PANTRY_MOVEMENT_NSID
  };
  const result = await transport.listAllRecords(makeAgent(), SPACE_URI, listOptions);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].recordKey, TID_2);
  // No writers() call was needed for an explicit author.
  assert.equal(backend.calls.some((call) => call.method === 'writers'), false);

  const record: TransportRecord | undefined = result.records[0];
  assert.ok(record);
});
