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
import { barcodeItemKey } from '../src/lib/shared/keys.ts';
import { nextTid } from '../src/lib/shared/tid.ts';
import { InMemoryKeyValueStore, type KeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import { cacheKey, type SyncScope } from '../src/lib/sync/namespaces.ts';
import {
  CACHED_SPACE_RECORD_VERSION,
  cachedRecordKey,
  createSharedPantryRepository,
  parseCachedSpaceRecord,
  type CachedSpaceRecord
} from '../src/lib/repository/sharedPantryRepository.ts';
import { stockStatus } from '../src/lib/pantry.ts';
import type { PantryData, PantryItem } from '../src/lib/types.ts';
import type { SharedPantryView } from '../src/lib/shared/view.ts';

const OATS_KEY = barcodeItemKey('4006381333931')!;
const CORN_KEY = barcodeItemKey('96385074')!;
const RICE_KEY = barcodeItemKey('036000291452')!;

const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
const SPACE_B = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/cabin';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';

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

function byId(items: PantryItem[], id: string): PantryItem {
  const item = items.find((entry) => entry.id === id);
  assert.ok(item, `expected item ${id}`);
  return item;
}

test('cache wire records map to domain and fold into a PantryData view', async () => {
  const store = new InMemoryKeyValueStore();
  const repo = createSharedPantryRepository({ store, scope: prodAlice });

  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1500 }));
  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(2000),
    movementWire({ delta: 5, timestamp: 2000, source: 'scan' })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(3000),
    movementWire({ delta: -2, timestamp: 3000, source: 'manual' })
  );

  const view = await repo.loadView();
  assert.equal(view.data.version, 1);
  assert.equal(view.data.items.length, 1);
  const item = byId(view.data.items, OATS_KEY);
  assert.equal(item.name, 'Oats');
  assert.equal(item.quantity, 3);
  assert.equal(item.createdAt, 2000);
  assert.equal(item.updatedAt, 3000);
  assert.equal(stockStatus(item), 'ok');

  assert.deepEqual(
    view.data.movements.map((movement) => [movement.id, movement.delta, movement.quantityAfter]),
    [
      [`${ALICE}/${tid(3000)}`, -2, 3],
      [`${ALICE}/${tid(2000)}`, 5, 5]
    ]
  );

  const loaded = await repo.load();
  assert.deepEqual(loaded, view.data);

  const found = await repo.findByBarcode('4006381333931');
  assert.equal(found?.id, OATS_KEY);
  assert.equal(await repo.findByBarcode('000000000000'), undefined);
  assert.equal(await repo.findByBarcode('not a barcode'), undefined);
});

test('multiple authors fold movements together and merge metadata deterministically', async () => {
  const store = new InMemoryKeyValueStore();
  const repo = createSharedPantryRepository({ store, scope: prodAlice });

  await putCached(
    store,
    prodAlice,
    ALICE,
    OATS_KEY,
    itemWire({ name: 'My Oats', nameEdited: true, updatedAt: 1000 })
  );
  await putCached(
    store,
    prodAlice,
    BOB,
    OATS_KEY,
    itemWire({ name: 'Oats', brand: 'BobCo', lowThreshold: 2, updatedAt: 2000 })
  );

  // Same record key from two authors must not collide in the cache.
  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(1000),
    movementWire({ delta: 2, timestamp: 1000 })
  );
  await putCached(
    store,
    prodAlice,
    BOB,
    tid(1000),
    movementWire({ delta: 3, timestamp: 2000 })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(3000),
    movementWire({ delta: -1, timestamp: 3000, source: 'manual' })
  );

  const view = await repo.loadView();
  const item = byId(view.data.items, OATS_KEY);
  assert.equal(item.name, 'My Oats', 'typed name survives later metadata enrichment');
  assert.equal(item.brand, 'BobCo');
  assert.equal(item.lowThreshold, 2);
  assert.equal(item.quantity, 4);
  assert.equal(view.data.movements.length, 3);
});

test('tombstoned metadata hides the item while folded movement history remains', async () => {
  const store = new InMemoryKeyValueStore();
  const repo = createSharedPantryRepository({ store, scope: prodAlice });

  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }));
  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(1500),
    movementWire({ delta: 5, timestamp: 1500 })
  );
  await putCached(
    store,
    prodAlice,
    BOB,
    OATS_KEY,
    itemWire({ updatedAt: 3000, deleted: true })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    OATS_KEY,
    pickWire({ itemKey: OATS_KEY, selected: true, timestamp: 3000 })
  );

  const view = await repo.loadView();
  assert.deepEqual(view.data.items, []);
  assert.deepEqual(view.selectedShoppingIds, [], 'picks resolve only against visible items');
  assert.equal(view.data.movements.length, 1);
  assert.equal(view.data.movements[0].delta, 5);
  assert.equal(await repo.findByBarcode('4006381333931'), undefined);
});

test('shopping picks resolve latest selection per key against visible items', async () => {
  const store = new InMemoryKeyValueStore();
  const repo = createSharedPantryRepository({ store, scope: prodAlice });

  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ itemKey: OATS_KEY }));
  await putCached(
    store,
    prodAlice,
    ALICE,
    CORN_KEY,
    itemWire({
      itemKey: CORN_KEY,
      name: 'Corn',
      barcode: '96385074'
    })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    RICE_KEY,
    itemWire({
      itemKey: RICE_KEY,
      name: 'Rice',
      barcode: '036000291452',
      deleted: true
    })
  );

  await putCached(
    store,
    prodAlice,
    ALICE,
    OATS_KEY,
    pickWire({ itemKey: OATS_KEY, selected: true, timestamp: 1000 })
  );
  await putCached(
    store,
    prodAlice,
    BOB,
    OATS_KEY,
    pickWire({ itemKey: OATS_KEY, selected: false, timestamp: 2000 })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    CORN_KEY,
    pickWire({ itemKey: CORN_KEY, selected: true, timestamp: 1000 })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    RICE_KEY,
    pickWire({ itemKey: RICE_KEY, selected: true, timestamp: 1000 })
  );

  const view = await repo.loadView();
  assert.deepEqual(view.selectedShoppingIds, [CORN_KEY], 'deselected and hidden items are excluded');
  const seen: SharedPantryView[] = [];
  const unsubscribe = repo.subscribeView((next) => seen.push(next));
  const refreshed = await repo.refresh();
  unsubscribe();
  assert.deepEqual(seen.at(-1)?.selectedShoppingIds, [CORN_KEY]);
  assert.deepEqual(refreshed.selectedShoppingIds, [CORN_KEY]);
});

test('cache namespaces isolate profile, account DID, and Space URI', async () => {
  const store = new InMemoryKeyValueStore();
  const prodAliceRepo = createSharedPantryRepository({ store, scope: prodAlice });
  const devAliceRepo = createSharedPantryRepository({ store, scope: devAlice });
  const prodBobRepo = createSharedPantryRepository({ store, scope: prodBob });
  const cabinRepo = createSharedPantryRepository({ store, scope: prodAliceCabin });

  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ itemKey: OATS_KEY }));
  await putCached(
    store,
    devAlice,
    ALICE,
    OATS_KEY,
    itemWire({ itemKey: OATS_KEY, name: 'Dev Oats' })
  );
  await putCached(
    store,
    prodBob,
    BOB,
    CORN_KEY,
    itemWire({ itemKey: CORN_KEY, name: 'Bob Corn', barcode: '96385074' })
  );
  await putCached(
    store,
    prodAliceCabin,
    ALICE,
    RICE_KEY,
    itemWire({ itemKey: RICE_KEY, name: 'Cabin Rice', barcode: '036000291452' })
  );

  // The same author/record key in another scope gets a distinct cache key.
  assert.notEqual(
    cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY),
    cachedRecordKey(devAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY)
  );

  const prodData = await prodAliceRepo.load();
  assert.deepEqual(
    prodData.items.map((item) => item.id),
    [OATS_KEY]
  );
  assert.equal(prodData.items[0].name, 'Oats');

  const devData = await devAliceRepo.load();
  assert.deepEqual(
    devData.items.map((item) => [item.id, item.name]),
    [[OATS_KEY, 'Dev Oats']]
  );

  const bobData = await prodBobRepo.load();
  assert.deepEqual(
    bobData.items.map((item) => [item.id, item.name]),
    [[CORN_KEY, 'Bob Corn']]
  );

  const cabinData = await cabinRepo.load();
  assert.deepEqual(
    cabinData.items.map((item) => [item.id, item.name]),
    [[RICE_KEY, 'Cabin Rice']]
  );
});

test('subscribe is Svelte-compatible and refresh notifies when cache changes', async () => {
  const store = new InMemoryKeyValueStore();
  const repo = createSharedPantryRepository({ store, scope: prodAlice });

  const dataSnapshots: PantryData[] = [];
  const viewSnapshots: SharedPantryView[] = [];
  const unsubscribe = repo.subscribe((data) => dataSnapshots.push(data));
  const unsubscribeView = repo.subscribeView((view) => viewSnapshots.push(view));

  assert.equal(dataSnapshots.length, 1, 'listener is called immediately');
  assert.deepEqual(dataSnapshots[0], { version: 1, items: [], movements: [] });
  assert.equal(viewSnapshots.length, 1);
  assert.deepEqual(viewSnapshots[0].selectedShoppingIds, []);

  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }));
  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(1000),
    movementWire({ itemKey: OATS_KEY, delta: 2, timestamp: 1000 })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    OATS_KEY,
    pickWire({ itemKey: OATS_KEY, selected: true, timestamp: 1000 })
  );

  await repo.refresh();
  assert.equal(dataSnapshots.length, 2);
  assert.equal(dataSnapshots[1].items[0].quantity, 2);
  assert.equal(viewSnapshots.length, 2);
  assert.deepEqual(viewSnapshots[1].selectedShoppingIds, [OATS_KEY]);

  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(5000),
    movementWire({ itemKey: OATS_KEY, delta: -1, timestamp: 5000 })
  );
  await repo.load();
  assert.equal(dataSnapshots.length, 3);
  assert.equal(dataSnapshots[2].items[0].quantity, 1);

  unsubscribe();
  unsubscribeView();
  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(6000),
    movementWire({ itemKey: OATS_KEY, delta: 1, timestamp: 6000 })
  );
  await repo.refresh();
  assert.equal(dataSnapshots.length, 3, 'unsubscribed data listener stops receiving updates');
  assert.equal(viewSnapshots.length, 3, 'unsubscribed view listener stops receiving updates');
});

test('empty and corrupt cache entries are ignored safely', async () => {
  const store = new InMemoryKeyValueStore();
  const repo = createSharedPantryRepository({ store, scope: prodAlice });

  assert.deepEqual(await repo.load(), { version: 1, items: [], movements: [] });
  assert.deepEqual((await repo.loadView()).selectedShoppingIds, []);

  await store.put(cacheKey(prodAlice, 'corrupt-json'), '{not json');
  await store.put(cacheKey(prodAlice, 'corrupt-shape'), JSON.stringify(['nope']));
  await store.put(
    cacheKey(prodAlice, 'wrong-version'),
    JSON.stringify({ ...cachedRecordForTest(itemWire()), version: 2 })
  );
  await store.put(
    cacheKey(prodAlice, 'wrong-collection'),
    JSON.stringify({
      version: 1,
      authorDid: ALICE,
      collection: PANTRY_SHOPPING_PICK_NSID,
      recordKey: OATS_KEY,
      record: itemWire()
    })
  );
  await store.put(
    cacheKey(prodAlice, 'malformed-wire'),
    JSON.stringify({
      version: 1,
      authorDid: ALICE,
      collection: PANTRY_MOVEMENT_NSID,
      recordKey: tid(1000),
      record: { $type: PANTRY_MOVEMENT_NSID, itemKey: OATS_KEY, delta: 5, timestamp: 1000, source: 'scan' }
    })
  );
  await store.put(
    cacheKey(prodAlice, 'non-tid-movement'),
    JSON.stringify({
      version: 1,
      authorDid: ALICE,
      collection: PANTRY_MOVEMENT_NSID,
      recordKey: 'not-a-tid',
      record: movementWire({ itemKey: OATS_KEY, delta: 5, timestamp: 1000 })
    })
  );
  await store.put(
    cacheKey(prodAlice, 'bad-did'),
    JSON.stringify({
      version: 1,
      authorDid: 'not-a-did',
      collection: PANTRY_ITEM_NSID,
      recordKey: OATS_KEY,
      record: itemWire()
    })
  );

  // One valid item and movement still fold while corrupted entries are skipped.
  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1000 }));
  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(2000),
    movementWire({ itemKey: OATS_KEY, delta: 3, timestamp: 2000 })
  );

  const view = await repo.loadView();
  assert.equal(view.data.items.length, 1);
  const item = byId(view.data.items, OATS_KEY);
  assert.equal(item.quantity, 3);
  assert.equal(view.data.movements.length, 1);

  assert.equal(parseCachedSpaceRecord(null), null);
  assert.equal(parseCachedSpaceRecord({ version: 1 }), null);
  assert.deepEqual(parseCachedSpaceRecord(cachedRecordForTest(itemWire()))?.record, itemWire());

  const failingStore: KeyValueStore = {
    async get() {
      throw new Error('read failed');
    },
    async put() {},
    async delete() {},
    async listKeys() {
      throw new Error('list failed');
    },
    async clearPrefix() {}
  };
  const failingRepo = createSharedPantryRepository({ store: failingStore, scope: prodAlice });
  assert.deepEqual(await failingRepo.load(), { version: 1, items: [], movements: [] });
  await assert.rejects(() => failingRepo.loadViewStrict(), /list failed/);
});

function cachedRecordForTest(record: WireRecord): CachedSpaceRecord {
  return {
    version: CACHED_SPACE_RECORD_VERSION,
    authorDid: ALICE,
    collection: record.$type as PantryCollection,
    recordKey: OATS_KEY,
    record
  };
}
