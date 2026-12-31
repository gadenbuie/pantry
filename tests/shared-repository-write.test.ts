import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID,
  PANTRY_SHOPPING_PICK_NSID,
  type PantryCollection
} from '../src/lib/shared/records.ts';
import type {
  WireItemRecord,
  WireMovementRecord,
  WireShoppingPickRecord,
  WireRecord
} from '../src/lib/atproto/records.ts';
import { isValidTid } from '../src/lib/atproto/records.ts';
import { barcodeItemKey, isManualItemKey } from '../src/lib/shared/keys.ts';
import { InMemoryKeyValueStore, type KeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import { cachePrefix, outboxPrefix, type SyncScope } from '../src/lib/sync/namespaces.ts';
import { Outbox, type OutboxEntry, type OutboxPutEntry } from '../src/lib/sync/outbox.ts';
import {
  CACHED_SPACE_RECORD_VERSION,
  cachedRecordKey,
  createSharedPantryRepository,
  parseCachedSpaceRecord,
  type CachedSpaceRecord,
  type SharedPantryRepository
} from '../src/lib/repository/sharedPantryRepository.ts';
import { createSharedShoppingRepository } from '../src/lib/repository/sharedShoppingRepository.ts';
import type { RepositoryResult } from '../src/lib/repository/pantryRepository.ts';
import { buildSeedPlan } from '../src/lib/sync/seed.ts';
import type { PantryItem, QueuedScan } from '../src/lib/types.ts';

const OATS_KEY = barcodeItemKey('4006381333931')!;
const CORN_KEY = barcodeItemKey('96385074')!;
const RICE_KEY = barcodeItemKey('036000291452')!;

const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const prodAlice: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_A };

function fixedRandom(byte = 1) {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

function unwrap<T>(result: RepositoryResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`);
  return (result as { ok: true; value: T }).value;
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

async function cachedRecords(
  store: KeyValueStore,
  scope: SyncScope
): Promise<CachedSpaceRecord[]> {
  const keys = await store.listKeys(cachePrefix(scope));
  const records: CachedSpaceRecord[] = [];
  for (const key of keys) {
    const parsed = parseCachedSpaceRecord(JSON.parse((await store.get(key))!));
    if (parsed) records.push(parsed);
  }
  return records;
}

async function outboxEntries(
  store: KeyValueStore,
  scope: SyncScope,
  now: () => number
): Promise<OutboxEntry[]> {
  return new Outbox({ store, now, random: fixedRandom(2) }).list(scope);
}

function putEntries(entries: OutboxEntry[]): OutboxPutEntry[] {
  return entries.map((entry) => {
    assert.equal(entry.operation, 'put');
    if (entry.operation !== 'put') assert.fail('expected put entry');
    return entry;
  });
}

function makeRepo(
  store: KeyValueStore,
  options: {
    scope?: SyncScope;
    now: () => number;
    random?: (length: number) => Uint8Array;
    onLocalWrite?: () => void;
  }
): SharedPantryRepository {
  return createSharedPantryRepository({
    store,
    scope: options.scope ?? prodAlice,
    now: options.now,
    random: options.random ?? fixedRandom(3),
    ...(options.onLocalWrite ? { onLocalWrite: options.onLocalWrite } : {})
  });
}

function queuedScan(barcode: string, name: string, count: number): QueuedScan {
  return {
    key: barcode,
    barcode,
    name,
    brand: '',
    size: '',
    image: '',
    lowThreshold: 0,
    count,
    nameEdited: false,
    lookupState: 'done',
    createdAt: 1,
    updatedAt: 1
  };
}

function byId(items: PantryItem[], id: string): PantryItem {
  const item = items.find((entry) => entry.id === id);
  assert.ok(item, `expected item ${id}`);
  return item;
}

function assertNoQuantityField(record: unknown): void {
  assert.equal(
    JSON.stringify(record).includes('"quantity"'),
    false,
    'shared records never carry a stored quantity field'
  );
}

test('createItem enqueues metadata and initial movement with stable keys and optimistic view', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 10_000;
  const repo = makeRepo(store, { now: () => now });

  const created = unwrap(
    await repo.createItem(
      { name: ' Oats ', brand: ' Acme ', size: ' 500g ', barcode: '4006381333931', lowThreshold: 2 },
      3,
      'scan'
    )
  );
  assert.equal(created.item.id, OATS_KEY);
  assert.equal(created.item.name, 'Oats');
  assert.equal(created.item.brand, 'Acme');
  assert.equal(created.item.size, '500g');
  assert.equal(created.item.quantity, 3);
  assert.equal(created.item.lowThreshold, 2);
  assert.equal(created.item.barcode, '4006381333931');
  assert.ok(created.movement);
  assert.equal(created.movement?.delta, 3);
  assert.equal(created.movement?.quantityAfter, 3);
  assert.equal(created.movement?.source, 'scan');

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(entries.length, 2);
  const itemEntry = entries.find((entry) => entry.collection === PANTRY_ITEM_NSID)!;
  const movementEntry = entries.find((entry) => entry.collection === PANTRY_MOVEMENT_NSID)!;
  assert.equal(itemEntry.recordKey, OATS_KEY);
  assert.equal(isValidTid(movementEntry.recordKey), true, 'movement record keys are TIDs');
  assert.notEqual(itemEntry.id, itemEntry.recordKey);

  const cached = await cachedRecords(store, prodAlice);
  assert.equal(cached.length, 2);
  const cachedItem = cached.find((entry) => entry.collection === PANTRY_ITEM_NSID)!;
  const cachedMovement = cached.find((entry) => entry.collection === PANTRY_MOVEMENT_NSID)!;
  assert.equal(cachedItem.authorDid, ALICE);
  assert.equal(cachedItem.recordKey, itemEntry.recordKey);
  assert.equal(cachedMovement.recordKey, movementEntry.recordKey);
  assert.deepEqual(cachedItem.record, itemEntry.record);
  assert.deepEqual(cachedMovement.record, movementEntry.record);
  assertNoQuantityField(cachedItem.record);
  assertNoQuantityField(cachedMovement.record);
  assert.equal((cachedMovement.record as WireMovementRecord).delta, 3);
  assert.equal((cachedMovement.record as WireMovementRecord).timestamp, 10_000);
  assert.equal(created.movement?.id, `${ALICE}/${movementEntry.recordKey}`);

  const view = await repo.loadView();
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 3);
  assert.deepEqual(view.data.items.map((item) => item.id), [OATS_KEY]);

  const duplicate = await repo.createItem({ name: 'Oats again', barcode: '4006381333931' }, 0);
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.error.code, 'conflict');
  assert.equal((await outboxEntries(store, prodAlice, () => now)).length, 2);
});

test('createItem without a barcode uses a manual item key and skips zero-quantity movement', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 20_000;
  const repo = makeRepo(store, { now: () => now });

  const created = unwrap(await repo.createItem({ name: 'Homemade granola', lowThreshold: 0 }, 0));
  assert.equal(isManualItemKey(created.item.id), true);
  assert.equal(isManualItemKey(created.item.id) && created.item.id.startsWith('manual-'), true);
  assert.equal(created.item.quantity, 0);
  assert.equal(created.item.lowThreshold, 0);
  assert.equal(created.movement, null);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].collection, PANTRY_ITEM_NSID);
  assert.equal(entries[0].recordKey, created.item.id);
  const view = await repo.loadView();
  assert.equal(view.data.items.length, 1);
  assert.equal(view.data.movements.length, 0);
});

test('updateItem writes full sanitized metadata that wins deterministically and preserves typed names', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 100_000;
  const repo = makeRepo(store, { now: () => now });

  // Another author's newer metadata must not win over this local edit.
  await putCached(store, prodAlice, BOB, OATS_KEY, itemWire({ name: 'Bob Oats', brand: 'BobCo', updatedAt: now + 5_000 }));
  await putCached(store, prodAlice, ALICE, OATS_KEY, itemWire({ name: 'Oats', brand: 'Acme', updatedAt: 1_000 }));
  assert.equal((await repo.load()).items[0].brand, 'BobCo');

  const updated = unwrap(
    await repo.updateItem(OATS_KEY, {
      name: ' My Oats ',
      brand: ' Me\u0000Co ',
      size: ' 1kg ',
      image: 'javascript:alert(1)',
      lowThreshold: 9_999
    })
  );
  assert.ok(updated);
  assert.equal(updated?.name, 'My Oats');
  assert.equal(updated?.brand, 'Me Co');
  assert.equal(updated?.size, '1kg');
  assert.equal(updated?.image, '');
  assert.equal(updated?.lowThreshold, 999);
  assert.equal(updated?.barcode, '4006381333931', 'unspecified metadata fields are preserved');

  const latest = (await cachedRecords(store, prodAlice))
    .filter((entry) => entry.collection === PANTRY_ITEM_NSID && entry.authorDid === ALICE)
    .map((entry) => entry.record as WireItemRecord)[0];
  assert.equal(latest.nameEdited, true);
  assert.equal(latest.deleted, undefined);
  assert.equal(latest.updatedAt, now + 5_001, 'metadata timestamp advances past the winning record');
  assertNoQuantityField(latest);

  now = 200_000;
  const brandOnly = unwrap(await repo.updateItem(OATS_KEY, { brand: 'NewCo' }));
  assert.equal(brandOnly?.name, 'My Oats');
  assert.equal(brandOnly?.brand, 'NewCo');
  const afterBrand = (await cachedRecords(store, prodAlice)).find(
    (entry) => entry.collection === PANTRY_ITEM_NSID && entry.authorDid === ALICE
  )?.record as WireItemRecord;
  assert.equal(afterBrand.nameEdited, true, 'existing typed-name flag survives later edits');
  assert.equal(afterBrand.updatedAt, now);

  const cleared = unwrap(
    await repo.updateItem(OATS_KEY, {
      name: 'Bad\u0000Name\u0007',
      barcode: 'not-a-barcode',
      image: 'https://cdn.example.com/oats.png',
      lowThreshold: -5
    })
  );
  assert.equal(cleared?.name, 'Bad Name');
  assert.equal(cleared?.barcode, undefined);
  assert.equal(cleared?.image, 'https://cdn.example.com/oats.png');
  assert.equal(cleared?.lowThreshold, 0);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(entries.length, 3);
  for (const entry of entries) {
    assert.equal(entry.collection, PANTRY_ITEM_NSID);
    assert.equal(entry.recordKey, OATS_KEY, 'metadata reuses the stable item key');
  }
  assert.equal(unwrap(await repo.updateItem(RICE_KEY, { name: 'Nope' })), null);
});

test('adjustItem appends clipped movement records, updates optimistic stock, and validates input', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 300_000;
  const repo = makeRepo(store, { now: () => now });
  unwrap(await repo.createItem({ name: 'Oats', barcode: '4006381333931' }, 2));

  const added = unwrap(await repo.adjustItem(OATS_KEY, 3, 'scan'));
  assert.equal(added?.delta, 3);
  assert.equal(added?.quantityAfter, 5);
  assert.equal(added?.source, 'scan');
  assert.equal(byId((await repo.load()).items, OATS_KEY).quantity, 5);

  now = 300_001;
  const clamped = unwrap(await repo.adjustItem(OATS_KEY, -100, 'manual'));
  assert.equal(clamped?.delta, -5, 'view reports the effective clamped change');
  assert.equal(clamped?.quantityAfter, 0);
  assert.equal(byId((await repo.load()).items, OATS_KEY).quantity, 0);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const movementEntries = entries.filter((entry) => entry.collection === PANTRY_MOVEMENT_NSID);
  assert.equal(movementEntries.length, 3, 'initial movement plus two adjustments');
  assert.equal(new Set(movementEntries.map((entry) => entry.recordKey)).size, 3);
  for (const entry of movementEntries) assert.equal(isValidTid(entry.recordKey), true);
  const lastWire = movementEntries.at(-1)!.record as WireMovementRecord;
  assert.equal(lastWire.delta, -100, 'wire stores the requested delta, not a folded count');
  assertNoQuantityField(lastWire);
  assert.equal(movementEntries.at(-1)!.recordKey, clamped?.id.split('/')[1]);

  const before = entries.length;
  const zero = await repo.adjustItem(OATS_KEY, 0);
  assert.equal(zero.ok, false);
  if (!zero.ok) assert.equal(zero.error.code, 'invalid-input');
  const invalid = await repo.adjustItem(OATS_KEY, Number.NaN);
  assert.equal(invalid.ok, false);
  const missing = await repo.adjustItem(RICE_KEY, 1);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.code, 'not-found');
  assert.equal((await outboxEntries(store, prodAlice, () => now)).length, before);

  // Concurrent adjustments serialize their optimistic view refreshes.
  const [a, b] = await Promise.all([repo.adjustItem(OATS_KEY, 4), repo.adjustItem(OATS_KEY, -1)]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(byId((await repo.load()).items, OATS_KEY).quantity, 3);
});

test('undoMovement reverses the referenced movement exactly and leaves no-effect undos at zero', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 400_000;
  const repo = makeRepo(store, { now: () => now });
  unwrap(await repo.createItem({ name: 'Oats', barcode: '4006381333931' }, 5));
  const target = unwrap(await repo.adjustItem(OATS_KEY, -2));
  assert.ok(target);
  assert.equal(byId((await repo.load()).items, OATS_KEY).quantity, 3);

  now = 400_010;
  assert.equal(unwrap(await repo.undoMovement(target!.id)), true);
  const afterUndo = await repo.loadView();
  assert.equal(byId(afterUndo.data.items, OATS_KEY).quantity, 5);
  const undoView = afterUndo.data.movements.find((entry) => entry.source === 'undo');
  assert.ok(undoView);
  assert.equal(undoView?.undoOf, target!.id);
  assert.equal(undoView?.delta, 2, 'view reports the effective reversed delta');
  assert.equal(afterUndo.data.movements.find((entry) => entry.id === target!.id)?.undone, true);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const undoEntry = entries.find(
    (entry) => entry.recordKey === undoView!.id.split('/')[1]
  )!;
  const undoWire = undoEntry.record as WireMovementRecord;
  assert.equal(undoWire.source, 'undo');
  assert.equal(undoWire.delta, 0, 'undo relies on undoOf rather than an opposite blind delta');
  assert.deepEqual(undoWire.undoOf, {
    authorDid: ALICE,
    recordKey: target!.id.split('/')[1]
  });
  assert.equal(undoWire.timestamp, 400_010);
  assertNoQuantityField(undoWire);

  const countBefore = entries.length;
  assert.equal(unwrap(await repo.undoMovement(target!.id)), false, 'already undone');
  assert.equal(unwrap(await repo.undoMovement(undoView!.id)), false, 'cannot undo an undo');
  assert.equal(unwrap(await repo.undoMovement('missing/id')), false);
  assert.equal(unwrap(await repo.undoMovement('not-a-movement-id')), false);
  assert.equal((await outboxEntries(store, prodAlice, () => now)).length, countBefore);

  // A movement that had zero effect stays zero when undone.
  const zeroItem = unwrap(await repo.createItem({ name: 'Empty box' }, 0));
  now = 400_020;
  const noEffect = unwrap(await repo.adjustItem(zeroItem.item.id, -1));
  assert.ok(noEffect);
  assert.equal(noEffect?.delta, 0);
  assert.equal(byId((await repo.load()).items, zeroItem.item.id).quantity, 0);
  now = 400_030;
  assert.equal(unwrap(await repo.undoMovement(noEffect!.id)), true);
  assert.equal(byId((await repo.load()).items, zeroItem.item.id).quantity, 0, 'undo cannot create stock');
  const zeroEntries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const noEffectUndo = zeroEntries.at(-1)!;
  const noEffectUndoWire = noEffectUndo.record as WireMovementRecord;
  assert.equal(noEffectUndoWire.source, 'undo');
  assert.deepEqual(noEffectUndoWire.undoOf, {
    authorDid: ALICE,
    recordKey: noEffect!.id.split('/')[1]
  });
});

test('deleteItem writes a metadata tombstone while preserving folded movement history', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 500_000;
  const repo = makeRepo(store, { now: () => now });
  unwrap(await repo.createItem({ name: 'Oats', barcode: '4006381333931' }, 2));
  unwrap(await repo.adjustItem(OATS_KEY, 1));
  now = 500_050;

  assert.equal(unwrap(await repo.deleteItem(OATS_KEY)), true);
  const view = await repo.loadView();
  assert.deepEqual(view.data.items, []);
  assert.equal(view.data.movements.length, 2, 'history remains after the tombstone hides the item');
  assert.equal(await repo.findByBarcode('4006381333931'), undefined);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const tombstoneEntry = entries.at(-1)!;
  assert.equal(tombstoneEntry.collection, PANTRY_ITEM_NSID);
  assert.equal(tombstoneEntry.recordKey, OATS_KEY);
  assert.equal((tombstoneEntry.record as WireItemRecord).deleted, true);
  assert.equal((tombstoneEntry.record as WireItemRecord).updatedAt, 500_050);
  assert.ok((tombstoneEntry.record as WireItemRecord).updatedAt! > 500_000);
  assertNoQuantityField(tombstoneEntry.record);

  const cached = (await cachedRecords(store, prodAlice))
    .filter((entry) => entry.collection === PANTRY_ITEM_NSID)
    .map((entry) => entry.record as WireItemRecord)
    .find((record) => record.deleted === true);
  assert.ok(cached);
  assert.equal(cached?.deleted, true);

  const countBefore = entries.length;
  assert.equal(unwrap(await repo.deleteItem(OATS_KEY)), false, 'already hidden');
  assert.equal((await outboxEntries(store, prodAlice, () => now)).length, countBefore);
  assert.equal(unwrap(await repo.deleteItem(RICE_KEY)), false);

  assert.equal(
    unwrap(await repo.updateItem(OATS_KEY, { name: 'Hidden edit' })),
    null,
    'tombstoned items cannot be edited through the visible view'
  );
  const adjust = await repo.adjustItem(OATS_KEY, 1);
  assert.equal(adjust.ok, false);
  if (!adjust.ok) assert.equal(adjust.error.code, 'not-found');
});

test('shared shopping picks and shared shopping repository write selected records optimistically', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 600_000;
  const repo = makeRepo(store, { now: () => now });
  unwrap(await repo.createItem({ name: 'Oats', barcode: '4006381333931' }));
  unwrap(await repo.createItem({ name: 'Corn', barcode: '96385074' }));
  const shopping = createSharedShoppingRepository(repo);

  assert.deepEqual(await shopping.load(), []);
  const seen: string[][] = [];
  const unsubscribe = await shopping.subscribe((ids) => seen.push(ids));
  assert.deepEqual(seen, [[]]);

  assert.deepEqual(unwrap(await shopping.toggle(OATS_KEY)), [OATS_KEY]);
  assert.deepEqual(seen.at(-1), [OATS_KEY], 'optimistic picked list updates immediately');
  let entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  let pickEntries = entries.filter((entry) => entry.collection === PANTRY_SHOPPING_PICK_NSID);
  assert.equal(pickEntries.length, 1);
  assert.equal(pickEntries[0].recordKey, OATS_KEY);
  assert.deepEqual(pickEntries[0].record, {
    $type: PANTRY_SHOPPING_PICK_NSID,
    itemKey: OATS_KEY,
    selected: true,
    timestamp: 600_000
  });
  const cachedPick = (await cachedRecords(store, prodAlice)).find(
    (entry) => entry.collection === PANTRY_SHOPPING_PICK_NSID
  );
  assert.equal(cachedPick?.recordKey, OATS_KEY);
  assert.deepEqual(cachedPick?.record, pickEntries[0].record);
  assertNoQuantityField(cachedPick?.record);

  now = 600_010;
  assert.deepEqual(unwrap(await repo.toggleShoppingPick(CORN_KEY)), [OATS_KEY, CORN_KEY]);
  assert.equal(await shopping.has(OATS_KEY), true);
  assert.equal(await shopping.has(CORN_KEY), true);

  now = 600_020;
  assert.deepEqual(unwrap(await shopping.toggle(OATS_KEY)), [CORN_KEY]);
  assert.equal(await shopping.has(OATS_KEY), false);
  entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  pickEntries = entries.filter((entry) => entry.collection === PANTRY_SHOPPING_PICK_NSID);
  const latestOatsPick = pickEntries.filter((entry) => entry.recordKey === OATS_KEY).at(-1)!;
  assert.deepEqual(latestOatsPick.record, {
    $type: PANTRY_SHOPPING_PICK_NSID,
    itemKey: OATS_KEY,
    selected: false,
    timestamp: 600_020
  });

  now = 600_030;
  assert.deepEqual(unwrap(await shopping.remove(CORN_KEY)), []);
  const afterRemoveCount = (await outboxEntries(store, prodAlice, () => now)).length;
  assert.deepEqual(unwrap(await shopping.remove(CORN_KEY)), [], 'removing an unpicked item is a no-op');
  assert.equal((await outboxEntries(store, prodAlice, () => now)).length, afterRemoveCount);

  now = 600_040;
  unwrap(await shopping.toggle(OATS_KEY));
  unwrap(await shopping.toggle(CORN_KEY));
  now = 600_050;
  assert.deepEqual(unwrap(await shopping.clear()), []);
  assert.deepEqual(await shopping.load(), []);
  entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const clearedPicks = entries.filter((entry) => entry.collection === PANTRY_SHOPPING_PICK_NSID);
  assert.deepEqual(
    clearedPicks.slice(-2).map((entry) => entry.recordKey).sort(),
    [OATS_KEY, CORN_KEY].sort()
  );
  for (const entry of clearedPicks.slice(-2)) {
    assert.equal((entry.record as WireShoppingPickRecord).selected, false);
    assert.equal((entry.record as WireShoppingPickRecord).timestamp, 600_050);
  }

  unsubscribe();
  assert.deepEqual(seen.at(-1), []);
  const unknown = await shopping.toggle(RICE_KEY);
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.error.code, 'not-found');
  const invalid = await repo.toggleShoppingPick('not-an-item-key');
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, 'invalid-input');

  assert.deepEqual(unwrap(await repo.setShoppingPick(OATS_KEY, true)), [OATS_KEY]);
});

test('write sanitization drops unsafe fields and clamps numeric values in cache and outbox alike', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 700_000;
  const repo = makeRepo(store, { now: () => now });
  const longName = `  ${'O'.repeat(200)}  `;
  const created = unwrap(
    await repo.createItem(
      {
        name: longName,
        brand: `Br\u0000and\u001f`,
        size: 'S'.repeat(120),
        image: 'ftp://not-http.example/x.png',
        barcode: '12345',
        lowThreshold: -10
      },
      99_999
    )
  );
  assert.equal(created.item.name.length, 160);
  assert.equal(created.item.name.trim(), 'O'.repeat(160));
  assert.equal(created.item.brand, 'Br and');
  assert.equal(created.item.size.length, 80);
  assert.equal(created.item.image, '');
  assert.equal(created.item.barcode, undefined);
  assert.equal(created.item.lowThreshold, 0);
  assert.equal(created.item.quantity, 9999);
  assert.equal(isManualItemKey(created.item.id), true, 'invalid barcode becomes a manual item');
  assert.equal(created.movement?.delta, 9999);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const cached = await cachedRecords(store, prodAlice);
  assert.equal(entries.length, 2);
  assert.equal(cached.length, 2);
  for (const entry of entries) {
    assertNoQuantityField(entry.record);
    assert.equal((entry.record as { itemKey: string }).itemKey, created.item.id);
  }
  const wireItem = entries.find((entry) => entry.collection === PANTRY_ITEM_NSID)!
    .record as WireItemRecord;
  assert.equal(wireItem.barcode, undefined);
  assert.ok(!JSON.stringify(wireItem).includes('\\u0000'));

  now = 700_010;
  unwrap(await repo.adjustItem(created.item.id, 1.4, 'manual'));
  const movementEntry = putEntries(await outboxEntries(store, prodAlice, () => now)).at(-1)!;
  assert.equal((movementEntry.record as WireMovementRecord).delta, 1, 'movement deltas round to integers');
});

class FailingStore implements KeyValueStore {
  private readonly inner = new InMemoryKeyValueStore();
  private puts = 0;
  private readonly shouldFail: (key: string, putIndex: number) => boolean;
  readonly deletes: Array<{ key: string; existed: boolean }> = [];

  constructor(shouldFail: (key: string, putIndex: number) => boolean) {
    this.shouldFail = shouldFail;
  }

  get(key: string) {
    return this.inner.get(key);
  }
  put(key: string, value: string) {
    this.puts += 1;
    if (this.shouldFail(key, this.puts)) {
      return Promise.reject(new Error(`simulated write failure for ${key}`));
    }
    return this.inner.put(key, value);
  }
  async delete(key: string) {
    this.deletes.push({ key, existed: (await this.inner.get(key)) !== undefined });
    return this.inner.delete(key);
  }
  listKeys(prefix: string) {
    return this.inner.listKeys(prefix);
  }
  clearPrefix(prefix: string) {
    return this.inner.clearPrefix(prefix);
  }
}

test('failed enqueue returns a storage error and never leaves a phantom optimistic update', async () => {
  const seed = new InMemoryKeyValueStore();
  await putCached(seed, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1_000 }));
  await putCached(
    seed,
    prodAlice,
    ALICE,
    '3jzfcijpj2z2a',
    movementWire({ itemKey: OATS_KEY, delta: 2, timestamp: 1_000 })
  );
  const seededCache = await cachedRecords(seed, prodAlice);

  const failing = new FailingStore((key) => key.startsWith(outboxPrefix(prodAlice)));
  for (const [key, value] of await keysAndValues(seed, cachePrefix(prodAlice))) {
    await failing.put(key, value);
  }
  const repo = makeRepo(failing, { now: () => 800_000 });
  const before = await repo.loadView();
  assert.equal(byId(before.data.items, OATS_KEY).quantity, 2);

  const adjust = await repo.adjustItem(OATS_KEY, 3);
  assert.equal(adjust.ok, false);
  if (!adjust.ok) assert.equal(adjust.error.code, 'storage');
  const viewAfterAdjust = await repo.loadView();
  assert.equal(byId(viewAfterAdjust.data.items, OATS_KEY).quantity, 2);

  const create = await repo.createItem({ name: 'Rice', barcode: '036000291452' }, 4);
  assert.equal(create.ok, false);
  if (!create.ok) assert.equal(create.error.code, 'storage');
  assert.deepEqual((await repo.loadView()).data.items.map((item) => item.id), [OATS_KEY]);

  const update = await repo.updateItem(OATS_KEY, { name: 'Changed' });
  assert.equal(update.ok, false);
  if (!update.ok) assert.equal(update.error.code, 'storage');
  assert.equal(byId((await repo.loadView()).data.items, OATS_KEY).name, 'Oats');

  const deletion = await repo.deleteItem(OATS_KEY);
  assert.equal(deletion.ok, false);
  if (!deletion.ok) assert.equal(deletion.error.code, 'storage');
  assert.equal((await repo.loadView()).data.items.length, 1);

  const pick = await repo.toggleShoppingPick(OATS_KEY);
  assert.equal(pick.ok, false);
  if (!pick.ok) assert.equal(pick.error.code, 'storage');
  assert.deepEqual((await repo.loadView()).selectedShoppingIds, []);

  const after = await cachedRecords(failing, prodAlice);
  assert.equal(after.length, seededCache.length, 'no cache writes occurred on failed enqueue');
  assert.equal((await outboxEntries(failing, prodAlice, () => 800_000)).length, 0);
});

test('multi-record create rolls back earlier outbox entries when a later enqueue fails', async () => {
  // Writes: 1 TID state, 2 metadata entry, 3 movement TID state, 4 movement entry.
  // Failing on write 4 lets the first (metadata) entry become durable before the
  // second enqueue fails, so the rollback path actually removes it.
  const failing = new FailingStore((_key, index) => index >= 4);
  const repo = makeRepo(failing, { now: () => 900_000 });
  const created = await repo.createItem({ name: 'Oats', barcode: '4006381333931' }, 3);
  assert.equal(created.ok, false);
  if (!created.ok) assert.equal(created.error.code, 'storage');
  assert.deepEqual(await repo.loadView().then((view) => view.data.items), []);
  assert.equal((await cachedRecords(failing, prodAlice)).length, 0);
  assert.equal((await outboxEntries(failing, prodAlice, () => 900_000)).length, 0);
  const outboxDeletes = failing.deletes.filter((entry) =>
    entry.key.startsWith(outboxPrefix(prodAlice))
  );
  assert.equal(outboxDeletes.length, 1, 'first outbox entry was rolled back');
  assert.equal(outboxDeletes[0].existed, true, 'rolled-back entry was durable before removal');
});

test('cache write failure after enqueue keeps the durable outbox operation and reports storage failure', async () => {
  const seedStore = new InMemoryKeyValueStore();
  await putCached(seedStore, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1_000 }));
  const selective = new SelectiveStore(seedStore, (key) => key.startsWith(cachePrefix(prodAlice)));
  const seededRepo = makeRepo(selective, { now: () => 950_000 });
  const adjust = await seededRepo.adjustItem(OATS_KEY, 1);
  assert.equal(adjust.ok, false);
  if (!adjust.ok) assert.equal(adjust.error.code, 'storage');
  const queued = putEntries(await outboxEntries(seedStore, prodAlice, () => 950_000));
  assert.equal(queued.length, 1, 'outbox operation stays durable for retry/apply');
  assert.equal(queued[0].collection, PANTRY_MOVEMENT_NSID);
  assert.equal((await cachedRecords(seedStore, prodAlice)).length, 1, 'no movement cache record written');
});

class SelectiveStore implements KeyValueStore {
  private readonly inner: KeyValueStore;
  private readonly shouldFailPut: (key: string) => boolean;
  constructor(inner: KeyValueStore, shouldFailPut: (key: string) => boolean) {
    this.inner = inner;
    this.shouldFailPut = shouldFailPut;
  }
  get(key: string) {
    return this.inner.get(key);
  }
  put(key: string, value: string) {
    if (this.shouldFailPut(key)) return Promise.reject(new Error(`selective failure for ${key}`));
    return this.inner.put(key, value);
  }
  delete(key: string) {
    return this.inner.delete(key);
  }
  listKeys(prefix: string) {
    return this.inner.listKeys(prefix);
  }
  clearPrefix(prefix: string) {
    return this.inner.clearPrefix(prefix);
  }
}

class ReadFailingStore implements KeyValueStore {
  private readonly inner: KeyValueStore;
  private readonly hooks: {
    failListKeys?: (prefix: string) => boolean;
    failGet?: (key: string) => boolean;
  };
  constructor(
    inner: KeyValueStore,
    hooks: { failListKeys?: (prefix: string) => boolean; failGet?: (key: string) => boolean }
  ) {
    this.inner = inner;
    this.hooks = hooks;
  }
  get(key: string) {
    if (this.hooks.failGet?.(key)) {
      return Promise.reject(new Error(`simulated read failure for ${key}`));
    }
    return this.inner.get(key);
  }
  put(key: string, value: string) {
    return this.inner.put(key, value);
  }
  delete(key: string) {
    return this.inner.delete(key);
  }
  listKeys(prefix: string) {
    if (this.hooks.failListKeys?.(prefix)) {
      return Promise.reject(new Error(`simulated list failure for ${prefix}`));
    }
    return this.inner.listKeys(prefix);
  }
  clearPrefix(prefix: string) {
    return this.inner.clearPrefix(prefix);
  }
}

test('storage read failure during write pre-read fails with storage and enqueues nothing', async () => {
  const inner = new InMemoryKeyValueStore();
  await putCached(inner, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1_000 }));
  await putCached(
    inner,
    prodAlice,
    ALICE,
    '3jzfcijpj2z2a',
    movementWire({ itemKey: OATS_KEY, delta: 2, timestamp: 1_000 })
  );
  let failLists = false;
  let failGets = false;
  const store = new ReadFailingStore(inner, {
    failListKeys: (prefix) => failLists && prefix === cachePrefix(prodAlice),
    failGet: (key) => failGets && key.startsWith(cachePrefix(prodAlice))
  });
  const repo = makeRepo(store, { now: () => 1_100_000 });
  assert.equal(byId((await repo.loadView()).data.items, OATS_KEY).quantity, 2);

  for (const mode of ['list', 'get'] as const) {
    failLists = mode === 'list';
    failGets = mode === 'get';

    const create = await repo.createItem({ name: 'Replacement Oats', barcode: '4006381333931' }, 5);
    assert.equal(create.ok, false, `${mode}: create must not overwrite existing metadata`);
    if (!create.ok) assert.equal(create.error.code, 'storage');
    const update = await repo.updateItem(OATS_KEY, { name: 'Changed' });
    assert.equal(update.ok, false, `${mode}: update must not treat cache as missing`);
    if (!update.ok) assert.equal(update.error.code, 'storage');
    const adjust = await repo.adjustItem(OATS_KEY, 3);
    assert.equal(adjust.ok, false, `${mode}: adjust must not mask read failure`);
    if (!adjust.ok) assert.equal(adjust.error.code, 'storage');
    const deletion = await repo.deleteItem(OATS_KEY);
    assert.equal(deletion.ok, false, `${mode}: delete must not report missing item`);
    if (!deletion.ok) assert.equal(deletion.error.code, 'storage');
    const undo = await repo.undoMovement(`${ALICE}/3jzfcijpj2z2a`);
    assert.equal(undo.ok, false, `${mode}: undo must not report a missing movement`);
    if (!undo.ok) assert.equal(undo.error.code, 'storage');
    const pick = await repo.toggleShoppingPick(OATS_KEY);
    assert.equal(pick.ok, false, `${mode}: pick must not report missing item`);
    if (!pick.ok) assert.equal(pick.error.code, 'storage');
  }

  assert.equal((await outboxEntries(inner, prodAlice, () => 1_100_000)).length, 0);
  const cached = await cachedRecords(inner, prodAlice);
  assert.equal(cached.length, 2, 'cache was not modified by failed pre-reads');
});

test('refresh read failure after a write returns storage, keeps the outbox entry, and does not publish an empty view', async () => {
  const inner = new InMemoryKeyValueStore();
  await putCached(inner, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1_000 }));
  await putCached(
    inner,
    prodAlice,
    ALICE,
    '3jzfcijpj2z2a',
    movementWire({ itemKey: OATS_KEY, delta: 2, timestamp: 1_000 })
  );
  let failListAfter: number | null = null;
  const store = new ReadFailingStore(inner, {
    failListKeys: (prefix) => {
      if (prefix !== cachePrefix(prodAlice) || failListAfter === null) return false;
      if (failListAfter === 0) {
        failListAfter = null;
        return true;
      }
      failListAfter -= 1;
      return false;
    }
  });
  const repo = makeRepo(store, { now: () => 1_200_000 });
  const published: number[] = [];
  repo.subscribeView((view) => published.push(view.data.items.length));
  assert.equal(byId((await repo.loadView()).data.items, OATS_KEY).quantity, 2);

  // Pre-read succeeds (first listKeys), final refresh fails (second listKeys).
  failListAfter = 1;
  const adjust = await repo.adjustItem(OATS_KEY, 1);
  assert.equal(adjust.ok, false);
  if (!adjust.ok) assert.equal(adjust.error.code, 'storage');

  assert.equal(
    published.includes(1),
    true,
    'the view was never replaced with an empty snapshot during the failed refresh'
  );
  const entries = putEntries(await outboxEntries(inner, prodAlice, () => 1_200_000));
  assert.equal(entries.length, 1, 'outbox entry stays durable after cache write');
  assert.equal(entries[0].collection, PANTRY_MOVEMENT_NSID);
  assert.equal((await cachedRecords(inner, prodAlice)).length, 3, 'cache write landed');
  assert.equal(byId((await repo.loadView()).data.items, OATS_KEY).quantity, 3);
});

test('onLocalWrite fires once per durably enqueued shared write across pantry, pick, batch, and seed paths', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 1_300_000;
  let writes = 0;
  const repo = makeRepo(store, {
    now: () => now,
    onLocalWrite: () => {
      writes += 1;
    }
  });

  unwrap(await repo.createItem({ name: 'Oats', barcode: '4006381333931' }, 2, 'scan'));
  assert.equal(writes, 1, 'createItem notifies once despite enqueuing metadata and movement');

  now += 10;
  unwrap(await repo.updateItem(OATS_KEY, { name: 'Rolled oats' }));
  assert.equal(writes, 2);

  now += 10;
  unwrap(await repo.adjustItem(OATS_KEY, 1));
  assert.equal(writes, 3);

  const movement = (await repo.loadView()).data.movements.find((entry) => !entry.undone);
  assert.ok(movement);
  now += 10;
  unwrap(await repo.undoMovement(movement.id));
  assert.equal(writes, 4);

  now += 10;
  unwrap(await repo.toggleShoppingPick(OATS_KEY));
  assert.equal(writes, 5);

  now += 10;
  unwrap(await repo.clearShoppingPicks());
  assert.equal(writes, 6);

  now += 10;
  unwrap(await repo.clearShoppingPicks());
  assert.equal(writes, 6, 'clearing an empty pick list is a no-op and does not notify');

  unwrap(await repo.updateItem(RICE_KEY, { name: 'Missing item' }));
  assert.equal(writes, 6, 'no-op updates do not notify');

  const invalid = await repo.toggleShoppingPick('not-an-item-key');
  assert.equal(invalid.ok, false);
  assert.equal(writes, 6, 'validation failures do not notify');

  now += 10;
  unwrap(await repo.applyScanQueue([queuedScan('96385074', 'Corn', 2)], 'batch-notify-1'));
  assert.equal(writes, 7, 'new scan batch operations notify once');
  now += 10;
  const repeatedBatch = unwrap(await repo.applyScanQueue([queuedScan('96385074', 'Corn', 2)], 'batch-notify-1'));
  assert.equal(repeatedBatch.applied, false);
  assert.equal(writes, 7, 'an already-durable scan batch retry enqueues nothing and does not notify');

  now += 10;
  const seedPlan = buildSeedPlan(
    [{ name: 'Rice', barcode: '036000291452', brand: '', size: '', image: '', quantity: 1, lowThreshold: 0 }],
    { mode: 'seed', operationId: 'seed-notify-1', now: () => now, random: fixedRandom(4) }
  );
  unwrap(await repo.applySeedPlan(() => seedPlan));
  assert.equal(writes, 8, 'new seed operations notify once');
  now += 10;
  const repeatedSeed = unwrap(await repo.applySeedPlan(() => seedPlan));
  assert.equal(repeatedSeed.alreadyApplied, true);
  assert.equal(writes, 8, 'an already-applied seed enqueues nothing and does not notify');

  now += 10;
  unwrap(await repo.deleteItem(OATS_KEY));
  assert.equal(writes, 9);
});

test('onLocalWrite is not called when enqueue fails and a throwing observer cannot break a write', async () => {
  const seed = new InMemoryKeyValueStore();
  await putCached(seed, prodAlice, ALICE, OATS_KEY, itemWire({ updatedAt: 1_000 }));
  const failing = new FailingStore((key) => key.startsWith(outboxPrefix(prodAlice)));
  for (const [key, value] of await keysAndValues(seed, cachePrefix(prodAlice))) {
    await failing.put(key, value);
  }
  let writes = 0;
  const failingRepo = makeRepo(failing, {
    now: () => 1_310_000,
    onLocalWrite: () => {
      writes += 1;
    }
  });
  const adjust = await failingRepo.adjustItem(OATS_KEY, 1);
  assert.equal(adjust.ok, false);
  assert.equal(writes, 0, 'failed enqueue never notifies');

  const store = new InMemoryKeyValueStore();
  const throwingRepo = makeRepo(store, {
    now: () => 1_320_000,
    onLocalWrite: () => {
      throw new Error('observer failed');
    }
  });
  const created = unwrap(await throwingRepo.createItem({ name: 'Rice', barcode: '036000291452' }, 1));
  assert.equal(created.item.name, 'Rice');
});

async function keysAndValues(store: KeyValueStore, prefix: string): Promise<Array<[string, string]>> {
  const keys = await store.listKeys(prefix);
  const pairs: Array<[string, string]> = [];
  for (const key of keys) {
    const value = await store.get(key);
    if (value !== undefined) pairs.push([key, value]);
  }
  return pairs;
}
