import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID,
  PANTRY_SHOPPING_PICK_NSID
} from '../src/lib/shared/records.ts';
import type { PantryCollection } from '../src/lib/shared/records.ts';
import type {
  WireItemRecord,
  WireMovementRecord,
  WireShoppingPickRecord,
  WireRecord
} from '../src/lib/atproto/records.ts';
import type { SpaceWriter } from '../src/lib/atproto/space.ts';
import {
  TransportError,
  type DeleteTransportRecordInput,
  type ListTransportPageOptions,
  type ListTransportWritersOptions,
  type PutTransportRecordInput,
  type SpaceAgentLike,
  type SpaceTransport,
  type TransportRecord,
  type TransportRecordPage,
  type TransportErrorKind,
  type SkippedTransportRecord
} from '../src/lib/atproto/transport.ts';
import type { AuthSessionService } from '../src/lib/atproto/oauth.ts';
import { barcodeItemKey } from '../src/lib/shared/keys.ts';
import { nextTid } from '../src/lib/shared/tid.ts';
import { InMemoryKeyValueStore, type KeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import { cachePrefix, type SyncScope } from '../src/lib/sync/namespaces.ts';
import { Outbox } from '../src/lib/sync/outbox.ts';
import { createOutboxFlusher } from '../src/lib/sync/outboxFlusher.ts';
import {
  pullSharedPantry,
  type PullSharedPantryOptions,
  type PullSyncTransport
} from '../src/lib/sync/pullSync.ts';
import {
  CACHED_SPACE_RECORD_VERSION,
  cachedRecordKey,
  createSharedPantryRepository,
  parseCachedSpaceRecord,
  type CachedSpaceRecord
} from '../src/lib/repository/sharedPantryRepository.ts';
import type { SharedPantryView } from '../src/lib/shared/view.ts';

const OATS_KEY = barcodeItemKey('4006381333931')!;
const CORN_KEY = barcodeItemKey('96385074')!;
const RICE_KEY = barcodeItemKey('036000291452')!;

const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
const SPACE_B = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/cabin';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const CAROL = 'did:plc:carol';

const prodAlice: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_A };
const devAlice: SyncScope = { ...prodAlice, profile: 'dev' };
const prodBob: SyncScope = { ...prodAlice, accountDid: BOB };
const prodAliceCabin: SyncScope = { ...prodAlice, spaceUri: SPACE_B };

function tid(ms: number): string {
  return nextTid(ms, 7);
}

function itemWire(patch: Partial<WireItemRecord> = {}): WireItemRecord {
  return {
    $type: PANTRY_ITEM_NSID,
    itemKey: OATS_KEY,
    name: 'Oats',
    brand: 'Acme',
    size: '500g',
    image: '',
    barcode: '4006381333931',
    lowThreshold: 1,
    nameEdited: false,
    updatedAt: 1000,
    ...patch
  };
}

function movementWire(patch: Partial<WireMovementRecord> = {}): WireMovementRecord {
  return {
    $type: PANTRY_MOVEMENT_NSID,
    itemKey: OATS_KEY,
    itemName: 'Oats',
    delta: 1,
    timestamp: 1000,
    source: 'manual',
    ...patch
  };
}

function pickWire(patch: Partial<WireShoppingPickRecord> = {}): WireShoppingPickRecord {
  return {
    $type: PANTRY_SHOPPING_PICK_NSID,
    itemKey: OATS_KEY,
    selected: true,
    timestamp: 1000,
    ...patch
  };
}

function listed(
  authorDid: string,
  recordKey: string,
  value: WireRecord
): TransportRecord {
  return {
    authorDid,
    collection: value.$type as PantryCollection,
    recordKey,
    value
  };
}

function page(
  authorDid: string,
  collection: PantryCollection,
  records: TransportRecord[],
  cursor?: string,
  skipped: SkippedTransportRecord[] = []
): TransportRecordPage {
  return {
    authorDid,
    collection,
    records,
    ...(cursor !== undefined ? { cursor } : {}),
    skipped
  };
}

function emptyPage(
  authorDid: string,
  collection: PantryCollection,
  cursor?: string
): TransportRecordPage {
  return page(authorDid, collection, [], cursor);
}

function transportError(kind: TransportErrorKind, message = `${kind} failure`): TransportError {
  return new TransportError({
    kind,
    message,
    retryable: kind === 'transient' || kind === 'rate-limit'
  });
}

const fakeAgent: SpaceAgentLike = {
  did: ALICE,
  fetchHandler: async () => {
    throw new Error('live fetch is forbidden in pull-sync tests');
  }
};

type PageResult = TransportRecordPage | Error;

class FakePullTransport implements PullSyncTransport {
  writers: SpaceWriter[] | Error;
  readonly pages = new Map<string, Map<string, PageResult>>();
  readonly calls: Array<{
    authorDid: string;
    collection: PantryCollection;
    cursor?: string;
    limit?: number;
  }> = [];
  writerCalls = 0;

  constructor(writers: SpaceWriter[] | Error = []) {
    this.writers = writers;
  }

  setPage(
    authorDid: string,
    collection: PantryCollection,
    cursor: string | undefined,
    result: PageResult
  ): this {
    const key = `${authorDid}/${collection}`;
    let byCursor = this.pages.get(key);
    if (!byCursor) {
      byCursor = new Map();
      this.pages.set(key, byCursor);
    }
    byCursor.set(cursor ?? '', result);
    return this;
  }

  setCollection(
    authorDid: string,
    collection: PantryCollection,
    records: TransportRecord[],
    skipped: SkippedTransportRecord[] = []
  ): this {
    return this.setPage(authorDid, collection, undefined, page(authorDid, collection, records, undefined, skipped));
  }

  setPagesError(authorDid: string, error: Error): this {
    for (const collection of [
      PANTRY_ITEM_NSID,
      PANTRY_MOVEMENT_NSID,
      PANTRY_SHOPPING_PICK_NSID
    ] as const) {
      this.setPage(authorDid, collection, undefined, error);
    }
    return this;
  }

  async listWriters(
    _agent: SpaceAgentLike,
    _spaceUri: string,
    options?: ListTransportWritersOptions
  ): Promise<SpaceWriter[]> {
    this.writerCalls += 1;
    if (this.writers instanceof Error) throw this.writers;
    void options;
    return this.writers;
  }

  async listRecordPage(
    _agent: SpaceAgentLike,
    _spaceUri: string,
    options: ListTransportPageOptions
  ): Promise<TransportRecordPage> {
    this.calls.push({
      authorDid: options.authorDid,
      collection: options.collection,
      ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {})
    });
    const result =
      this.pages.get(`${options.authorDid}/${options.collection}`)?.get(options.cursor ?? '') ??
      emptyPage(options.authorDid, options.collection);
    if (result instanceof Error) throw result;
    return result;
  }
}

function active(did: string): SpaceWriter {
  return { did, status: 'active', spaceRev: 'rev-1', repoRev: 'repo-1' };
}

function removed(did: string): SpaceWriter {
  return { did, status: 'removed', spaceRev: 'rev-2' };
}

async function putCached(
  store: KeyValueStore,
  scope: SyncScope,
  authorDid: string,
  recordKey: string,
  record: WireRecord
): Promise<void> {
  const collection = record.$type as PantryCollection;
  const envelope: CachedSpaceRecord = {
    version: CACHED_SPACE_RECORD_VERSION,
    authorDid,
    collection,
    recordKey,
    record
  };
  await store.put(
    cachedRecordKey(scope, authorDid, collection, recordKey),
    JSON.stringify(envelope)
  );
}

async function cachedKeys(store: KeyValueStore, scope: SyncScope): Promise<string[]> {
  return store.listKeys(cachePrefix(scope));
}

function pull(
  store: KeyValueStore,
  transport: FakePullTransport,
  overrides: Partial<PullSharedPantryOptions> = {}
) {
  return pullSharedPantry({
    store,
    scope: prodAlice,
    transport,
    agent: fakeAgent,
    ...overrides
  });
}

test('pull fetches multiple authors, folds movements, and notifies refold', async () => {
  const store = new InMemoryKeyValueStore();
  const repo = createSharedPantryRepository({ store, scope: prodAlice });
  const views: SharedPantryView[] = [];
  repo.subscribeView((view) => views.push(view));

  const transport = new FakePullTransport([active(ALICE), active(BOB)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }))
  ]);
  transport.setCollection(ALICE, PANTRY_MOVEMENT_NSID, [
    listed(ALICE, tid(1000), movementWire({ delta: 2, timestamp: 1000, source: 'scan' }))
  ]);
  transport.setCollection(BOB, PANTRY_ITEM_NSID, [
    listed(BOB, OATS_KEY, itemWire({ brand: 'BobCo', updatedAt: 2000 }))
  ]);
  transport.setCollection(BOB, PANTRY_MOVEMENT_NSID, [
    listed(BOB, tid(2000), movementWire({ delta: 3, timestamp: 2000, source: 'scan' }))
  ]);
  transport.setCollection(BOB, PANTRY_SHOPPING_PICK_NSID, [
    listed(BOB, OATS_KEY, pickWire({ selected: true, timestamp: 2000 }))
  ]);

  let refoldCalls = 0;
  const summary = await pull(store, transport, {
    onRefold: async () => {
      refoldCalls += 1;
      await repo.refresh();
    }
  });

  assert.equal(summary.status, 'ok');
  assert.deepEqual(summary.writers, [ALICE, BOB]);
  assert.deepEqual(summary.failures, []);
  assert.equal(summary.fetched, 5);
  assert.equal(summary.upserted, 5);
  assert.equal(summary.unchanged, 0);
  assert.equal(summary.deleted, 0);
  assert.equal(summary.protected, 0);
  assert.deepEqual(summary.skipped, []);
  assert.equal(summary.refreshed, true);
  assert.equal(refoldCalls, 1);
  assert.equal(transport.writerCalls, 1);

  const view = views.at(-1)!;
  assert.equal(view.data.items.length, 1);
  const item = view.data.items[0]!;
  assert.equal(item.id, OATS_KEY);
  assert.equal(item.quantity, 5, 'quantity folds both authors movements');
  assert.equal(item.brand, 'BobCo');
  assert.equal(view.data.movements.length, 2);
  assert.deepEqual(view.selectedShoppingIds, [OATS_KEY]);
  const found = await repo.findByBarcode('4006381333931');
  assert.equal(found?.quantity, 5);

  // All cached records live under the prod/Alice/Space scope envelope contract.
  const keys = await cachedKeys(store, prodAlice);
  assert.equal(keys.length, 5);
  for (const key of keys) {
    const parsed = parseCachedSpaceRecord(JSON.parse((await store.get(key))!));
    assert.ok(parsed);
    assert.equal(parsed.version, CACHED_SPACE_RECORD_VERSION);
  }

  // A second unchanged pull does not rewrite cache or notify refold.
  const second = await pull(store, transport, {
    onRefold: async () => {
      refoldCalls += 1;
    }
  });
  assert.equal(second.status, 'ok');
  assert.equal(second.fetched, 5);
  assert.equal(second.unchanged, 5);
  assert.equal(second.upserted, 0);
  assert.equal(second.deleted, 0);
  assert.equal(second.refreshed, false);
  assert.equal(refoldCalls, 1);
});

test('pull paginates record listings with cursors and deduplicates repeated records', async () => {
  const store = new InMemoryKeyValueStore();
  const transport = new FakePullTransport([active(ALICE)]);
  const firstKey = tid(1000);
  const secondKey = tid(2000);

  transport
    .setPage(
      ALICE,
      PANTRY_ITEM_NSID,
      undefined,
      page(
        ALICE,
        PANTRY_ITEM_NSID,
        [
          listed(ALICE, OATS_KEY, itemWire({ updatedAt: 1000 })),
          listed(ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }))
        ],
        'cursor-1'
      )
    )
    .setPage(
      ALICE,
      PANTRY_ITEM_NSID,
      'cursor-1',
      page(
        ALICE,
        PANTRY_ITEM_NSID,
        [
          listed(ALICE, CORN_KEY, itemWire({ itemKey: CORN_KEY, name: 'Corn', updatedAt: 1100 })),
          // A repeated cursor must terminate even if the server echoes it.
          listed(ALICE, RICE_KEY, itemWire({ itemKey: RICE_KEY, name: 'Rice', updatedAt: 1200 }))
        ],
        'cursor-1'
      )
    )
    .setPage(
      ALICE,
      PANTRY_MOVEMENT_NSID,
      undefined,
      page(
        ALICE,
        PANTRY_MOVEMENT_NSID,
        [listed(ALICE, firstKey, movementWire({ delta: 4, timestamp: 1000, source: 'scan' }))],
        'm-1'
      )
    )
    .setPage(
      ALICE,
      PANTRY_MOVEMENT_NSID,
      'm-1',
      page(ALICE, PANTRY_MOVEMENT_NSID, [
        listed(ALICE, secondKey, movementWire({ delta: -1, timestamp: 2000, source: 'manual' }))
      ])
    );

  const repo = createSharedPantryRepository({ store, scope: prodAlice });
  const summary = await pull(store, transport, {
    limit: 1,
    onRefold: () => repo.refresh()
  });

  assert.equal(summary.status, 'ok');
  assert.equal(summary.fetched, 5, 'duplicate page entries are counted once');
  assert.equal(summary.upserted, 5);
  assert.deepEqual(
    transport.calls
      .filter((call) => call.collection === PANTRY_ITEM_NSID)
      .map((call) => call.cursor),
    [undefined, 'cursor-1']
  );
  assert.ok(transport.calls.every((call) => call.limit === 1));
  assert.equal(
    transport.calls.filter((call) => call.collection === PANTRY_MOVEMENT_NSID).length,
    2
  );

  const view = await repo.loadView();
  assert.deepEqual(
    view.data.items.map((item) => item.id).sort(),
    [CORN_KEY, OATS_KEY, RICE_KEY].sort()
  );
  assert.equal(view.data.items.find((item) => item.id === OATS_KEY)?.quantity, 3);
  assert.equal((await cachedKeys(store, prodAlice)).length, 5);
});

test('pull removes stale cached records absent from complete listings and prunes removed writers', async () => {
  const store = new InMemoryKeyValueStore();

  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }));
  await putCached(store, prodAlice, ALICE, CORN_KEY, itemWire({ itemKey: CORN_KEY, name: 'Corn' }));
  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(1000),
    movementWire({ delta: 2, timestamp: 1000 })
  );
  await putCached(store, prodAlice, BOB, OATS_KEY, itemWire({ itemKey: OATS_KEY, updatedAt: 1500 }));
  await putCached(
    store,
    prodAlice,
    BOB,
    tid(2000),
    movementWire({ delta: 7, timestamp: 2000 })
  );

  const transport = new FakePullTransport([active(ALICE), removed(BOB)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }))
  ]);
  transport.setCollection(ALICE, PANTRY_MOVEMENT_NSID, [
    listed(ALICE, tid(1000), movementWire({ delta: 2, timestamp: 1000 }))
  ]);
  // Alice shopping picks listing is empty, so any cached pick for Alice would be stale too.
  await putCached(
    store,
    prodAlice,
    ALICE,
    OATS_KEY,
    pickWire({ selected: true, timestamp: 900 })
  );

  const repo = createSharedPantryRepository({ store, scope: prodAlice });
  let refoldCalls = 0;
  const summary = await pull(store, transport, {
    onRefold: async () => {
      refoldCalls += 1;
      await repo.refresh();
    }
  });

  assert.equal(summary.status, 'ok');
  assert.deepEqual(summary.writers, [ALICE]);
  assert.deepEqual(summary.removedWriters, [BOB]);
  assert.equal(summary.unchanged, 2, 'Alice matching metadata and movement are unchanged');
  assert.equal(summary.upserted, 0);
  assert.equal(summary.deleted, 4, 'stale Alice item/pick and removed Bob records are pruned');
  assert.equal(refoldCalls, 1);

  const keys = await cachedKeys(store, prodAlice);
  assert.equal(keys.length, 2, 'only Alice current item and movement remain cached');
  assert.ok(keys.includes(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY)));
  assert.ok(keys.includes(cachedRecordKey(prodAlice, ALICE, PANTRY_MOVEMENT_NSID, tid(1000))));
  assert.ok(!keys.includes(cachedRecordKey(prodAlice, BOB, PANTRY_MOVEMENT_NSID, tid(2000))));

  const view = await repo.loadView();
  assert.deepEqual(view.data.items.map((item) => item.id), [OATS_KEY]);
  assert.equal(view.data.items[0]!.quantity, 2);
  assert.deepEqual(view.selectedShoppingIds, [], 'stale pick was removed');
});

test('partial repo failure keeps that writer cache intact while healthy writers merge', async () => {
  const store = new InMemoryKeyValueStore();

  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }));
  await putCached(store, prodAlice, BOB, CORN_KEY, itemWire({ itemKey: CORN_KEY, name: 'Bob Corn' }));
  await putCached(
    store,
    prodAlice,
    BOB,
    tid(2000),
    movementWire({ itemKey: CORN_KEY, itemName: 'Bob Corn', delta: 6, timestamp: 2000 })
  );

  const transport = new FakePullTransport([active(ALICE), active(BOB)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }))
  ]);
  transport.setCollection(ALICE, PANTRY_MOVEMENT_NSID, [
    listed(ALICE, tid(1500), movementWire({ delta: 4, timestamp: 1500, source: 'scan' }))
  ]);
  // Bob's item listing fails transiently; his movement listing succeeds empty.
  // Because a writer snapshot is reconciled all-or-nothing, Bob's cached
  // movement must not be deleted either.
  transport.setPage(ALICE, PANTRY_SHOPPING_PICK_NSID, undefined, emptyPage(ALICE, PANTRY_SHOPPING_PICK_NSID));
  transport.setPage(BOB, PANTRY_ITEM_NSID, undefined, transportError('transient', 'bob item down'));
  transport.setPage(BOB, PANTRY_MOVEMENT_NSID, undefined, emptyPage(BOB, PANTRY_MOVEMENT_NSID));
  transport.setPage(BOB, PANTRY_SHOPPING_PICK_NSID, undefined, emptyPage(BOB, PANTRY_SHOPPING_PICK_NSID));

  const repo = createSharedPantryRepository({ store, scope: prodAlice });
  let refoldCalls = 0;
  const summary = await pull(store, transport, {
    onRefold: async () => {
      refoldCalls += 1;
      await repo.refresh();
    }
  });

  assert.equal(summary.status, 'partial');
  assert.deepEqual(summary.writers, [ALICE, BOB]);
  assert.equal(summary.failures.length, 1);
  assert.equal(summary.failures[0]!.scope, 'records');
  assert.equal(summary.failures[0]!.authorDid, BOB);
  assert.equal(summary.failures[0]!.collection, PANTRY_ITEM_NSID);
  assert.equal(summary.failures[0]!.kind, 'transient');
  assert.equal(summary.failures[0]!.retryable, true);
  assert.equal(summary.upserted, 1);
  assert.equal(summary.deleted, 0);
  assert.equal(summary.refreshed, true);
  assert.equal(refoldCalls, 1);

  const keys = await cachedKeys(store, prodAlice);
  assert.ok(keys.includes(cachedRecordKey(prodAlice, BOB, PANTRY_ITEM_NSID, CORN_KEY)));
  assert.ok(keys.includes(cachedRecordKey(prodAlice, BOB, PANTRY_MOVEMENT_NSID, tid(2000))));
  assert.ok(keys.includes(cachedRecordKey(prodAlice, ALICE, PANTRY_MOVEMENT_NSID, tid(1500))));

  const view = await repo.loadView();
  const corn = view.data.items.find((item) => item.id === CORN_KEY);
  const oats = view.data.items.find((item) => item.id === OATS_KEY);
  assert.equal(corn?.quantity, 6, 'failed writer cached state remains foldable');
  assert.equal(oats?.quantity, 4, 'healthy writer merged');
});

test('fatal pull failures and failed writer resolution leave the previous cache untouched', async () => {
  const store = new InMemoryKeyValueStore();
  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }));
  await putCached(store, prodAlice, BOB, CORN_KEY, itemWire({ itemKey: CORN_KEY, name: 'Corn' }));
  const before = await cachedKeys(store, prodAlice);
  const beforeValues = await Promise.all(before.map((key) => store.get(key)));

  // Auth failure during record listing aborts the whole pull, even after Alice listed.
  const transport = new FakePullTransport([active(ALICE), active(BOB)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ updatedAt: 2000, name: 'New Oats' }))
  ]);
  transport.setPage(BOB, PANTRY_ITEM_NSID, undefined, transportError('auth', 'session expired'));

  let refoldCalls = 0;
  const authSummary = await pull(store, transport, {
    onRefold: () => {
      refoldCalls += 1;
    }
  });
  assert.equal(authSummary.status, 'failed');
  assert.equal(authSummary.failures.length, 1);
  assert.equal(authSummary.failures[0]!.kind, 'auth');
  assert.equal(authSummary.failures[0]!.authorDid, BOB);
  assert.equal(authSummary.upserted, 0);
  assert.equal(authSummary.deleted, 0);
  assert.equal(authSummary.refreshed, false);
  assert.equal(refoldCalls, 0);
  assert.deepEqual(await cachedKeys(store, prodAlice), before);
  assert.deepEqual(
    await Promise.all(before.map((key) => store.get(key))),
    beforeValues
  );

  // Writer-set failure also leaves cache untouched and never lists records.
  const writerFailure = new FakePullTransport(transportError('transient', 'writers unavailable'));
  const writerSummary = await pull(store, writerFailure, {
    onRefold: () => {
      refoldCalls += 1;
    }
  });
  assert.equal(writerSummary.status, 'failed');
  assert.equal(writerSummary.failures[0]!.scope, 'writers');
  assert.equal(writerSummary.failures[0]!.kind, 'transient');
  assert.equal(writerFailure.calls.length, 0);
  assert.equal(writerSummary.refreshed, false);
  assert.equal(refoldCalls, 0);
  assert.deepEqual(await cachedKeys(store, prodAlice), before);

  // Every active writer failing transiently reports failed, not partial.
  const allFailed = new FakePullTransport([active(ALICE)]);
  allFailed.setPagesError(ALICE, transportError('transient', 'down'));
  const failedSummary = await pull(store, allFailed);
  assert.equal(failedSummary.status, 'failed');
  assert.equal(failedSummary.upserted, 0);
  assert.equal(failedSummary.deleted, 0);
  assert.deepEqual(await cachedKeys(store, prodAlice), before);
});

test('malformed listed records are skipped and reported without failing the pull', async () => {
  const store = new InMemoryKeyValueStore();
  const transport = new FakePullTransport([active(ALICE)]);
  const validKey = tid(1000);
  const badMovementKey = 'not-a-tid';

  transport.setCollection(
    ALICE,
    PANTRY_ITEM_NSID,
    [
      listed(ALICE, OATS_KEY, itemWire({ updatedAt: 1000 })),
      {
        authorDid: ALICE,
        collection: PANTRY_ITEM_NSID,
        recordKey: CORN_KEY,
        value: { ...itemWire({ itemKey: CORN_KEY, name: 'Corn' }), itemKey: 'invalid-key' } as unknown as WireRecord
      },
      {
        authorDid: ALICE,
        collection: PANTRY_ITEM_NSID,
        recordKey: RICE_KEY,
        value: movementWire() as unknown as WireRecord
      }
    ],
    [
      {
        authorDid: ALICE,
        collection: PANTRY_ITEM_NSID,
        recordKey: 'pre-skipped',
        reason: 'Record failed lexicon validation'
      }
    ]
  );
  transport.setCollection(ALICE, PANTRY_MOVEMENT_NSID, [
    { ...listed(ALICE, validKey, movementWire({ delta: 3, timestamp: 1000 })) },
    {
      authorDid: ALICE,
      collection: PANTRY_MOVEMENT_NSID,
      recordKey: badMovementKey,
      value: movementWire({ delta: 9, timestamp: 1200 })
    },
    {
      authorDid: BOB,
      collection: PANTRY_MOVEMENT_NSID,
      recordKey: tid(1300),
      value: movementWire({ delta: 5, timestamp: 1300 })
    }
  ]);

  const repo = createSharedPantryRepository({ store, scope: prodAlice });
  const summary = await pull(store, transport, { onRefold: () => repo.refresh() });

  assert.equal(summary.status, 'ok');
  assert.deepEqual(summary.failures, []);
  assert.equal(summary.upserted, 2, 'only valid item and movement are cached');
  assert.equal(summary.skipped.length, 5);
  assert.ok(summary.skipped.some((entry) => entry.recordKey === badMovementKey));
  assert.ok(summary.skipped.some((entry) => entry.recordKey === 'pre-skipped'));
  assert.ok(
    summary.skipped.some(
      (entry) =>
        entry.authorDid === ALICE &&
        entry.recordKey === tid(1300) &&
        /author/i.test(entry.reason)
    )
  );
  assert.ok(summary.skipped.every((entry) => entry.reason.length > 0));

  const keys = await cachedKeys(store, prodAlice);
  assert.equal(keys.length, 2);
  assert.ok(!keys.includes(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, CORN_KEY)));
  assert.ok(!keys.includes(cachedRecordKey(prodAlice, ALICE, PANTRY_MOVEMENT_NSID, badMovementKey)));
  const view = await repo.loadView();
  assert.deepEqual(view.data.items.map((item) => item.id), [OATS_KEY]);
  assert.equal(view.data.items[0]!.quantity, 3, 'valid movement still folds');
});

test('malformed and pre-skipped listed records preserve cached records at those coordinates', async () => {
  const store = new InMemoryKeyValueStore();
  const movementKey = tid(1000);
  await putCached(
    store,
    prodAlice,
    ALICE,
    OATS_KEY,
    itemWire({ name: 'Cached Oats', updatedAt: 1000 })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    RICE_KEY,
    itemWire({ itemKey: RICE_KEY, name: 'Cached Rice', updatedAt: 1100 })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    movementKey,
    movementWire({ delta: 4, timestamp: 1000, source: 'scan' })
  );

  const transport = new FakePullTransport([active(ALICE)]);
  transport.setCollection(
    ALICE,
    PANTRY_ITEM_NSID,
    [
      {
        authorDid: ALICE,
        collection: PANTRY_ITEM_NSID,
        recordKey: OATS_KEY,
        value: movementWire() as unknown as WireRecord
      }
    ],
    [
      {
        authorDid: ALICE,
        collection: PANTRY_ITEM_NSID,
        recordKey: RICE_KEY,
        reason: 'Record failed lexicon validation'
      }
    ]
  );
  transport.setCollection(ALICE, PANTRY_MOVEMENT_NSID, [
    {
      authorDid: ALICE,
      collection: PANTRY_MOVEMENT_NSID,
      recordKey: movementKey,
      value: itemWire() as unknown as WireRecord
    }
  ]);

  const repo = createSharedPantryRepository({ store, scope: prodAlice });
  const summary = await pull(store, transport);

  assert.equal(summary.status, 'ok');
  assert.deepEqual(summary.failures, []);
  assert.equal(summary.fetched, 0);
  assert.equal(summary.upserted, 0);
  assert.equal(summary.deleted, 0, 'skipped coordinates are present, not absent');
  assert.equal(summary.skipped.length, 3);
  assert.ok(summary.skipped.some((entry) => entry.recordKey === OATS_KEY));
  assert.ok(summary.skipped.some((entry) => entry.recordKey === RICE_KEY));
  assert.ok(summary.skipped.some((entry) => entry.recordKey === movementKey));

  const keys = await cachedKeys(store, prodAlice);
  assert.deepEqual(
    keys.sort(),
    [
      cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY),
      cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, RICE_KEY),
      cachedRecordKey(prodAlice, ALICE, PANTRY_MOVEMENT_NSID, movementKey)
    ].sort()
  );
  const cachedOats = parseCachedSpaceRecord(
    JSON.parse(
      (await store.get(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY)))!
    )
  );
  assert.equal((cachedOats?.record as WireItemRecord).name, 'Cached Oats');

  const view = await repo.loadView();
  assert.equal(view.data.items.find((item) => item.id === OATS_KEY)?.name, 'Cached Oats');
  assert.equal(view.data.items.find((item) => item.id === OATS_KEY)?.quantity, 4);
  assert.ok(view.data.items.some((item) => item.id === RICE_KEY));
});

test('own pending outbox writes are not overwritten, deleted, or duplicated by pull', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 1_700_000_000_000;
  const repo = createSharedPantryRepository({ store, scope: prodAlice, now: () => now });

  const created = await repo.createItem({ name: 'Local Oats', barcode: '4006381333931' }, 2, 'scan');
  assert.equal(created.ok, true);
  const outbox = new Outbox({ store });
  const pendingBefore = await outbox.list(prodAlice);
  assert.equal(pendingBefore.length, 2, 'local create left metadata and movement pending');
  const pendingMovementKey = pendingBefore.find(
    (entry) => entry.collection === PANTRY_MOVEMENT_NSID
  )!.recordKey;
  assert.equal(pendingMovementKey.length, 13);

  // Remote own repo is stale: older metadata and the movement absent because it
  // has not flushed yet. Bob's movement is genuinely new.
  const transport = new FakePullTransport([active(ALICE), active(BOB)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ name: 'Server Oats', updatedAt: 500 }))
  ]);
  transport.setCollection(ALICE, PANTRY_MOVEMENT_NSID, []);
  transport.setCollection(BOB, PANTRY_MOVEMENT_NSID, [
    listed(BOB, tid(2000), movementWire({ delta: 3, timestamp: 2000, source: 'scan' }))
  ]);

  let refoldCalls = 0;
  const summary = await pull(store, transport, {
    onRefold: async () => {
      refoldCalls += 1;
      await repo.refresh();
    }
  });

  assert.equal(summary.status, 'ok');
  assert.equal(summary.protected, 2, 'pending metadata and movement coordinates protected');
  assert.equal(summary.deleted, 0);
  assert.equal(summary.upserted, 1, 'only Bob new movement cached');
  assert.equal(refoldCalls, 1);

  const keys = await cachedKeys(store, prodAlice);
  assert.ok(keys.includes(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY)));
  assert.ok(
    keys.includes(cachedRecordKey(prodAlice, ALICE, PANTRY_MOVEMENT_NSID, pendingMovementKey))
  );
  assert.ok(keys.includes(cachedRecordKey(prodAlice, BOB, PANTRY_MOVEMENT_NSID, tid(2000))));
  assert.equal(keys.length, 3);

  const cachedItem = parseCachedSpaceRecord(
    JSON.parse((await store.get(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY)))!)
  );
  assert.equal((cachedItem?.record as WireItemRecord).name, 'Local Oats');
  assert.deepEqual(
    (await outbox.list(prodAlice)).map((entry) => entry.recordKey).sort(),
    pendingBefore.map((entry) => entry.recordKey).sort(),
    'pending outbox entries stay queued untouched'
  );

  const view = await repo.loadView();
  assert.equal(view.data.items.length, 1);
  assert.equal(view.data.items[0]!.name, 'Local Oats');
  assert.equal(view.data.items[0]!.quantity, 5, 'local pending movement + Bob movement folded once');
  assert.equal(
    view.data.movements.filter((movement) => movement.id === `${ALICE}/${pendingMovementKey}`).length,
    1,
    'own pending movement is not duplicated'
  );
});

test('failed and permanently exhausted outbox entries protect pull until acknowledged or removed', async () => {
  const store = new InMemoryKeyValueStore();
  const now = 1_700_000_000_000;
  const repo = createSharedPantryRepository({ store, scope: prodAlice, now: () => now });
  await putCached(
    store,
    prodAlice,
    ALICE,
    OATS_KEY,
    itemWire({ name: 'Old Oats', updatedAt: 500 })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    CORN_KEY,
    itemWire({ itemKey: CORN_KEY, barcode: '96385074', name: 'Old Corn', updatedAt: 500 })
  );
  assert.equal((await repo.updateItem(OATS_KEY, { name: 'Local Oats' })).ok, true);
  assert.equal((await repo.updateItem(CORN_KEY, { name: 'Local Corn' })).ok, true);

  const outbox = new Outbox({ store, now: () => now, maxAttempts: 1 });
  const entries = await outbox.list(prodAlice);
  const oatsEntry = entries.find((entry) => entry.recordKey === OATS_KEY)!;
  const cornEntry = entries.find((entry) => entry.recordKey === CORN_KEY)!;
  await outbox.markInFlight(prodAlice, oatsEntry.id, now);
  const recoverable = await outbox.markFailed(
    prodAlice,
    oatsEntry.id,
    'auth paused',
    now,
    { recoverable: true }
  );
  assert.equal(recoverable.exhausted, undefined);
  await outbox.markInFlight(prodAlice, cornEntry.id, now);
  const permanent = await outbox.markFailed(prodAlice, cornEntry.id, 'rejected', now);
  assert.equal(permanent.exhausted, true);

  const transport = new FakePullTransport([active(ALICE)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ name: 'Server Oats', updatedAt: 1000 })),
    listed(
      ALICE,
      CORN_KEY,
      itemWire({
        itemKey: CORN_KEY,
        barcode: '96385074',
        name: 'Server Corn',
        updatedAt: 1000
      })
    )
  ]);
  const first = await pull(store, transport, { onRefold: () => repo.refresh() });
  assert.equal(first.status, 'ok');
  assert.equal(first.protected, 2, 'both failed entries protect their local coordinates');
  assert.equal(first.upserted, 0);
  const oatsAfterFirst = parseCachedSpaceRecord(
    JSON.parse((await store.get(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY)))!)
  );
  assert.equal((oatsAfterFirst?.record as WireItemRecord).name, 'Local Oats');
  const cornAfterFirst = parseCachedSpaceRecord(
    JSON.parse((await store.get(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, CORN_KEY)))!)
  );
  assert.equal(
    (cornAfterFirst?.record as WireItemRecord).name,
    'Local Corn',
    'permanently exhausted outbox entry keeps local cached data protected'
  );

  // Acknowledging the recoverable write unblocks only its coordinate.
  await outbox.ack(prodAlice, oatsEntry.id);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ name: 'Server Oats 2', updatedAt: 2000 })),
    listed(
      ALICE,
      CORN_KEY,
      itemWire({
        itemKey: CORN_KEY,
        barcode: '96385074',
        name: 'Server Corn',
        updatedAt: 1000
      })
    )
  ]);
  const second = await pull(store, transport, { onRefold: () => repo.refresh() });
  assert.equal(second.status, 'ok');
  assert.equal(second.protected, 1, 'the exhausted entry still protects its coordinate');
  assert.equal(second.upserted, 1);
  const viewAfterSecond = await repo.loadView();
  assert.equal(viewAfterSecond.data.items.find((item) => item.id === OATS_KEY)?.name, 'Server Oats 2');
  assert.equal(viewAfterSecond.data.items.find((item) => item.id === CORN_KEY)?.name, 'Local Corn');

  // Removing/resolving the exhausted entry allows pull to reconcile its coordinate.
  await outbox.ack(prodAlice, cornEntry.id);
  const third = await pull(store, transport, { onRefold: () => repo.refresh() });
  assert.equal(third.status, 'ok');
  assert.equal(third.protected, 0);
  assert.equal(third.upserted, 1);
  const view = await repo.loadView();
  assert.equal(view.data.items.find((item) => item.id === OATS_KEY)?.name, 'Server Oats 2');
  assert.equal(view.data.items.find((item) => item.id === CORN_KEY)?.name, 'Server Corn');
});

test('expired final-attempt in-flight outbox entry protects pull until removed', async () => {
  const store = new InMemoryKeyValueStore();
  let now = Date.now() - 60_000;
  const repo = createSharedPantryRepository({ store, scope: prodAlice, now: () => now });
  await putCached(
    store,
    prodAlice,
    ALICE,
    OATS_KEY,
    itemWire({ name: 'Old Oats', updatedAt: 500 })
  );
  assert.equal((await repo.updateItem(OATS_KEY, { name: 'Local Oats' })).ok, true);

  const outbox = new Outbox({ store, now: () => now });
  const entry = (await outbox.list(prodAlice)).find(
    (candidate) => candidate.recordKey === OATS_KEY
  )!;
  assert.ok(entry);
  // Crash after marking the entry in flight on its final allowed attempt
  // (default maxAttempts = 5): attempt 5 never reaches markFailed/ack.
  for (let attempt = 1; attempt <= 5; attempt++) {
    await outbox.markInFlight(prodAlice, entry.id, now);
    if (attempt < 5) {
      const failed = await outbox.markFailed(
        prodAlice,
        entry.id,
        `rejected ${attempt}`,
        now
      );
      now = failed.nextAttemptAt!;
    }
  }
  const restarted = new Outbox({ store });
  const crashed = await restarted.get(prodAlice, entry.id);
  assert.equal(crashed?.status, 'in_flight');
  assert.equal(crashed?.attempts, 5);
  assert.deepEqual(
    await restarted.listReady(prodAlice),
    [],
    'expired final-attempt in-flight entry is never ready again'
  );

  const transport = new FakePullTransport([active(ALICE)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ name: 'Server Oats', updatedAt: 1000 }))
  ]);
  const summary = await pull(store, transport, { onRefold: () => repo.refresh() });
  assert.equal(summary.status, 'ok');
  assert.equal(summary.protected, 1, 'expired final attempt keeps local data protected');
  assert.equal(summary.upserted, 0);
  const cached = parseCachedSpaceRecord(
    JSON.parse(
      (await store.get(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY)))!
    )
  );
  assert.equal((cached?.record as WireItemRecord).name, 'Local Oats');
  const view = await repo.loadView();
  assert.equal(view.data.items.find((item) => item.id === OATS_KEY)?.name, 'Local Oats');

  // Removing the unresolved entry lets pull reconcile the coordinate.
  await restarted.ack(prodAlice, entry.id);
  const afterRemoval = await pull(store, transport, { onRefold: () => repo.refresh() });
  assert.equal(afterRemoval.status, 'ok');
  assert.equal(afterRemoval.protected, 0);
  assert.equal(afterRemoval.upserted, 1);
  const reconciled = await repo.loadView();
  assert.equal(reconciled.data.items.find((item) => item.id === OATS_KEY)?.name, 'Server Oats');
});

test('pull only touches cache records in its own profile/account/Space scope', async () => {
  const store = new InMemoryKeyValueStore();
  await putCached(store, devAlice, ALICE, CORN_KEY, itemWire({ itemKey: CORN_KEY, name: 'Dev Corn' }));
  await putCached(store, prodBob, BOB, CORN_KEY, itemWire({ itemKey: CORN_KEY, name: 'Bob Corn' }));
  await putCached(
    store,
    prodAliceCabin,
    ALICE,
    CORN_KEY,
    itemWire({ itemKey: CORN_KEY, name: 'Cabin Corn' })
  );

  const transport = new FakePullTransport([active(ALICE)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }))
  ]);
  const repo = createSharedPantryRepository({ store, scope: prodAlice });
  const summary = await pull(store, transport, { onRefold: () => repo.refresh() });
  assert.equal(summary.status, 'ok');
  assert.equal(summary.upserted, 1);

  for (const [scope, expectedName] of [
    [devAlice, 'Dev Corn'],
    [prodBob, 'Bob Corn'],
    [prodAliceCabin, 'Cabin Corn']
  ] as const) {
    const envelope = parseCachedSpaceRecord(
      JSON.parse((await store.get(cachedRecordKey(scope, scope.accountDid === ALICE ? ALICE : BOB, PANTRY_ITEM_NSID, CORN_KEY)))!)
    );
    assert.equal((envelope?.record as WireItemRecord).name, expectedName);
  }
  assert.equal((await cachedKeys(store, prodAlice)).length, 1);
});

test('concurrent local repository write during pull apply is not overwritten', async () => {
  const inner = new InMemoryKeyValueStore();
  const oatsCacheKey = cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY);
  await putCached(
    inner,
    prodAlice,
    ALICE,
    OATS_KEY,
    itemWire({ name: 'Old Oats', updatedAt: 500 })
  );

  const now = 1_700_000_000_000;
  let repo!: ReturnType<typeof createSharedPantryRepository>;
  let localWrite: Promise<unknown> | undefined;
  let hooked = false;
  const store: KeyValueStore = {
    get: (key) => inner.get(key),
    put: async (key, value) => {
      if (!hooked && key === oatsCacheKey) {
        hooked = true;
        // Start a local edit while pull is applying its staged cache put. In an
        // unserialized pull this local write finishes first and pull overwrites
        // it; with the shared write queue it runs after pull and wins.
        localWrite = Promise.resolve(repo.updateItem(OATS_KEY, { name: 'Local Oats' }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      await inner.put(key, value);
    },
    delete: (key) => inner.delete(key),
    listKeys: (prefix) => inner.listKeys(prefix),
    clearPrefix: (prefix) => inner.clearPrefix(prefix)
  };

  repo = createSharedPantryRepository({ store, scope: prodAlice, now: () => now });
  const transport = new FakePullTransport([active(ALICE)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ name: 'Server Oats', updatedAt: 1000 }))
  ]);

  const summary = await pull(store, transport, { onRefold: () => repo.refresh() });
  assert.ok(localWrite, 'local write was triggered during pull apply');
  await localWrite;

  assert.equal(summary.status, 'ok');
  assert.equal(summary.upserted, 1);
  const cached = parseCachedSpaceRecord(JSON.parse((await inner.get(oatsCacheKey))!));
  assert.equal(
    (cached?.record as WireItemRecord).name,
    'Local Oats',
    'local write wins over the older remote listing'
  );
  const pending = await new Outbox({ store }).list(prodAlice);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.collection, PANTRY_ITEM_NSID);
  const view = await repo.loadView();
  assert.equal(view.data.items.find((item) => item.id === OATS_KEY)?.name, 'Local Oats');
});

test('local writes acknowledged while pull listings are in flight are protected by the baseline', async () => {
  const store = new InMemoryKeyValueStore();
  const now = 1_700_000_000_000;
  const repo = createSharedPantryRepository({ store, scope: prodAlice, now: () => now });
  await putCached(
    store,
    prodAlice,
    ALICE,
    OATS_KEY,
    itemWire({ name: 'Old Oats', updatedAt: 500 })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    CORN_KEY,
    itemWire({
      itemKey: CORN_KEY,
      barcode: '96385074',
      name: 'Old Corn',
      updatedAt: 500
    })
  );
  // Corn is written before pull starts (pending in the baseline snapshot).
  assert.equal((await repo.updateItem(CORN_KEY, { name: 'Fresh Corn' })).ok, true);

  const outbox = new Outbox({ store });
  const sent: string[] = [];
  const auth = { activeDid: ALICE } as unknown as AuthSessionService;
  const flushTransport = {
    putRecord: async (
      _agent: SpaceAgentLike,
      _spaceUri: string,
      input: PutTransportRecordInput
    ) => {
      sent.push(input.recordKey);
      return {
        uri: `at://${ALICE}/${input.collection}/${input.recordKey}`,
        cid: 'bafyfake'
      };
    },
    deleteRecord: async (
      _agent: SpaceAgentLike,
      _spaceUri: string,
      input: DeleteTransportRecordInput
    ) => {
      sent.push(input.recordKey);
    }
  } as unknown as SpaceTransport;
  const flusher = createOutboxFlusher({ scope: prodAlice, outbox, transport: flushTransport, auth });

  const transport = new FakePullTransport([active(ALICE)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(
      ALICE,
      CORN_KEY,
      itemWire({
        itemKey: CORN_KEY,
        barcode: '96385074',
        name: 'Stale Server Corn',
        updatedAt: 500
      })
    )
  ]);
  const originalListRecordPage = transport.listRecordPage.bind(transport);
  let injected = false;
  transport.listRecordPage = async (agent, spaceUri, options) => {
    if (!injected) {
      injected = true;
      // Oats is written during the listing, then both local writes are flushed
      // and acknowledged before pull reconciles against the stale listing.
      assert.equal((await repo.updateItem(OATS_KEY, { name: 'Fresh Oats' })).ok, true);
      const flushed = await flusher.flush();
      assert.deepEqual(flushed, { acked: 2, failed: 0, stopped: null });
    }
    return originalListRecordPage(agent, spaceUri, options);
  };

  const summary = await pull(store, transport, { onRefold: () => repo.refresh() });
  assert.equal(summary.status, 'ok');
  assert.equal(summary.protected, 2, 'both acknowledged local writes are protected');
  assert.equal(summary.upserted, 0);
  assert.equal(summary.deleted, 0);
  assert.equal(sent.length, 2);
  assert.deepEqual(await outbox.list(prodAlice), []);

  const cachedOats = parseCachedSpaceRecord(
    JSON.parse((await store.get(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY)))!)
  );
  assert.equal((cachedOats?.record as WireItemRecord).name, 'Fresh Oats');
  const cachedCorn = parseCachedSpaceRecord(
    JSON.parse((await store.get(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, CORN_KEY)))!)
  );
  assert.equal((cachedCorn?.record as WireItemRecord).name, 'Fresh Corn');
  const view = await repo.loadView();
  assert.equal(view.data.items.find((item) => item.id === OATS_KEY)?.name, 'Fresh Oats');
  assert.equal(view.data.items.find((item) => item.id === CORN_KEY)?.name, 'Fresh Corn');
});

test('storage write failure rolls back staged cache changes and reports failed', async () => {
  const inner = new InMemoryKeyValueStore();
  const seedKey = cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, CORN_KEY);
  await putCached(inner, prodAlice, ALICE, CORN_KEY, itemWire({ itemKey: CORN_KEY, name: 'Corn' }));

  let writes = 0;
  const store: KeyValueStore = {
    get: (key) => inner.get(key),
    put: async (key, value) => {
      writes += 1;
      if (key === cachedRecordKey(prodAlice, BOB, PANTRY_ITEM_NSID, OATS_KEY)) {
        throw new Error('disk full');
      }
      await inner.put(key, value);
    },
    delete: (key) => inner.delete(key),
    listKeys: (prefix) => inner.listKeys(prefix),
    clearPrefix: (prefix) => inner.clearPrefix(prefix)
  };

  // Puts run sorted by cache key: Alice's Oats put applies first, then Bob's
  // put throws before Alice's stale Corn delete runs; rollback must undo the
  // applied put and leave the previous cache intact.
  const transport = new FakePullTransport([active(ALICE), active(BOB)]);
  transport.setCollection(ALICE, PANTRY_ITEM_NSID, [
    listed(ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }))
  ]);
  transport.setCollection(BOB, PANTRY_ITEM_NSID, [
    listed(BOB, OATS_KEY, itemWire({ updatedAt: 2000 }))
  ]);

  let refoldCalls = 0;
  const summary = await pull(store, transport, {
    onRefold: () => {
      refoldCalls += 1;
    }
  });
  assert.equal(summary.status, 'failed');
  assert.equal(summary.failures.at(-1)!.kind, 'storage');
  assert.equal(summary.upserted, 0);
  assert.equal(summary.deleted, 0);
  assert.equal(refoldCalls, 0);
  assert.ok(writes >= 1);
  // Prior cache is restored: stale Corn record still exists and no partial writes remain.
  assert.ok(await inner.get(seedKey));
  const keys = await cachedKeys(inner, prodAlice);
  assert.deepEqual(
    keys.sort(),
    [seedKey].sort(),
    'no staged put or delete survives rollback'
  );
});
