import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID,
  PANTRY_NSIDS,
  PANTRY_SHOPPING_PICK_NSID,
  PANTRY_SPACE_NSID
} from '../src/lib/shared/records.ts';
import type { PantryCollection } from '../src/lib/shared/records.ts';
import type {
  WireItemRecord,
  WireMovementRecord,
  WireShoppingPickRecord,
  WireRecord
} from '../src/lib/atproto/records.ts';
import type {
  SpaceAgentLike,
  SpaceTransport,
  TransportListResult
} from '../src/lib/atproto/transport.ts';
import { nextTid } from '../src/lib/shared/tid.ts';
import { barcodeItemKey, isManualItemKey } from '../src/lib/shared/keys.ts';
import { InMemoryKeyValueStore, type KeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import { cachePrefix, type SyncScope } from '../src/lib/sync/namespaces.ts';
import {
  CACHED_SPACE_RECORD_VERSION,
  cachedRecordKey,
  createSharedPantryRepository,
  type CachedSpaceRecord,
  type SharedPantryRepository
} from '../src/lib/repository/sharedPantryRepository.ts';
import type { RepositoryResult } from '../src/lib/repository/pantryRepository.ts';
import {
  OWN_RECORDS_EXPORT_KIND,
  OWN_RECORDS_EXPORT_VERSION,
  collectOwnRecords,
  exportOwnRecords,
  fetchOwnTransportRecords,
  ownRecordUri,
  ownRecordsFilename,
  parseOwnRecordsBackup,
  readOwnCachedRecords,
  reSeedNewSpace,
  resolveFoldedViewData,
  serializeOwnRecordsBackup
} from '../src/lib/sync/exit.ts';

const OATS_BARCODE = '4006381333931';
const CORN_BARCODE = '96385074';
const RICE_BARCODE = '036000291452';
const OATS_KEY = barcodeItemKey(OATS_BARCODE)!;
const CORN_KEY = barcodeItemKey(CORN_BARCODE)!;
const RICE_KEY = barcodeItemKey(RICE_BARCODE)!;

const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
const SPACE_NEW = 'at:space/did:plc:alice/xyz.grrrck.pantry.space/newhome';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const prodAlice: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_A };
const prodAliceNewSpace: SyncScope = {
  profile: 'prod',
  accountDid: ALICE,
  spaceUri: SPACE_NEW
};

function fixedRandom(byte = 1) {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

function unwrap<T>(result: RepositoryResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`);
  return (result as { ok: true; value: T }).value;
}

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
    barcode: OATS_BARCODE,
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

async function snapshotStore(store: KeyValueStore): Promise<Array<[string, string | undefined]>> {
  const keys = await store.listKeys('');
  const snapshot: Array<[string, string | undefined]> = [];
  for (const key of keys) snapshot.push([key, await store.get(key)]);
  return snapshot;
}

function makeRepo(
  store: KeyValueStore,
  scope: SyncScope = prodAlice,
  options: { now?: () => number; random?: (length: number) => Uint8Array } = {}
): SharedPantryRepository {
  return createSharedPantryRepository({
    store,
    scope,
    now: options.now ?? (() => 5_000),
    random: options.random ?? fixedRandom(3)
  });
}

function makeAgent(did = ALICE): SpaceAgentLike & { accessToken: string } {
  return {
    did,
    accessToken: 'super-secret-token',
    fetchHandler: async () => {
      throw new Error('live agent fetch is forbidden in tests');
    }
  };
}

function fakeTransport(
  handler: (
    agent: SpaceAgentLike,
    spaceUri: string,
    options?: { authorDid?: string; collection?: string; signal?: AbortSignal }
  ) => Promise<TransportListResult>
): SpaceTransport {
  return {
    listAllRecords: handler
  } as unknown as SpaceTransport;
}

test('own-record export works offline from cache, excludes other authors, and is parseable JSON', async () => {
  const store = new InMemoryKeyValueStore();
  const aliceMovementKey = tid(2_000);
  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1_500, name: 'Alice Oats' }));
  await putCached(
    store,
    prodAlice,
    ALICE,
    aliceMovementKey,
    movementWire({ delta: 2, timestamp: 2_000 })
  );
  await putCached(store, prodAlice, ALICE, OATS_KEY, pickWire({ selected: true, timestamp: 2_100 }));
  // Bob's records share the same scope cache but must never enter Alice's export.
  await putCached(
    store,
    prodAlice,
    BOB,
    CORN_KEY,
    itemWire({
      itemKey: CORN_KEY,
      barcode: CORN_BARCODE,
      name: "Bob's Corn",
      updatedAt: 1_800
    })
  );
  await putCached(
    store,
    prodAlice,
    BOB,
    tid(2_500),
    movementWire({ itemKey: CORN_KEY, itemName: "Bob's Corn", delta: 5, timestamp: 2_500 })
  );
  const before = await snapshotStore(store);

  const exportedAt = 1_700_000_000_000;
  const backup = await exportOwnRecords({ store, scope: prodAlice, now: exportedAt });

  assert.equal(backup.version, OWN_RECORDS_EXPORT_VERSION);
  assert.equal(backup.kind, OWN_RECORDS_EXPORT_KIND);
  assert.equal(backup.exportedAt, new Date(exportedAt).toISOString());
  assert.equal(backup.profile, 'prod');
  assert.equal(backup.accountDid, ALICE);
  assert.equal(backup.spaceUri, SPACE_A);
  assert.deepEqual(backup.schema, PANTRY_NSIDS);
  assert.equal(backup.partial, false);
  assert.deepEqual(backup.warnings, []);
  assert.equal(backup.records.length, 3);
  assert.deepEqual(
    backup.records.map((entry) => [entry.authorDid, entry.collection, entry.recordKey]),
    [
      [ALICE, PANTRY_ITEM_NSID, OATS_KEY],
      [ALICE, PANTRY_MOVEMENT_NSID, aliceMovementKey],
      [ALICE, PANTRY_SHOPPING_PICK_NSID, OATS_KEY]
    ]
  );
  assert.equal(
    backup.records.every((entry) => entry.authorDid === ALICE),
    true,
    'foreign-authored records are excluded'
  );
  for (const entry of backup.records) {
    assert.equal(entry.uri, ownRecordUri(ALICE, entry.collection, entry.recordKey));
    assert.match(entry.uri, /^at:\/\/did:plc:alice\/xyz\.grrrck\.pantry\./);
    assert.equal(entry.record.$type, entry.collection);
  }
  const itemEntry = backup.records.find((entry) => entry.collection === PANTRY_ITEM_NSID)!;
  assert.deepEqual(itemEntry.record, itemWire({ updatedAt: 1_500, name: 'Alice Oats' }));

  const json = serializeOwnRecordsBackup(backup);
  assert.deepEqual(JSON.parse(json), backup);
  assert.equal(json.includes('did:plc:bob'), false, 'no other author metadata leaks into JSON');
  assert.equal(json.includes('super-secret'), false);
  assert.equal(json.includes('accessToken'), false);
  assert.deepEqual(parseOwnRecordsBackup(json), backup);
  assert.deepEqual(parseOwnRecordsBackup(JSON.parse(json)), backup);

  // Export is read-only: cache entries are untouched.
  assert.deepEqual(await snapshotStore(store), before);
  assert.equal(
    ownRecordsFilename('prod', exportedAt),
    'pantry-prod-own-records-2023-11-14.json'
  );

  const cached = await readOwnCachedRecords(store, prodAlice);
  assert.equal(cached.complete, true);
  assert.equal(cached.records.every((entry) => entry.authorDid === ALICE), true);
  assert.equal(cached.records.length, 3);
});

test('transport failure falls back to the cached own-records copy without throwing', async () => {
  const store = new InMemoryKeyValueStore();
  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1_500 }));
  await putCached(store, prodAlice, BOB, CORN_KEY, itemWire({ itemKey: CORN_KEY, barcode: CORN_BARCODE }));
  const before = await snapshotStore(store);
  const agent = makeAgent();

  const failing = fakeTransport(async () => {
    throw new Error('Space is unavailable');
  });
  const collected = await collectOwnRecords({
    store,
    scope: prodAlice,
    transport: failing,
    agent
  });
  assert.equal(collected.transportStatus, 'failed');
  assert.equal(collected.partial, true);
  assert.equal(collected.records.length, 1);
  assert.equal(collected.records[0].authorDid, ALICE);
  assert.match(collected.warnings.join('\n'), /Space is unavailable/);

  const backup = await exportOwnRecords({
    store,
    scope: prodAlice,
    transport: failing,
    agent,
    now: 1_700_000_000_000
  });
  assert.equal(backup.partial, true);
  assert.equal(backup.records.length, 1);
  assert.equal(backup.records[0].recordKey, OATS_KEY);
  assert.match(backup.warnings.join('\n'), /Space transport unavailable/);
  const json = serializeOwnRecordsBackup(backup);
  assert.equal(json.includes('super-secret-token'), false);
  assert.equal(json.includes('fetchHandler'), false);
  assert.deepEqual(parseOwnRecordsBackup(json), backup);
  assert.deepEqual(await snapshotStore(store), before);

  const direct = await fetchOwnTransportRecords(failing, agent, SPACE_A, ALICE);
  assert.equal(direct.records.length, 0);
  assert.match(direct.error ?? '', /Space is unavailable/);
  assert.deepEqual(direct.failures, []);
});

test('transport fetch merges own records, filters foreign authors, and reports partial failures', async () => {
  const store = new InMemoryKeyValueStore();
  await putCached(
    store,
    prodAlice,
    ALICE,
    OATS_KEY,
    itemWire({ updatedAt: 1_000, name: 'Cached older name' })
  );
  const transportOnlyMovement = tid(3_000);
  const cachedNewerPickKey = OATS_KEY;
  await putCached(
    store,
    prodAlice,
    ALICE,
    cachedNewerPickKey,
    pickWire({ selected: true, timestamp: 4_000 })
  );

  const result: TransportListResult = {
    records: [
      {
        authorDid: ALICE,
        collection: PANTRY_ITEM_NSID,
        recordKey: OATS_KEY,
        uri: 'at://did:plc:alice/xyz.grrrck.pantry.item/from-transport',
        cid: 'bafyitem',
        value: itemWire({ updatedAt: 2_000, name: 'Transport newer name' })
      },
      {
        authorDid: ALICE,
        collection: PANTRY_MOVEMENT_NSID,
        recordKey: transportOnlyMovement,
        value: movementWire({ timestamp: 3_000, delta: 3 })
      },
      {
        authorDid: ALICE,
        collection: PANTRY_SHOPPING_PICK_NSID,
        recordKey: cachedNewerPickKey,
        value: pickWire({ selected: false, timestamp: 1_000 })
      },
      // A misbehaving transport must not leak another author into the export.
      {
        authorDid: BOB,
        collection: PANTRY_ITEM_NSID,
        recordKey: CORN_KEY,
        value: itemWire({ itemKey: CORN_KEY, barcode: CORN_BARCODE, name: 'Bob!' })
      }
    ],
    failures: [],
    skipped: []
  };
  const okTransport = fakeTransport(async (agent, spaceUri, options) => {
    assert.equal(agent.did, ALICE);
    assert.equal(spaceUri, SPACE_A);
    assert.equal(options?.authorDid, ALICE);
    return result;
  });
  const backup = await exportOwnRecords({
    store,
    scope: prodAlice,
    transport: okTransport,
    agent: makeAgent(),
    now: 1_700_000_000_000
  });
  assert.equal(backup.partial, false);
  assert.equal(backup.records.every((entry) => entry.authorDid === ALICE), true);

  const item = backup.records.find(
    (entry) => entry.collection === PANTRY_ITEM_NSID && entry.recordKey === OATS_KEY
  )!;
  // Transport record is newer by updatedAt, so it wins; its URI/cid metadata is kept.
  assert.equal((item.record as WireItemRecord).name, 'Transport newer name');
  assert.equal(item.cid, 'bafyitem');
  assert.equal(item.uri, 'at://did:plc:alice/xyz.grrrck.pantry.item/from-transport');

  // Cache pick is newer by timestamp, so the unflushed local selection wins.
  const pick = backup.records.find((entry) => entry.collection === PANTRY_SHOPPING_PICK_NSID)!;
  assert.equal((pick.record as WireShoppingPickRecord).selected, true);
  assert.equal((pick.record as WireShoppingPickRecord).timestamp, 4_000);

  // Transport-only record is included even though it is absent from cache.
  assert.ok(
    backup.records.some(
      (entry) =>
        entry.collection === PANTRY_MOVEMENT_NSID && entry.recordKey === transportOnlyMovement
    )
  );
  assert.equal(backup.records.length, 3);

  const partialResult: TransportListResult = {
    records: [],
    failures: [
      {
        authorDid: ALICE,
        collection: PANTRY_MOVEMENT_NSID,
        error: { name: 'TransportError', kind: 'transient', message: 'partial outage' } as never
      }
    ],
    skipped: []
  };
  const partialTransport = fakeTransport(async () => partialResult);
  const partial = await collectOwnRecords({
    store,
    scope: prodAlice,
    transport: partialTransport,
    agent: makeAgent()
  });
  assert.equal(partial.transportStatus, 'ok');
  assert.equal(partial.partial, true);
  assert.equal(partial.records.length, 2);
  assert.match(partial.warnings.join('\n'), /partial outage/);
});

test('transport malformed own-author records are skipped with warnings and mark the export partial', async () => {
  const store = new InMemoryKeyValueStore();
  const validMovement = tid(3_000);
  const transport = fakeTransport(async () => ({
    records: [
      {
        authorDid: ALICE,
        collection: PANTRY_ITEM_NSID,
        recordKey: OATS_KEY,
        value: { ...itemWire(), itemKey: 'not a valid item key' } as never
      },
      {
        authorDid: ALICE,
        collection: PANTRY_ITEM_NSID,
        recordKey: 'bad key with spaces',
        value: itemWire()
      },
      {
        authorDid: ALICE,
        collection: 'xyz.grrrck.pantry.unknown' as never,
        recordKey: OATS_KEY,
        value: itemWire()
      },
      {
        authorDid: ALICE,
        collection: PANTRY_MOVEMENT_NSID,
        recordKey: validMovement,
        value: movementWire({ timestamp: 3_000 })
      }
    ],
    failures: [],
    skipped: []
  }));

  const direct = await fetchOwnTransportRecords(transport, makeAgent(), SPACE_A, ALICE);
  assert.equal(direct.error, undefined);
  assert.equal(direct.records.length, 1);
  assert.equal(direct.records[0].recordKey, validMovement);
  assert.equal(direct.skipped.length, 3);
  assert.equal(
    direct.skipped.every((entry) => entry.authorDid === ALICE && entry.reason),
    true
  );

  const backup = await exportOwnRecords({
    store,
    scope: prodAlice,
    transport,
    agent: makeAgent(),
    now: 1_700_000_000_000
  });
  assert.equal(backup.partial, true);
  assert.equal(backup.records.length, 1);
  assert.equal(backup.records[0].recordKey, validMovement);
  assert.match(backup.warnings.join('\n'), /Transport skipped 3 invalid record/);
  const json = serializeOwnRecordsBackup(backup);
  assert.deepEqual(parseOwnRecordsBackup(json), backup);
});

test('corrupt, malformed, and invalid cached entries make the own-records export partial', async () => {
  const store = new InMemoryKeyValueStore();
  const validMovement = tid(2_000);
  await putCached(
    store,
    prodAlice,
    ALICE,
    validMovement,
    movementWire({ timestamp: 2_000 })
  );
  const prefix = cachePrefix(prodAlice);
  await store.put(`${prefix}corrupt`, '{not json');
  await store.put(
    `${prefix}malformed`,
    JSON.stringify({ version: CACHED_SPACE_RECORD_VERSION, authorDid: ALICE })
  );
  await store.put(
    `${prefix}invalid`,
    JSON.stringify({
      version: CACHED_SPACE_RECORD_VERSION,
      authorDid: ALICE,
      collection: PANTRY_ITEM_NSID,
      recordKey: 'bad key with spaces',
      record: itemWire()
    })
  );

  const cached = await readOwnCachedRecords(store, prodAlice);
  assert.equal(cached.complete, false);
  assert.equal(cached.records.length, 1);
  assert.equal(cached.records[0].recordKey, validMovement);
  assert.match(cached.warnings.join('\n'), /corrupt cached record/);
  assert.match(cached.warnings.join('\n'), /malformed cached record/);
  assert.match(cached.warnings.join('\n'), /invalid cached record/);

  const backup = await exportOwnRecords({
    store,
    scope: prodAlice,
    now: 1_700_000_000_000
  });
  assert.equal(backup.partial, true);
  assert.equal(backup.records.length, 1);
  assert.match(backup.warnings.join('\n'), /corrupt cached record/);
  const json = serializeOwnRecordsBackup(backup);
  assert.deepEqual(parseOwnRecordsBackup(json), backup);
});

test('own-record export tolerates cache read failures and marks the export partial', async () => {
  const failingStore: KeyValueStore = {
    async get() {
      throw new Error('storage down');
    },
    async put() {},
    async delete() {},
    async listKeys() {
      throw new Error('storage down');
    },
    async clearPrefix() {}
  };
  const backup = await exportOwnRecords({
    store: failingStore,
    scope: prodAlice,
    now: 1_700_000_000_000
  });
  assert.equal(backup.partial, true);
  assert.deepEqual(backup.records, []);
  assert.match(backup.warnings.join('\n'), /storage down/);
  assert.deepEqual(parseOwnRecordsBackup(serializeOwnRecordsBackup(backup)), backup);
});

test('re-seed fails instead of succeeding with an empty or partial view on storage read errors', async () => {
  for (const mode of ['listKeys', 'get'] as const) {
    const inner = new InMemoryKeyValueStore();
    const failingStore: KeyValueStore = {
      async listKeys(prefix) {
        if (mode === 'listKeys') throw new Error('storage down');
        if (mode === 'get') return ['pantry-prod-sync-v1/cache/seed'];
        return inner.listKeys(prefix);
      },
      async get(key) {
        if (mode === 'get') throw new Error('storage down');
        return inner.get(key);
      },
      async put(key, value) {
        return inner.put(key, value);
      },
      async delete(key) {
        return inner.delete(key);
      },
      async clearPrefix(prefix) {
        return inner.clearPrefix(prefix);
      }
    };
    const oldRepo = makeRepo(failingStore);
    await assert.rejects(
      () => resolveFoldedViewData(oldRepo),
      /storage down/,
      `resolveFoldedViewData must reject when ${mode} fails`
    );
    const newStore = new InMemoryKeyValueStore();
    const newRepo = makeRepo(newStore, prodAliceNewSpace, { now: () => 9_000 });
    const result = await reSeedNewSpace(newRepo, oldRepo, {
      operationId: `reseed-storage-${mode}`,
      now: () => 9_000,
      random: fixedRandom(9)
    });
    assert.equal(result.ok, false, `re-seed must fail when ${mode} fails`);
    if (!result.ok) {
      assert.equal(result.error.code, 'storage');
      assert.match(result.error.message, /storage down/);
    }
    assert.deepEqual(await snapshotStore(newStore), [], 'failed re-seed writes nothing');
  }
});

test('parseOwnRecordsBackup rejects malformed JSON, foreign authors, and invalid records', async () => {
  const store = new InMemoryKeyValueStore();
  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1_500 }));
  const backup = await exportOwnRecords({
    store,
    scope: prodAlice,
    now: 1_700_000_000_000
  });
  const json = serializeOwnRecordsBackup(backup);
  const parsed = JSON.parse(json);

  assert.equal(parseOwnRecordsBackup('{not json'), null);
  assert.equal(parseOwnRecordsBackup(null), null);
  assert.equal(parseOwnRecordsBackup({ ...parsed, version: 99 }), null);
  assert.equal(parseOwnRecordsBackup({ ...parsed, kind: 'other' }), null);
  assert.equal(parseOwnRecordsBackup({ ...parsed, schema: { ...parsed.schema, item: 'x' } }), null);
  assert.equal(
    parseOwnRecordsBackup({
      ...parsed,
      records: [{ ...parsed.records[0], authorDid: BOB }]
    }),
    null,
    'a backup claiming another author is rejected'
  );
  assert.equal(
    parseOwnRecordsBackup({
      ...parsed,
      records: [{ ...parsed.records[0], record: { ...parsed.records[0].record, $type: PANTRY_MOVEMENT_NSID } }]
    }),
    null
  );
  assert.equal(
    parseOwnRecordsBackup({
      ...parsed,
      records: [{ ...parsed.records[0], recordKey: 'bad key with spaces' }]
    }),
    null
  );
});

test('re-seed new Space writes usable own records for every visible item and preserves old Space data', async () => {
  const oldStore = new InMemoryKeyValueStore();
  const manualKey = 'manual-01ARZ3NDEKTSV4RRFFQ69G5FAV';
  assert.equal(isManualItemKey(manualKey), true);
  await putCached(oldStore, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1_500 }));
  await putCached(
    oldStore,
    prodAlice,
    ALICE,
    tid(2_000),
    movementWire({ itemKey: OATS_KEY, itemName: 'Oats', delta: 1, timestamp: 2_000 })
  );
  await putCached(
    oldStore,
    prodAlice,
    BOB,
    OATS_KEY,
    itemWire({ updatedAt: 1_800, name: "Bob's Oats" })
  );
  await putCached(
    oldStore,
    prodAlice,
    BOB,
    tid(2_500),
    movementWire({ itemKey: OATS_KEY, itemName: "Bob's Oats", delta: 2, timestamp: 2_500 })
  );
  // Visible zero-quantity barcode item authored by Bob.
  await putCached(
    oldStore,
    prodAlice,
    BOB,
    CORN_KEY,
    itemWire({
      itemKey: CORN_KEY,
      barcode: CORN_BARCODE,
      name: 'Corn',
      updatedAt: 1_600
    })
  );
  // Manual item (barcode-free) with quantity folded from Alice.
  await putCached(
    oldStore,
    prodAlice,
    ALICE,
    manualKey,
    itemWire({ itemKey: manualKey, barcode: undefined, name: 'Farmers market berries', updatedAt: 1_700 })
  );
  await putCached(
    oldStore,
    prodAlice,
    ALICE,
    tid(2_600),
    movementWire({
      itemKey: manualKey,
      itemName: 'Farmers market berries',
      delta: 4,
      timestamp: 2_600
    })
  );
  // Tombstoned item is hidden from the folded view and must not be re-seeded.
  await putCached(
    oldStore,
    prodAlice,
    BOB,
    RICE_KEY,
    itemWire({
      itemKey: RICE_KEY,
      barcode: RICE_BARCODE,
      name: 'Deleted rice',
      updatedAt: 1_900,
      deleted: true
    })
  );
  const oldBefore = await snapshotStore(oldStore);
  const oldRepo = makeRepo(oldStore);
  const oldView = await oldRepo.loadView();
  assert.equal(oldView.data.items.length, 3);
  assert.equal(oldView.data.items.find((item) => item.id === OATS_KEY)?.quantity, 3);
  assert.equal(oldView.data.items.find((item) => item.id === CORN_KEY)?.quantity, 0);

  const newStore = new InMemoryKeyValueStore();
  const newRepo = makeRepo(newStore, prodAliceNewSpace, { now: () => 9_000 });
  const result = unwrap(
    await reSeedNewSpace(newRepo, oldRepo, {
      operationId: 'exit-reseed-1',
      now: () => 9_000,
      random: fixedRandom(9)
    })
  );
  assert.equal(result.items, 3);
  assert.equal(result.createdItems, 3);
  assert.equal(result.mergedItems, 0);
  assert.equal(result.movements, 2);
  assert.equal(result.unitsAdded, 7);
  assert.equal(result.zeroQuantityItems, 1);

  const newView = await newRepo.loadView();
  assert.equal(newView.data.items.length, 3);
  const byName = new Map(newView.data.items.map((item) => [item.name, item]));
  assert.equal(byName.get("Bob's Oats")?.quantity, 3);
  assert.equal(byName.get("Bob's Oats")?.id, OATS_KEY);
  assert.equal(byName.get('Corn')?.quantity, 0);
  assert.equal(byName.get('Corn')?.id, CORN_KEY);
  const manual = byName.get('Farmers market berries');
  assert.ok(manual);
  assert.equal(manual!.id, manualKey, 'shared manual item keeps its stable key in the new Space');
  assert.equal(isManualItemKey(manual!.id), true);
  assert.equal(manual!.quantity, 4);
  assert.equal(newView.data.items.some((item) => item.id === RICE_KEY), false);
  assert.equal(newView.data.movements.length, 2);
  assert.equal(newView.data.movements.every((movement) => movement.source === 'manual'), true);

  // New Space records are all authored by Alice with valid keys/URIs.
  const cached = await readOwnCachedRecords(newStore, prodAliceNewSpace);
  assert.equal(cached.records.length, 5, '3 metadata records + 2 movements');
  assert.equal(cached.records.every((entry) => entry.authorDid === ALICE), true);
  assert.equal(
    cached.records.every((entry) => entry.record.$type !== (PANTRY_SPACE_NSID as string)),
    true
  );

  // Old Space cache and folded view remain unchanged.
  assert.deepEqual(await snapshotStore(oldStore), oldBefore);
  assert.deepEqual((await oldRepo.loadView()).data, oldView.data);

  // Repeating the same operation id is idempotent; folded-view/PantryData sources also work.
  const repeat = unwrap(
    await reSeedNewSpace(newRepo, oldView, { operationId: 'exit-reseed-1', now: () => 9_000 })
  );
  assert.equal(repeat.alreadyApplied, true);
  assert.equal((await newRepo.loadView()).data.items.length, 3);
  const fromData = await resolveFoldedViewData(oldView.data);
  assert.deepEqual(fromData, oldView.data);
  const fromView = await resolveFoldedViewData(oldView);
  assert.deepEqual(fromView, oldView.data);
  const bad = await reSeedNewSpace(newRepo, { items: 'nope' } as never, { operationId: 'x' });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.code, 'invalid-input');
  const emptyOp = await reSeedNewSpace(newRepo, oldView, { operationId: '' });
  assert.equal(emptyOp.ok, false);
});
