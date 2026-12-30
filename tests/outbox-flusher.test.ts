import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { InMemoryKeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import { cacheKey, type SyncScope } from '../src/lib/sync/namespaces.ts';
import { Outbox, type OutboxEntry } from '../src/lib/sync/outbox.ts';
import { createOutboxFlusher } from '../src/lib/sync/outboxFlusher.ts';
import {
  AuthError,
  type AuthCallbackResult,
  type AuthInitResult,
  type AuthSessionProfile,
  type AuthSessionService
} from '../src/lib/atproto/oauth.ts';
import {
  TransportError,
  type DeleteTransportRecordInput,
  type PutTransportRecordInput,
  type PutTransportRecordResult,
  type SpaceAgentLike,
  type SpaceTransport
} from '../src/lib/atproto/transport.ts';
import { barcodeItemKey } from '../src/lib/shared/keys.ts';
import { PANTRY_RECORD_COLLECTIONS } from '../src/lib/shared/records.ts';

const ALICE_DID = 'did:plc:alice';
const BOB_DID = 'did:plc:bob';
const SPACE_URI = 'at:space/did:plc:alice/xyz.grrrck.pantry.space/household';
const SCOPE: SyncScope = { profile: 'prod', accountDid: ALICE_DID, spaceUri: SPACE_URI };
const OATS_KEY = barcodeItemKey('4006381333931')!;

function fixedRandom(byte = 1) {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

function itemRecord(name = 'Oats', updatedAt = 1_700_000_000_000) {
  return {
    $type: PANTRY_RECORD_COLLECTIONS.item,
    itemKey: OATS_KEY,
    name,
    updatedAt
  };
}

function movementRecord(delta = 2, timestamp = 1_700_000_000_000) {
  return {
    $type: PANTRY_RECORD_COLLECTIONS.movement,
    itemKey: OATS_KEY,
    itemName: 'Oats',
    delta,
    timestamp,
    source: 'scan' as const
  };
}

function pickRecord(selected = true, timestamp = 1_700_000_000_000) {
  return {
    $type: PANTRY_RECORD_COLLECTIONS.shoppingPick,
    itemKey: OATS_KEY,
    selected,
    timestamp
  };
}

function profileFor(did = ALICE_DID): AuthSessionProfile {
  return {
    did,
    sub: did,
    issuer: 'https://bsky.social',
    audience: 'https://pds.example',
    scope: 'atproto',
    hasPantryScope: true,
    expiresAt: null,
    expired: false
  };
}

type TransportCall =
  | {
      op: 'put';
      agentDid: string;
      spaceUri: string;
      input: PutTransportRecordInput;
    }
  | {
      op: 'delete';
      agentDid: string;
      spaceUri: string;
      input: DeleteTransportRecordInput;
    };

type TransportHandler = (call: TransportCall, index: number) => Promise<void> | void;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeTransport {
  readonly calls: TransportCall[] = [];
  active = 0;
  maxActive = 0;
  handler: TransportHandler = () => undefined;

  private async run(call: TransportCall): Promise<void> {
    const index = this.calls.length;
    this.calls.push(call);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await this.handler(call, index);
    } finally {
      this.active -= 1;
    }
  }

  readonly transport: SpaceTransport = {
    putRecord: async (agent, spaceUri, input) => {
      await this.run({ op: 'put', agentDid: agent.did, spaceUri, input });
      return { uri: `at://${agent.did}/${input.collection}/${input.recordKey}`, cid: 'bafyfake' } satisfies PutTransportRecordResult;
    },
    deleteRecord: async (agent, spaceUri, input) => {
      await this.run({ op: 'delete', agentDid: agent.did, spaceUri, input });
    },
    listWriters: async () => {
      throw new Error('FakeTransport does not implement listWriters');
    },
    listRecordPage: async () => {
      throw new Error('FakeTransport does not implement listRecordPage');
    },
    listAllRecords: async () => {
      throw new Error('FakeTransport does not implement listAllRecords');
    },
    getRecord: async () => {
      throw new Error('FakeTransport does not implement getRecord');
    }
  };
}

class FakeAuth implements AuthSessionService {
  activeDid: string | null;
  refreshCalls = 0;
  fetchCalls = 0;
  refreshImpl: () => Promise<AuthSessionProfile | null>;

  constructor(activeDid: string | null = ALICE_DID) {
    this.activeDid = activeDid;
    this.refreshImpl = async () => {
      this.activeDid = ALICE_DID;
      return profileFor(ALICE_DID);
    };
  }

  async initialize(): Promise<AuthInitResult> {
    throw new Error('FakeAuth does not implement initialize');
  }

  async handleCallback(): Promise<AuthCallbackResult> {
    throw new Error('FakeAuth does not implement handleCallback');
  }

  async restore(did: string): Promise<AuthSessionProfile> {
    this.activeDid = did;
    return profileFor(did);
  }

  async signIn(): Promise<never> {
    throw new Error('FakeAuth does not implement signIn');
  }

  async getSessionProfile(): Promise<AuthSessionProfile | null> {
    if (!this.activeDid) return null;
    return profileFor(this.activeDid);
  }

  async refreshSession(): Promise<AuthSessionProfile | null> {
    this.refreshCalls += 1;
    return this.refreshImpl();
  }

  async fetch(): Promise<Response> {
    this.fetchCalls += 1;
    throw new Error('FakeTransport should not call fetch');
  }

  async signOut(): Promise<void> {
    this.activeDid = null;
  }
}

function createHarness(options: {
  now?: () => number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  activeDid?: string | null;
  getAgent?: (auth: AuthSessionService) => SpaceAgentLike | null | Promise<SpaceAgentLike | null>;
} = {}) {
  const store = new InMemoryKeyValueStore();
  let clock = 1_700_000_000_000;
  const now = options.now ?? (() => clock);
  const outbox = new Outbox({
    store,
    now,
    random: fixedRandom(5),
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.baseDelayMs !== undefined ? { baseDelayMs: options.baseDelayMs } : {}),
    ...(options.maxDelayMs !== undefined ? { maxDelayMs: options.maxDelayMs } : {}),
    inFlightLeaseMs: 1_000
  });
  const fakeTransport = new FakeTransport();
  const auth = new FakeAuth(options.activeDid === undefined ? ALICE_DID : options.activeDid);
  const flusher = createOutboxFlusher({
    scope: SCOPE,
    outbox,
    transport: fakeTransport.transport,
    auth,
    ...(options.getAgent ? { getAgent: options.getAgent } : {})
  });
  return {
    store,
    outbox,
    transport: fakeTransport,
    auth,
    flusher,
    now,
    advance(ms: number) {
      clock += ms;
    },
    setClock(value: number) {
      clock = value;
    }
  };
}

async function enqueueAll(outbox: Outbox, now: () => number): Promise<OutboxEntry[]> {
  const entries: OutboxEntry[] = [];
  entries.push(
    await outbox.enqueue(SCOPE, {
      operation: 'put',
      collection: PANTRY_RECORD_COLLECTIONS.item,
      recordKey: OATS_KEY,
      record: itemRecord('Oats', now())
    })
  );
  entries.push(
    await outbox.enqueue(SCOPE, {
      operation: 'put',
      collection: PANTRY_RECORD_COLLECTIONS.movement,
      record: movementRecord(2, now() + 1)
    })
  );
  entries.push(
    await outbox.enqueue(SCOPE, {
      operation: 'delete',
      collection: PANTRY_RECORD_COLLECTIONS.shoppingPick,
      recordKey: OATS_KEY
    })
  );
  return entries;
}

test('flushes ready entries in deterministic enqueue order and acks each success', async () => {
  const harness = createHarness();
  const entries = await enqueueAll(harness.outbox, harness.now);
  assert.equal(entries.length, 3);

  const result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 3, failed: 0, stopped: null });
  assert.equal(harness.transport.maxActive, 1, 'entries are flushed sequentially, never in parallel');
  assert.deepEqual(
    harness.transport.calls.map((call) => ({
      op: call.op,
      collection: call.input.collection,
      recordKey: call.input.recordKey
    })),
    entries.map((entry) => ({
      op: entry.operation,
      collection: entry.collection,
      recordKey: entry.recordKey
    }))
  );
  assert.ok(harness.transport.calls.every((call) => call.agentDid === ALICE_DID));
  assert.ok(harness.transport.calls.every((call) => call.spaceUri === SPACE_URI));
  const putCall = harness.transport.calls[0]!;
  assert.equal(putCall.op, 'put');
  if (putCall.op !== 'put') assert.fail('expected a put call');
  assert.equal(putCall.input.recordKey, OATS_KEY);
  assert.deepEqual(putCall.input.record, entries[0]!.operation === 'put' ? entries[0]!.record : undefined);
  const deleteCall = harness.transport.calls[2]!;
  assert.equal(deleteCall.op, 'delete');
  assert.deepEqual(await harness.outbox.list(SCOPE), []);
});

test('retrying a put resends the same stored rkey and record idempotently', async () => {
  const harness = createHarness({ baseDelayMs: 100, maxDelayMs: 400, maxAttempts: 3 });
  const entry = await harness.outbox.enqueue(SCOPE, {
    operation: 'put',
    collection: PANTRY_RECORD_COLLECTIONS.movement,
    record: movementRecord(3, harness.now())
  });
  assert.equal(entry.operation, 'put');
  if (entry.operation !== 'put') assert.fail('expected put entry');

  harness.transport.handler = (_call, index) => {
    if (index === 0) {
      throw new TransportError({
        kind: 'transient',
        code: 'FetchError',
        retryable: true,
        message: 'offline'
      });
    }
  };

  const first = await harness.flusher.flush();
  assert.deepEqual(first, { acked: 0, failed: 1, stopped: 'transient' });
  const failed = await harness.outbox.get(SCOPE, entry.id);
  assert.ok(failed);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.recordKey, entry.recordKey);
  assert.equal(failed.lastError, 'offline');
  assert.equal(failed.nextAttemptAt, harness.now() + 100);
  assert.deepEqual(await harness.outbox.listReady(SCOPE), [], 'backoff prevents a hot retry');

  harness.advance(99);
  const early = await harness.flusher.flush();
  assert.deepEqual(early, { acked: 0, failed: 0, stopped: null });
  assert.equal(harness.transport.calls.length, 1, 'not ready before nextAttemptAt');

  harness.setClock(failed.nextAttemptAt!);
  const second = await harness.flusher.flush();
  assert.deepEqual(second, { acked: 1, failed: 0, stopped: null });
  assert.equal(harness.transport.calls.length, 2);
  const firstCall = harness.transport.calls[0]!;
  const secondCall = harness.transport.calls[1]!;
  assert.equal(firstCall.op, 'put');
  assert.equal(secondCall.op, 'put');
  if (firstCall.op !== 'put' || secondCall.op !== 'put') assert.fail('expected put calls');
  assert.equal(secondCall.input.recordKey, firstCall.input.recordKey, 'retry reuses stable rkey');
  assert.deepEqual(secondCall.input.record, firstCall.input.record, 'retry reuses stored record payload');
  assert.equal(secondCall.input.recordKey, entry.recordKey);
  assert.deepEqual(await harness.outbox.list(SCOPE), []);
});

test('transient failure keeps the entry queued and stops draining later entries', async () => {
  const harness = createHarness({ baseDelayMs: 100, maxDelayMs: 500, maxAttempts: 3 });
  const [first, second] = await enqueueAll(harness.outbox, harness.now);
  harness.transport.handler = () => {
    throw new TransportError({
      kind: 'transient',
      code: 'FetchRequestError',
      retryable: true,
      message: 'network down'
    });
  };

  const result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'transient' });
  assert.equal(harness.transport.calls.length, 1, 'the offline flush stops after the first failure');

  const failedFirst = await harness.outbox.get(SCOPE, first!.id);
  assert.equal(failedFirst?.status, 'failed');
  assert.equal(failedFirst?.attempts, 1);
  assert.equal(failedFirst?.recoverable, true);
  assert.equal(failedFirst?.nextAttemptAt, harness.now() + 100);
  const untouchedSecond = await harness.outbox.get(SCOPE, second!.id);
  assert.equal(untouchedSecond?.status, 'pending');
  assert.equal(untouchedSecond?.attempts, 0, 'later entries do not burn retry attempts');
  assert.equal((await harness.outbox.list(SCOPE)).length, 3, 'no entry is dropped on transient failure');
});

test('rate-limit errors use bounded backoff, never exhaust, and recover after backoff', async () => {
  const harness = createHarness({ baseDelayMs: 100, maxDelayMs: 400, maxAttempts: 2 });
  const first = await harness.outbox.enqueue(SCOPE, {
    operation: 'put',
    collection: PANTRY_RECORD_COLLECTIONS.item,
    recordKey: OATS_KEY,
    record: itemRecord('Oats', harness.now())
  });
  let fail = true;
  harness.transport.handler = () => {
    if (!fail) return;
    throw new TransportError({
      kind: 'rate-limit',
      code: 'RateLimitExceeded',
      status: 429,
      retryable: true,
      message: 'slow down'
    });
  };

  let result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'rate-limit' });
  let stored = await harness.outbox.get(SCOPE, first!.id);
  assert.equal(stored?.attempts, 1);
  assert.equal(stored?.recoverable, true);
  assert.equal(stored?.nextAttemptAt, harness.now() + 100);
  assert.equal(harness.transport.calls.length, 1);

  harness.setClock(stored!.nextAttemptAt!);
  result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'rate-limit' });
  stored = await harness.outbox.get(SCOPE, first!.id);
  assert.equal(stored?.attempts, 2);
  assert.equal(stored?.nextAttemptAt, harness.now() + 200);

  // Beyond maxAttempts the rate-limit failure is still not exhausted.
  harness.setClock(stored!.nextAttemptAt!);
  result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'rate-limit' });
  stored = await harness.outbox.get(SCOPE, first!.id);
  assert.equal(stored?.attempts, 3);
  assert.equal(stored?.recoverable, true);
  assert.equal(stored?.exhausted, undefined);
  assert.equal(stored?.nextAttemptAt, harness.now() + 400);
  assert.equal(stored?.status, 'failed');
  assert.equal(harness.transport.calls.length, 3);

  // Backoff blocks a hot retry, then the entry syncs once the limit clears.
  const early = await harness.flusher.flush();
  assert.deepEqual(early, { acked: 0, failed: 0, stopped: null });
  assert.equal(harness.transport.calls.length, 3);
  fail = false;
  harness.setClock(stored!.nextAttemptAt!);
  result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 1, failed: 0, stopped: null });
  assert.equal(harness.transport.calls.length, 4);
  assert.deepEqual(await harness.outbox.list(SCOPE), []);
});

test('transient failures survive maxAttempts and can be requeued immediately', async () => {
  const harness = createHarness({ baseDelayMs: 100, maxDelayMs: 400, maxAttempts: 2 });
  const entry = await harness.outbox.enqueue(SCOPE, {
    operation: 'put',
    collection: PANTRY_RECORD_COLLECTIONS.item,
    recordKey: OATS_KEY,
    record: itemRecord('Oats', harness.now())
  });
  let fail = true;
  harness.transport.handler = () => {
    if (!fail) return;
    throw new TransportError({
      kind: 'transient',
      code: 'FetchError',
      retryable: true,
      message: 'network down'
    });
  };

  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await harness.flusher.flush();
    assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'transient' });
    const stored = await harness.outbox.get(SCOPE, entry.id);
    assert.ok(stored);
    assert.equal(stored.exhausted, undefined, 'transient failure never exhausts');
    assert.equal(stored.recoverable, true);
    assert.ok(stored.nextAttemptAt! > harness.now());
    harness.setClock(stored.nextAttemptAt!);
  }
  const before = await harness.outbox.get(SCOPE, entry.id);
  assert.equal(before?.attempts, 4);
  assert.equal(before?.nextAttemptAt, harness.now());

  // Online/manual recovery can retry now without waiting out the backoff.
  fail = false;
  const requeued = await harness.flusher.requeueRecoverable();
  assert.equal(requeued, 1);
  const result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 1, failed: 0, stopped: null });
  assert.deepEqual(await harness.outbox.list(SCOPE), []);
});

test('auth failures never exhaust and requeue syncs after re-authentication', async () => {
  const harness = createHarness({ baseDelayMs: 100, maxDelayMs: 400, maxAttempts: 2 });
  const entry = await harness.outbox.enqueue(SCOPE, {
    operation: 'put',
    collection: PANTRY_RECORD_COLLECTIONS.item,
    recordKey: OATS_KEY,
    record: itemRecord('Oats', harness.now())
  });
  let failAuth = true;
  harness.transport.handler = () => {
    if (!failAuth) return;
    throw new TransportError({
      kind: 'auth',
      code: 'TokenExpired',
      status: 401,
      retryable: false,
      message: 'token expired'
    });
  };
  harness.auth.refreshImpl = async () => {
    if (failAuth) {
      throw new AuthError({
        kind: 'session',
        code: 'TokenRevokedError',
        expectedSession: true,
        message: 'session revoked'
      });
    }
    harness.auth.activeDid = ALICE_DID;
    return profileFor(ALICE_DID);
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await harness.flusher.flush();
    assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'auth' });
    const stored = await harness.outbox.get(SCOPE, entry.id);
    assert.ok(stored);
    assert.equal(stored.exhausted, undefined, 'auth failure pauses without exhausting');
    assert.equal(stored.recoverable, true);
    assert.ok(stored.nextAttemptAt! > harness.now());
    harness.setClock(stored.nextAttemptAt!);
  }
  assert.equal((await harness.outbox.get(SCOPE, entry.id))?.attempts, 3);

  // Re-auth succeeded; a recovery flush requeues the recoverable entry now.
  failAuth = false;
  const result = await harness.flusher.flush({ requeueRecoverable: true });
  assert.deepEqual(result, { acked: 1, failed: 0, stopped: null });
  assert.equal(harness.auth.refreshCalls, 3, 'failed refreshes only; recovery sent directly');
  assert.deepEqual(await harness.outbox.list(SCOPE), []);
});

test('expired session refreshes once and retries the same entry successfully', async () => {
  const harness = createHarness();
  const entry = await harness.outbox.enqueue(SCOPE, {
    operation: 'put',
    collection: PANTRY_RECORD_COLLECTIONS.item,
    recordKey: OATS_KEY,
    record: itemRecord('Oats', harness.now())
  });
  let authFailures = 1;
  harness.transport.handler = () => {
    if (authFailures > 0) {
      authFailures -= 1;
      throw new TransportError({
        kind: 'auth',
        code: 'TokenExpired',
        status: 401,
        retryable: false,
        message: 'token expired'
      });
    }
  };
  harness.auth.refreshImpl = async () => {
    harness.auth.activeDid = ALICE_DID;
    return profileFor(ALICE_DID);
  };

  const result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 1, failed: 0, stopped: null });
  assert.equal(harness.auth.refreshCalls, 1);
  assert.equal(harness.transport.calls.length, 2, 'one failed attempt plus one retry');
  const [firstCall, retryCall] = harness.transport.calls;
  assert.equal(firstCall!.input.recordKey, entry.recordKey);
  assert.equal(retryCall!.input.recordKey, entry.recordKey);
  if (firstCall!.op !== 'put' || retryCall!.op !== 'put') assert.fail('expected put calls');
  assert.deepEqual(retryCall!.input.record, firstCall!.input.record);
  assert.deepEqual(await harness.outbox.list(SCOPE), []);
});

test('expired session refresh failure preserves outbox and cache without retrying', async () => {
  const harness = createHarness({ baseDelayMs: 100, maxDelayMs: 500, maxAttempts: 3 });
  const [first, second] = await enqueueAll(harness.outbox, harness.now);
  const cachedKey = cacheKey(SCOPE, 'cached-record');
  await harness.store.put(cachedKey, '{"local":"cached"}');
  harness.transport.handler = () => {
    throw new TransportError({
      kind: 'auth',
      code: 'TokenExpired',
      status: 401,
      retryable: false,
      message: 'token expired'
    });
  };
  harness.auth.refreshImpl = async () => {
    throw new AuthError({
      kind: 'session',
      code: 'TokenRevokedError',
      expectedSession: true,
      message: 'session revoked'
    });
  };

  const result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'auth' });
  assert.equal(harness.auth.refreshCalls, 1);
  assert.equal(harness.transport.calls.length, 1, 'no retry when refresh fails, and drain stops');
  const stored = await harness.outbox.get(SCOPE, first!.id);
  assert.ok(stored, 'entry is not dropped on auth failure');
  assert.equal(stored.status, 'failed');
  assert.equal(stored.attempts, 1);
  assert.match(stored.lastError ?? '', /token expired.*session revoked/);
  assert.equal(stored.nextAttemptAt, harness.now() + 100);
  assert.equal((await harness.outbox.get(SCOPE, second!.id))?.status, 'pending');
  assert.equal((await harness.outbox.get(SCOPE, second!.id))?.attempts, 0);
  assert.equal(await harness.store.get(cachedKey), '{"local":"cached"}', 'local cache stays intact');

  // A refresh that resolves null is also an auth stop, not a signed-out wipe.
  harness.advance(100);
  harness.auth.refreshImpl = async () => null;
  const secondResult = await harness.flusher.flush();
  assert.deepEqual(secondResult, { acked: 0, failed: 1, stopped: 'auth' });
  assert.equal(harness.auth.refreshCalls, 2);
  assert.equal((await harness.outbox.list(SCOPE)).length, 3);
  assert.equal(await harness.store.get(cachedKey), '{"local":"cached"}');
});

test('permanent transport failures mark the entry failed and continue without hot-looping', async () => {
  const harness = createHarness({ baseDelayMs: 100, maxDelayMs: 400, maxAttempts: 1 });
  const entries = await enqueueAll(harness.outbox, harness.now);
  harness.transport.handler = (call) => {
    if (call.input.collection === PANTRY_RECORD_COLLECTIONS.item) {
      throw new TransportError({
        kind: 'permanent',
        code: 'InvalidRecord',
        retryable: false,
        message: 'record rejected by schema'
      });
    }
  };

  const result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 2, failed: 1, stopped: null });
  assert.equal(harness.transport.calls.length, 3, 'permanent failure does not block later entries');
  const failedEntry = await harness.outbox.get(SCOPE, entries[0]!.id);
  assert.ok(failedEntry, 'permanent failure is retained for inspection, never silently dropped');
  assert.equal(failedEntry.status, 'failed');
  assert.equal(failedEntry.exhausted, true);
  assert.equal(failedEntry.attempts, 1);
  assert.equal(failedEntry.lastError, 'record rejected by schema');
  assert.deepEqual(
    (await harness.outbox.list(SCOPE)).map((entry) => entry.id),
    [entries[0]!.id]
  );

  const callsBefore = harness.transport.calls.length;
  const next = await harness.flusher.flush();
  assert.deepEqual(next, { acked: 0, failed: 0, stopped: null });
  assert.equal(harness.transport.calls.length, callsBefore, 'exhausted permanent entry never loops');
});

test('concurrent flush triggers share one single-flight drain', async () => {
  const harness = createHarness();
  await enqueueAll(harness.outbox, harness.now);
  const started = deferred();
  const release = deferred();
  harness.transport.handler = async () => {
    started.resolve();
    await release.promise;
  };

  const first = harness.flusher.flush();
  const second = harness.flusher.flush();
  const third = harness.flusher.flush();
  assert.equal(harness.flusher.isFlushing, true);

  await started.promise;
  assert.equal(harness.transport.calls.length, 1, 'only one entry is in flight');
  release.resolve();

  const results = await Promise.all([first, second, third]);
  assert.deepEqual(results[0], { acked: 3, failed: 0, stopped: null });
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[2], results[0]);
  assert.equal(harness.transport.calls.length, 3, 'the queue drained exactly once');
  assert.equal(harness.flusher.isFlushing, false);
  assert.deepEqual(await harness.outbox.list(SCOPE), []);
});

test('sign-out stops before touching entries and leaves them pending safely', async () => {
  const harness = createHarness({ activeDid: null });
  const entries = await enqueueAll(harness.outbox, harness.now);
  const cachedKey = cacheKey(SCOPE, 'cached-record');
  await harness.store.put(cachedKey, 'local-data');

  const result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 0, failed: 0, stopped: 'signed-out' });
  assert.equal(harness.transport.calls.length, 0);
  assert.equal(harness.auth.refreshCalls, 0);
  const stored = await harness.outbox.list(SCOPE);
  assert.deepEqual(
    stored.map((entry) => ({
      id: entry.id,
      status: entry.status,
      attempts: entry.attempts
    })),
    entries.map((entry) => ({ id: entry.id, status: 'pending', attempts: 0 }))
  );
  assert.equal(await harness.store.get(cachedKey), 'local-data');

  // A session for a different account must not flush this scope either.
  harness.auth.activeDid = BOB_DID;
  const mismatch = await harness.flusher.flush();
  assert.deepEqual(mismatch, { acked: 0, failed: 0, stopped: 'signed-out' });
  assert.equal(harness.transport.calls.length, 0);
  assert.equal((await harness.outbox.list(SCOPE)).length, 3);
});

test('cancel on sign-out aborts the in-flight request and leaves entries queued', async () => {
  const harness = createHarness();
  const [first, second] = await enqueueAll(harness.outbox, harness.now);
  const cachedKey = cacheKey(SCOPE, 'cached-record');
  await harness.store.put(cachedKey, 'local-data');
  const started = deferred();
  let aborted = false;
  harness.transport.handler = async (call) => {
    const signal = call.input.signal;
    assert.ok(signal, 'transport calls receive an abort signal');
    started.resolve();
    await new Promise<never>((_resolve, reject) => {
      if (signal!.aborted) {
        aborted = true;
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }
      signal!.addEventListener(
        'abort',
        () => {
          aborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        },
        { once: true }
      );
    });
  };

  const pendingFlush = harness.flusher.flush();
  await started.promise;
  harness.auth.activeDid = null;
  harness.flusher.cancel();
  const result = await pendingFlush;

  assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'canceled' });
  assert.equal(aborted, true, 'the active transport request was aborted');
  assert.equal(harness.transport.calls.length, 1, 'cancellation stops before the next entry');
  assert.equal(harness.auth.refreshCalls, 0, 'cancellation is not treated as an expired session');

  const storedFirst = await harness.outbox.get(SCOPE, first!.id);
  assert.ok(storedFirst, 'canceled in-flight entry stays in the outbox');
  assert.equal(storedFirst.status, 'failed');
  assert.equal(storedFirst.attempts, 1);
  assert.equal(harness.transport.calls.length, 1);
  const storedSecond = await harness.outbox.get(SCOPE, second!.id);
  assert.equal(storedSecond?.status, 'pending');
  assert.equal(storedSecond?.attempts, 0);
  assert.equal(await harness.store.get(cachedKey), 'local-data');
});

test('flush called after cancel waits for the canceled drain and starts a new drain', async () => {
  const harness = createHarness({ baseDelayMs: 100, maxDelayMs: 400 });
  const [first, second, third] = await enqueueAll(harness.outbox, harness.now);
  const started = deferred();
  let handlerCalls = 0;
  harness.transport.handler = async (call) => {
    handlerCalls += 1;
    if (handlerCalls > 1) return;
    const signal = call.input.signal;
    assert.ok(signal, 'transport calls receive an abort signal');
    started.resolve();
    await new Promise<never>((_resolve, reject) => {
      if (signal!.aborted) {
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }
      signal!.addEventListener(
        'abort',
        () => reject(new DOMException('aborted', 'AbortError')),
        { once: true }
      );
    });
  };

  const canceledFlush = harness.flusher.flush();
  await started.promise;
  harness.auth.activeDid = null;
  harness.flusher.cancel();
  // Sign back in and trigger a new flush immediately, before the canceled
  // drain has finished settling.
  harness.auth.activeDid = ALICE_DID;
  const freshFlush = harness.flusher.flush();

  assert.deepEqual(await canceledFlush, { acked: 0, failed: 1, stopped: 'canceled' });
  assert.deepEqual(await freshFlush, { acked: 2, failed: 0, stopped: null });
  assert.equal(handlerCalls, 3, 'a fresh drain runs the remaining ready entries');
  assert.equal(harness.transport.calls.length, 3);
  const storedFirst = await harness.outbox.get(SCOPE, first!.id);
  assert.ok(storedFirst, 'canceled entry stays queued for retry');
  assert.equal(storedFirst.status, 'failed');
  assert.equal(storedFirst.attempts, 1);
  assert.equal(await harness.outbox.get(SCOPE, second!.id), undefined);
  assert.equal(await harness.outbox.get(SCOPE, third!.id), undefined);
});

test('cancel during agent resolution stops before marking the entry in flight or sending', async () => {
  const entered = deferred();
  const release = deferred();
  const harness = createHarness({
    getAgent: async () => {
      entered.resolve();
      await release.promise;
      return {
        did: ALICE_DID,
        fetchHandler: async () => new Response('{}', { status: 200 })
      };
    }
  });
  const entries = await enqueueAll(harness.outbox, harness.now);

  const pendingFlush = harness.flusher.flush();
  await entered.promise;
  harness.auth.activeDid = null;
  harness.flusher.cancel();
  release.resolve();

  const result = await pendingFlush;
  assert.deepEqual(result, { acked: 0, failed: 0, stopped: 'canceled' });
  assert.equal(harness.transport.calls.length, 0, 'no request is sent after cancel during resolveAgent');
  assert.deepEqual(
    (await harness.outbox.list(SCOPE)).map((entry) => ({
      id: entry.id,
      status: entry.status,
      attempts: entry.attempts
    })),
    entries.map((entry) => ({ id: entry.id, status: 'pending', attempts: 0 }))
  );
});

test('cancel during markInFlight marks the entry failed for retry and sends nothing', async () => {
  const harness = createHarness();
  const entries = await enqueueAll(harness.outbox, harness.now);
  const entered = deferred();
  const release = deferred();
  const originalMarkInFlight = harness.outbox.markInFlight.bind(harness.outbox);
  harness.outbox.markInFlight = async (scope, entryId, now) => {
    entered.resolve();
    await release.promise;
    return originalMarkInFlight(scope, entryId, now);
  };

  const pendingFlush = harness.flusher.flush();
  await entered.promise;
  harness.auth.activeDid = null;
  harness.flusher.cancel();
  release.resolve();

  const result = await pendingFlush;
  assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'canceled' });
  assert.equal(harness.transport.calls.length, 0, 'no request is sent after cancel during markInFlight');
  const storedFirst = await harness.outbox.get(SCOPE, entries[0]!.id);
  assert.ok(storedFirst, 'canceled entry stays in the outbox for retry');
  assert.equal(storedFirst.status, 'failed');
  assert.equal(storedFirst.attempts, 1);
  const storedSecond = await harness.outbox.get(SCOPE, entries[1]!.id);
  assert.equal(storedSecond?.status, 'pending');
  assert.equal(storedSecond?.attempts, 0);
});

test('cancel during refresh agent resolution stops without sending a retry', async () => {
  let resolveCalls = 0;
  const enteredRefreshAgent = deferred();
  const releaseRefreshAgent = deferred();
  const harness = createHarness({
    getAgent: async () => {
      resolveCalls += 1;
      if (resolveCalls === 1) {
        return {
          did: ALICE_DID,
          fetchHandler: async () => new Response('{}', { status: 200 })
        };
      }
      enteredRefreshAgent.resolve();
      await releaseRefreshAgent.promise;
      return {
        did: ALICE_DID,
        fetchHandler: async () => new Response('{}', { status: 200 })
      };
    }
  });
  const entries = await enqueueAll(harness.outbox, harness.now);
  harness.transport.handler = () => {
    throw new TransportError({
      kind: 'auth',
      code: 'TokenExpired',
      status: 401,
      retryable: false,
      message: 'token expired'
    });
  };
  harness.auth.refreshImpl = async () => {
    harness.auth.activeDid = ALICE_DID;
    return profileFor(ALICE_DID);
  };

  const pendingFlush = harness.flusher.flush();
  await enteredRefreshAgent.promise;
  harness.auth.activeDid = null;
  harness.flusher.cancel();
  releaseRefreshAgent.resolve();

  const result = await pendingFlush;
  assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'canceled' });
  assert.equal(harness.transport.calls.length, 1, 'no retry is sent after cancel during refresh resolution');
  assert.equal(harness.auth.refreshCalls, 1);
  const storedFirst = await harness.outbox.get(SCOPE, entries[0]!.id);
  assert.ok(storedFirst);
  assert.equal(storedFirst.status, 'failed');
  assert.equal(storedFirst.attempts, 1);
});

test('cancel during a refresh retry that still completes does not ack the entry', async () => {
  const harness = createHarness();
  const entries = await enqueueAll(harness.outbox, harness.now);
  const retryStarted = deferred();
  const releaseRetry = deferred();
  let calls = 0;
  harness.transport.handler = async (call) => {
    calls += 1;
    if (calls === 1) {
      throw new TransportError({
        kind: 'auth',
        code: 'TokenExpired',
        status: 401,
        retryable: false,
        message: 'token expired'
      });
    }
    assert.ok(call.input.signal);
    retryStarted.resolve();
    await releaseRetry.promise;
  };
  harness.auth.refreshImpl = async () => {
    harness.auth.activeDid = ALICE_DID;
    return profileFor(ALICE_DID);
  };

  const pendingFlush = harness.flusher.flush();
  await retryStarted.promise;
  harness.auth.activeDid = null;
  harness.flusher.cancel();
  releaseRetry.resolve();

  const result = await pendingFlush;
  assert.deepEqual(result, { acked: 0, failed: 1, stopped: 'canceled' });
  assert.equal(harness.transport.calls.length, 2);
  const storedFirst = await harness.outbox.get(SCOPE, entries[0]!.id);
  assert.ok(storedFirst, 'refresh retry success after cancel is not acked');
  assert.equal(storedFirst.status, 'failed');
  assert.equal((await harness.outbox.get(SCOPE, entries[1]!.id))?.status, 'pending');
});

test('cancel before a scheduled flush starts leaves entries untouched', async () => {
  const harness = createHarness();
  const entries = await enqueueAll(harness.outbox, harness.now);
  const pendingFlush = harness.flusher.flush();
  harness.flusher.cancel();
  const result = await pendingFlush;
  assert.deepEqual(result, { acked: 0, failed: 0, stopped: 'canceled' });
  assert.equal(harness.transport.calls.length, 0);
  assert.deepEqual(
    (await harness.outbox.list(SCOPE)).map((entry) => ({
      id: entry.id,
      status: entry.status,
      attempts: entry.attempts
    })),
    entries.map((entry) => ({ id: entry.id, status: 'pending', attempts: 0 }))
  );
});

test('accepts an injected agent getter and passes its agent to transport', async () => {
  const customAgent: SpaceAgentLike = {
    did: ALICE_DID,
    fetchHandler: async () => new Response('{}', { status: 200 })
  };
  let getterCalls = 0;
  const harness = createHarness({
    getAgent: async () => {
      getterCalls += 1;
      return customAgent;
    }
  });
  await enqueueAll(harness.outbox, harness.now);
  const result = await harness.flusher.flush();
  assert.deepEqual(result, { acked: 3, failed: 0, stopped: null });
  assert.equal(getterCalls, 3);
  assert.equal(harness.auth.fetchCalls, 0);
  assert.equal(harness.transport.calls.length, 3);
});

test('flusher schedules no timers, polling, or background sync', () => {
  const source = readFileSync(new URL('../src/lib/sync/outboxFlusher.ts', import.meta.url), 'utf8');
  for (const pattern of [
    /\bsetTimeout\b/,
    /\bsetInterval\b/,
    /\brequestAnimationFrame\b/,
    /\bclearTimeout\b/,
    /\bclearInterval\b/,
    /\bWebSocket\b/,
    /\bEventSource\b/,
    /\bserviceWorker\b/,
    /\bindexedDB\b/,
    /\blocalStorage\b/
  ]) {
    assert.doesNotMatch(source, pattern);
  }
});
