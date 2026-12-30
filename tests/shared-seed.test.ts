import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID
} from '../src/lib/shared/records.ts';
import type { WireItemRecord, WireMovementRecord } from '../src/lib/atproto/records.ts';
import { isValidTid } from '../src/lib/atproto/records.ts';
import {
  barcodeItemKey,
  createManualItemKey,
  isManualItemKey
} from '../src/lib/shared/keys.ts';
import { InMemoryKeyValueStore, type KeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import {
  cachePrefix,
  outboxPrefix,
  seedOperationKey,
  type SyncScope
} from '../src/lib/sync/namespaces.ts';
import { Outbox, type OutboxEntry, type OutboxPutEntry } from '../src/lib/sync/outbox.ts';
import {
  buildSeedPlan,
  seedSharedPantry,
  type SeedSourceItem
} from '../src/lib/sync/seed.ts';
import {
  cachedRecordKey,
  createSharedPantryRepository,
  parseCachedSpaceRecord,
  type CachedSpaceRecord,
  type SharedPantryRepository
} from '../src/lib/repository/sharedPantryRepository.ts';
import type { RepositoryResult } from '../src/lib/repository/pantryRepository.ts';
import { createLocalPantryRepository } from '../src/lib/repository/localPantryRepository.ts';
import { STORAGE_KEYS } from '../src/lib/profile.ts';
import type { PantryData, PantryItem } from '../src/lib/types.ts';

const OATS_BARCODE = '4006381333931';
const CORN_BARCODE = '96385074';
const RICE_BARCODE = '036000291452';
const OATS_KEY = barcodeItemKey(OATS_BARCODE)!;
const CORN_KEY = barcodeItemKey(CORN_BARCODE)!;
const RICE_KEY = barcodeItemKey(RICE_BARCODE)!;

const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
const ALICE = 'did:plc:alice';
const prodAlice: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_A };

const originalWindow = (globalThis as { window?: unknown }).window;
const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

function fixedRandom(byte = 1) {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

function unwrap<T>(result: RepositoryResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`);
  return (result as { ok: true; value: T }).value;
}

function makeRepo(
  store: KeyValueStore,
  options: { now: () => number; random?: (length: number) => Uint8Array }
): SharedPantryRepository {
  return createSharedPantryRepository({
    store,
    scope: prodAlice,
    now: options.now,
    random: options.random ?? fixedRandom(3)
  });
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

function localItem(patch: Partial<PantryItem> & { name: string; quantity: number }): PantryItem {
  return {
    id: patch.id ?? `local-${patch.name}`,
    name: patch.name,
    brand: patch.brand ?? '',
    size: patch.size ?? '',
    image: patch.image ?? '',
    ...(patch.barcode ? { barcode: patch.barcode } : {}),
    quantity: patch.quantity,
    lowThreshold: patch.lowThreshold ?? 0,
    createdAt: patch.createdAt ?? 100,
    updatedAt: patch.updatedAt ?? 200
  };
}

function localData(items: PantryItem[]): PantryData {
  return { version: 1, items, movements: [] };
}

function installFakeStorage(initial: Record<string, string>) {
  const map = new Map(Object.entries(initial));
  const localStorage = {
    getItem(key: string) {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    }
  };
  (globalThis as { window?: unknown }).window = {};
  (globalThis as { localStorage?: unknown }).localStorage = localStorage;
  return map;
}

function restoreGlobals() {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = originalWindow;
  if (originalLocalStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
  else (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
}

class FailingStore implements KeyValueStore {
  private readonly inner = new InMemoryKeyValueStore();
  private puts = 0;
  private readonly shouldFail: (key: string, putIndex: number) => boolean;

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

afterEach(() => {
  restoreGlobals();
});

test('buildSeedPlan converts barcoded and manual items, aggregates duplicate barcodes, and skips zero movements', () => {
  const source: PantryData = localData([
    localItem({
      id: 'a',
      barcode: OATS_BARCODE,
      name: ' Oats ',
      brand: 'Acme',
      size: '500g',
      image: 'https://cdn.example.com/oats.png',
      quantity: 3,
      lowThreshold: 2
    }),
    localItem({
      id: 'b',
      barcode: OATS_BARCODE,
      name: 'Oats duplicate',
      quantity: 2
    }),
    {
      ...localItem({ name: 'Homemade granola', quantity: 2, lowThreshold: 1 }),
      nameEdited: true
    } as SeedSourceItem & PantryItem,
    localItem({ name: 'Empty jar', quantity: 0 }),
    localItem({ barcode: 'not-a-barcode', name: 'Invalid barcode item', quantity: 1 })
  ]);
  const sourceBefore = JSON.parse(JSON.stringify(source));
  const random = fixedRandom(7);
  const plan = buildSeedPlan(source, {
    mode: 'seed',
    operationId: ' op-seed-1 ',
    now: 50_000,
    random
  });

  assert.deepEqual(source, sourceBefore, 'source snapshot is never mutated');
  assert.equal(plan.operationId, 'op-seed-1');
  assert.equal(plan.result.items, 4);
  assert.equal(plan.result.createdItems, 4);
  assert.equal(plan.result.mergedItems, 0);
  assert.equal(plan.result.movements, 3);
  assert.equal(plan.result.unitsAdded, 8);
  assert.equal(plan.result.zeroQuantityItems, 1);

  const metadataOps = plan.ops.filter(
    (op): op is Extract<(typeof plan.ops)[number], { collection: typeof PANTRY_ITEM_NSID }> =>
      op.collection === PANTRY_ITEM_NSID
  );
  const movementOps = plan.ops.filter(
    (op): op is Extract<(typeof plan.ops)[number], { collection: typeof PANTRY_MOVEMENT_NSID }> =>
      op.collection === PANTRY_MOVEMENT_NSID
  );
  assert.equal(metadataOps.length, 4);
  assert.equal(movementOps.length, 3);

  const oatsMetadata = metadataOps.find((op) => op.recordKey === OATS_KEY)!
    .record as WireItemRecord;
  assert.equal(oatsMetadata.name, 'Oats');
  assert.equal(oatsMetadata.brand, 'Acme');
  assert.equal(oatsMetadata.size, '500g');
  assert.equal(oatsMetadata.image, 'https://cdn.example.com/oats.png');
  assert.equal(oatsMetadata.barcode, OATS_BARCODE);
  assert.equal(oatsMetadata.lowThreshold, 2);
  assert.equal(oatsMetadata.nameEdited, false);
  assert.equal(oatsMetadata.updatedAt, 50_000);

  const oatsMovements = movementOps.filter(
    (op) => (op.record as WireMovementRecord).itemKey === OATS_KEY
  );
  assert.equal(oatsMovements.length, 1, 'duplicate local barcodes aggregate to one movement');
  assert.equal((oatsMovements[0].record as WireMovementRecord).delta, 5);
  assert.equal((oatsMovements[0].record as WireMovementRecord).source, 'manual');
  assert.equal((oatsMovements[0].record as WireMovementRecord).batchId, 'op-seed-1');
  assert.equal((oatsMovements[0].record as WireMovementRecord).itemName, 'Oats');

  const manualMetadata = metadataOps.filter((op) => isManualItemKey(op.recordKey));
  assert.equal(manualMetadata.length, 3, 'barcode-free, zero-quantity, and invalid-barcode items get manual keys');
  const keys = new Set(manualMetadata.map((op) => op.recordKey));
  assert.equal(keys.size, 3, 'manual item keys are unique');
  for (const op of manualMetadata) assert.equal(isManualItemKey(op.recordKey), true);

  const granola = metadataOps.find((op) => (op.record as WireItemRecord).name === 'Homemade granola')!;
  assert.equal((granola.record as WireItemRecord).nameEdited, true, 'known nameEdited flag is preserved');
  assert.equal(granola.record.barcode, undefined);
  const granolaMovement = movementOps.find(
    (op) => (op.record as WireMovementRecord).itemKey === granola.recordKey
  );
  assert.equal((granolaMovement?.record as WireMovementRecord | undefined)?.delta, 2);

  const emptyJar = metadataOps.find((op) => (op.record as WireItemRecord).name === 'Empty jar')!;
  assert.equal(
    movementOps.some((op) => (op.record as WireMovementRecord).itemKey === emptyJar.recordKey),
    false,
    'zero-quantity item writes metadata only'
  );

  const invalidBarcode = metadataOps.find(
    (op) => (op.record as WireItemRecord).name === 'Invalid barcode item'
  )!;
  assert.equal(invalidBarcode.record.barcode, undefined);
  assert.equal(isManualItemKey(invalidBarcode.recordKey), true);
});

test('buildSeedPlan avoids existing manual keys and is deterministic for the same inputs', () => {
  const now = 5_000;
  const zeroRandom = new Uint8Array(10);
  const firstKey = createManualItemKey(now, zeroRandom);
  const source: PantryData = localData([localItem({ name: 'Manual item', quantity: 1 })]);
  const plan = buildSeedPlan(source, {
    mode: 'seed',
    operationId: 'op-key',
    existingItemKeys: [firstKey],
    now,
    random: () => zeroRandom
  });
  const metadata = plan.ops.find((op) => op.collection === PANTRY_ITEM_NSID)!;
  assert.equal(metadata.collection, PANTRY_ITEM_NSID);
  if (metadata.collection !== PANTRY_ITEM_NSID) return;
  assert.equal(isManualItemKey(metadata.recordKey), true);
  assert.notEqual(metadata.recordKey, firstKey, 'existing shared manual key is not reused');

  const again = buildSeedPlan(source, {
    mode: 'seed',
    operationId: 'op-key',
    existingItemKeys: [firstKey],
    now,
    random: () => zeroRandom
  });
  assert.deepEqual(again, plan);
});

test('buildSeedPlan preserves valid shared manual ids while local ids mint fresh keys', () => {
  const now = 5_000;
  const zeroRandom = new Uint8Array(10);
  const sharedManualKey = createManualItemKey(now, zeroRandom);
  const source: PantryData = localData([
    localItem({ id: 'local-arbitrary', name: 'Local jar', quantity: 1 }),
    localItem({ id: sharedManualKey, name: 'Shared berries', quantity: 2 })
  ]);
  const plan = buildSeedPlan(source, {
    mode: 'merge',
    operationId: 'op-manual-preserve',
    now,
    random: () => zeroRandom
  });
  const metadata = plan.ops.filter(
    (op): op is Extract<(typeof plan.ops)[number], { collection: typeof PANTRY_ITEM_NSID }> =>
      op.collection === PANTRY_ITEM_NSID
  );
  const shared = metadata.find((op) => (op.record as WireItemRecord).name === 'Shared berries')!;
  assert.equal(shared.recordKey, sharedManualKey, 'valid shared manual key is preserved');
  const local = metadata.find((op) => (op.record as WireItemRecord).name === 'Local jar')!;
  assert.equal(isManualItemKey(local.recordKey), true);
  assert.notEqual(local.recordKey, sharedManualKey, 'minted key avoids source manual keys');
  assert.notEqual(local.recordKey, 'local-arbitrary', 'arbitrary local id is not reused');
});

test('seedSharedPantry seeds an empty Space and writes metadata plus opening movements through the outbox', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 10_000;
  const repo = makeRepo(store, { now: () => now });
  const source = localData([
    localItem({
      barcode: OATS_BARCODE,
      name: 'Oats',
      brand: 'Acme',
      size: '500g',
      image: 'https://cdn.example.com/oats.png',
      quantity: 3,
      lowThreshold: 1
    }),
    localItem({ name: 'Granola', quantity: 2, lowThreshold: 0 }),
    localItem({ barcode: RICE_BARCODE, name: 'Rice', quantity: 0, lowThreshold: 2 })
  ]);
  const sourceBefore = JSON.parse(JSON.stringify(source));

  now = 50_000;
  const result = unwrap(
    await seedSharedPantry(repo, source, {
      mode: 'seed',
      operationId: 'op-seed-1',
      now: () => now,
      random: fixedRandom(4)
    })
  );
  assert.equal(result.applied, true);
  assert.equal(result.alreadyApplied, false);
  assert.equal(result.items, 3);
  assert.equal(result.createdItems, 3);
  assert.equal(result.mergedItems, 0);
  assert.equal(result.movements, 2);
  assert.equal(result.unitsAdded, 5);
  assert.equal(result.zeroQuantityItems, 1);
  assert.deepEqual(source, sourceBefore, 'local snapshot is untouched');

  const view = await repo.loadView();
  assert.equal(view.data.items.length, 3);
  const oats = view.data.items.find((item) => item.id === OATS_KEY)!;
  assert.equal(oats.quantity, 3);
  assert.equal(oats.name, 'Oats');
  assert.equal(oats.brand, 'Acme');
  assert.equal(oats.size, '500g');
  assert.equal(oats.image, 'https://cdn.example.com/oats.png');
  assert.equal(oats.lowThreshold, 1);
  assert.equal(oats.barcode, OATS_BARCODE);

  const rice = view.data.items.find((item) => item.id === RICE_KEY)!;
  assert.equal(rice.quantity, 0);
  assert.equal(rice.lowThreshold, 2);

  const granola = view.data.items.find((item) => item.name === 'Granola')!;
  assert.equal(isManualItemKey(granola.id), true);
  assert.equal(granola.quantity, 2);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(entries.length, 5, 'three metadata records and two movements');
  const metadataEntries = entries.filter((entry) => entry.collection === PANTRY_ITEM_NSID);
  const movementEntries = entries.filter((entry) => entry.collection === PANTRY_MOVEMENT_NSID);
  assert.equal(metadataEntries.length, 3);
  assert.equal(movementEntries.length, 2);
  assert.equal(
    metadataEntries.some((entry) => (entry.record as WireItemRecord).itemKey === RICE_KEY),
    true
  );
  assert.equal(
    movementEntries.some((entry) => (entry.record as WireMovementRecord).itemKey === RICE_KEY),
    false,
    'zero-quantity item has no movement record'
  );
  for (const entry of movementEntries) {
    assert.equal(isValidTid(entry.recordKey), true, 'movement record keys are TIDs');
    const movement = entry.record as WireMovementRecord;
    assert.equal(movement.source, 'manual');
    assert.equal(movement.batchId, 'op-seed-1');
    assert.equal(movement.timestamp, 50_000);
  }
  assert.notEqual(
    await store.get(seedOperationKey(prodAlice, 'op-seed-1')),
    undefined,
    'operation marker is durably stored'
  );

  const cached = await cachedRecords(store, prodAlice);
  assert.equal(cached.length, 5);
  assert.equal(
    cached.some((entry) => entry.collection === PANTRY_MOVEMENT_NSID && entry.recordKey === rice.id),
    false
  );
});

test('seedSharedPantry never mutates local-only storage', async () => {
  const localPantry = localData([
    localItem({ barcode: OATS_BARCODE, name: 'Local Oats', quantity: 4, lowThreshold: 1 }),
    localItem({ name: 'Local granola', quantity: 1 })
  ]);
  const map = installFakeStorage({ [STORAGE_KEYS.data]: JSON.stringify(localPantry) });
  const localRepository = createLocalPantryRepository();
  const beforeMap = new Map(map.entries());
  const localSnapshot = localRepository.load();
  const snapshotJson = JSON.stringify(localSnapshot);

  const store = new InMemoryKeyValueStore();
  const sharedRepo = makeRepo(store, { now: () => 60_000 });
  const result = unwrap(
    await seedSharedPantry(sharedRepo, localSnapshot, {
      mode: 'seed',
      operationId: 'op-local-safe',
      now: () => 60_000,
      random: fixedRandom(5)
    })
  );
  assert.equal(result.applied, true);
  assert.deepEqual([...map.entries()], [...beforeMap.entries()], 'localStorage keys and values are unchanged');
  assert.equal(JSON.stringify(localSnapshot), snapshotJson);
  assert.deepEqual(localRepository.load(), localSnapshot);
  assert.equal((await sharedRepo.loadView()).data.items.length, 2);
});

test('seedSharedPantry merge adds local quantities to existing shared items without overwriting their metadata', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 10_000;
  const repo = makeRepo(store, { now: () => now });
  unwrap(
    await repo.createItem(
      { name: 'Shared Oats', brand: 'SharedCo', size: '1kg', barcode: OATS_BARCODE, lowThreshold: 1 },
      2,
      'scan'
    )
  );
  unwrap(
    await repo.createItem(
      { name: 'Shared Corn', brand: 'CornCo', barcode: CORN_BARCODE, lowThreshold: 3 },
      1,
      'scan'
    )
  );
  unwrap(await repo.createItem({ name: 'Shared manual' }, 0));
  const beforeEntries = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(beforeEntries.length, 5);

  now = 20_000;
  const source = localData([
    localItem({
      barcode: OATS_BARCODE,
      name: 'Local Oats',
      brand: 'LocalCo',
      size: '500g',
      image: 'https://cdn.example.com/local-oats.png',
      quantity: 3,
      lowThreshold: 5
    }),
    localItem({ barcode: CORN_BARCODE, name: 'Local Corn', quantity: 0 }),
    localItem({ barcode: RICE_BARCODE, name: 'Local Rice', brand: 'RiceCo', quantity: 4 }),
    localItem({ name: 'Local granola', quantity: 1 })
  ]);
  const result = unwrap(
    await seedSharedPantry(repo, source, {
      mode: 'merge',
      operationId: 'op-merge-1',
      now: () => now,
      random: fixedRandom(6)
    })
  );
  assert.equal(result.applied, true);
  assert.equal(result.items, 4);
  assert.equal(result.createdItems, 2, 'only the new barcode and new manual item get metadata');
  assert.equal(result.mergedItems, 2, 'existing barcode items are matched by key');
  assert.equal(result.movements, 3);
  assert.equal(result.unitsAdded, 8);
  assert.equal(result.zeroQuantityItems, 1);

  const view = await repo.loadView();
  const oats = view.data.items.find((item) => item.id === OATS_KEY)!;
  assert.equal(oats.quantity, 5, 'existing quantity 2 plus local 3');
  assert.equal(oats.name, 'Shared Oats', 'existing shared metadata is preserved');
  assert.equal(oats.brand, 'SharedCo');
  assert.equal(oats.size, '1kg');
  assert.equal(oats.lowThreshold, 1);

  const corn = view.data.items.find((item) => item.id === CORN_KEY)!;
  assert.equal(corn.quantity, 1, 'zero local quantity adds nothing');
  assert.equal(corn.name, 'Shared Corn');

  const rice = view.data.items.find((item) => item.id === RICE_KEY)!;
  assert.equal(rice.quantity, 4);
  assert.equal(rice.name, 'Local Rice');
  assert.equal(rice.brand, 'RiceCo');

  const manualItems = view.data.items.filter((item) => isManualItemKey(item.id));
  assert.equal(manualItems.length, 2, 'independent manual items remain distinct keys');
  assert.notEqual(manualItems[0].id, manualItems[1].id);
  for (const item of manualItems) assert.equal(isManualItemKey(item.id), true);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(entries.length, 10, 'five prior entries plus two metadata and three movements');
  const oatsMetadata = entries.filter(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      entry.recordKey === OATS_KEY &&
      (entry.record as WireItemRecord).updatedAt === 20_000
  );
  assert.equal(oatsMetadata.length, 0, 'merge does not rewrite existing shared metadata');

  const oatsMovements = entries.filter(
    (entry) =>
      entry.collection === PANTRY_MOVEMENT_NSID &&
      (entry.record as WireMovementRecord).itemKey === OATS_KEY &&
      (entry.record as WireMovementRecord).batchId === 'op-merge-1'
  );
  assert.equal(oatsMovements.length, 1);
  const oatsMovement = oatsMovements[0].record as WireMovementRecord;
  assert.equal(oatsMovement.delta, 3);
  assert.equal(oatsMovement.source, 'manual');
  assert.equal(oatsMovement.timestamp, 20_000);
  assert.equal(
    entries.some(
      (entry) =>
        entry.collection === PANTRY_MOVEMENT_NSID &&
        (entry.record as WireMovementRecord).itemKey === CORN_KEY &&
        (entry.record as WireMovementRecord).batchId === 'op-merge-1'
    ),
    false
  );

  const cachedOatsMetadata = (await cachedRecords(store, prodAlice)).filter(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      entry.authorDid === ALICE &&
      entry.recordKey === OATS_KEY
  );
  assert.equal(cachedOatsMetadata.length, 1);
  assert.equal((cachedOatsMetadata[0].record as WireItemRecord).updatedAt, 10_000);
  assert.equal(cachedOatsMetadata[0].authorDid, ALICE);
  assert.notEqual(
    await store.get(cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY)),
    undefined
  );
});

test('seedSharedPantry is idempotent for the same operation id across calls and repositories', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 15_000;
  const repo = makeRepo(store, { now: () => now });
  const source = localData([
    localItem({ barcode: OATS_BARCODE, name: 'Oats', quantity: 2 }),
    localItem({ name: 'Granola', quantity: 1 })
  ]);

  const first = unwrap(
    await seedSharedPantry(repo, source, {
      mode: 'seed',
      operationId: 'op-idempotent',
      now: () => 15_000,
      random: fixedRandom(8)
    })
  );
  assert.equal(first.applied, true);
  assert.equal(first.alreadyApplied, false);
  const entriesAfterFirst = await outboxEntries(store, prodAlice, () => now);
  const cachedAfterFirst = await cachedRecords(store, prodAlice);
  const viewAfterFirst = await repo.loadView();
  assert.equal(entriesAfterFirst.length, 4);

  now = 99_000;
  const repeat = unwrap(
    await seedSharedPantry(repo, source, {
      mode: 'seed',
      operationId: 'op-idempotent',
      now: () => now,
      random: fixedRandom(9)
    })
  );
  assert.equal(repeat.applied, false);
  assert.equal(repeat.alreadyApplied, true);
  assert.equal(repeat.items, first.items);
  assert.equal(repeat.movements, first.movements);
  assert.equal(repeat.unitsAdded, first.unitsAdded);

  const freshRepo = makeRepo(store, { now: () => now });
  const repeatFresh = unwrap(
    await seedSharedPantry(freshRepo, source, {
      mode: 'seed',
      operationId: 'op-idempotent',
      now: () => now,
      random: fixedRandom(9)
    })
  );
  assert.equal(repeatFresh.applied, false);
  assert.equal(repeatFresh.alreadyApplied, true);
  assert.deepEqual((await freshRepo.loadView()).data, viewAfterFirst.data);
  assert.equal((await outboxEntries(store, prodAlice, () => now)).length, entriesAfterFirst.length);
  assert.deepEqual(await cachedRecords(store, prodAlice), cachedAfterFirst);

  // A new operation id is distinct and may merge the snapshot again.
  const secondOperation = unwrap(
    await seedSharedPantry(freshRepo, source, {
      mode: 'merge',
      operationId: 'op-second',
      now: () => now,
      random: fixedRandom(9)
    })
  );
  assert.equal(secondOperation.applied, true);
  const viewAfterSecond = await freshRepo.loadView();
  assert.equal(viewAfterSecond.data.items.find((item) => item.id === OATS_KEY)?.quantity, 4);
});

test('seed retry after an interrupted commit does not restore stale metadata over a newer edit', async () => {
  let now = 20_000;
  const operationId = 'op-seed-edit-retry';
  const markerKey = seedOperationKey(prodAlice, operationId);
  let markerPuts = 0;
  let failCommittedMarker = true;
  const store = new FailingStore((key) => {
    if (key !== markerKey) return false;
    markerPuts += 1;
    return failCommittedMarker && markerPuts === 2;
  });
  const repo = makeRepo(store, { now: () => now });
  const source = localData([
    localItem({ barcode: OATS_BARCODE, name: 'Oats', lowThreshold: 1, quantity: 3 })
  ]);

  const interrupted = await seedSharedPantry(repo, source, {
    mode: 'seed',
    operationId,
    now: () => now,
    random: fixedRandom(4)
  });
  assert.equal(interrupted.ok, false);
  if (!interrupted.ok) assert.equal(interrupted.error.code, 'storage');

  const outbox = new Outbox({ store, now: () => now, random: fixedRandom(2) });
  const stranded = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(stranded.length, 2, 'planned metadata and movement were enqueued before failure');
  const staleMetadata = stranded.find((entry) => entry.collection === PANTRY_ITEM_NSID)!;
  assert.equal((staleMetadata.record as WireItemRecord).updatedAt, 20_000);
  await outbox.ack(prodAlice, staleMetadata.id);

  now = 30_000;
  unwrap(await repo.updateItem(OATS_KEY, { name: 'Oats Renamed' }));
  const editEntry = putEntries(await outboxEntries(store, prodAlice, () => now)).find(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      (entry.record as WireItemRecord).updatedAt === 30_000
  )!;
  assert.equal((editEntry.record as WireItemRecord).nameEdited, true);

  failCommittedMarker = false;
  now = 40_000;
  const retry = unwrap(
    await seedSharedPantry(repo, source, {
      mode: 'seed',
      operationId,
      now: () => now,
      random: fixedRandom(4)
    })
  );
  assert.equal(retry.applied, true);
  assert.equal(retry.alreadyApplied, false);

  const finalEntries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const oatsMetadataEntries = finalEntries.filter(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      (entry.record as WireItemRecord).itemKey === OATS_KEY
  );
  assert.deepEqual(
    oatsMetadataEntries.map((entry) => (entry.record as WireItemRecord).updatedAt),
    [30_000],
    'stale planned metadata is not re-enqueued over the newer edit'
  );
  assert.equal(
    finalEntries.filter(
      (entry) =>
        entry.collection === PANTRY_MOVEMENT_NSID &&
        (entry.record as WireMovementRecord).batchId === operationId
    ).length,
    1,
    'the opening movement still completes once'
  );

  const cachedOats = (await cachedRecords(store, prodAlice)).filter(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      entry.authorDid === ALICE &&
      entry.recordKey === OATS_KEY
  );
  assert.equal(cachedOats.length, 1);
  assert.equal((cachedOats[0].record as WireItemRecord).name, 'Oats Renamed');
  assert.equal((cachedOats[0].record as WireItemRecord).updatedAt, 30_000);

  const view = await repo.loadView();
  const oats = view.data.items.find((item) => item.id === OATS_KEY)!;
  assert.equal(oats.name, 'Oats Renamed');
  assert.equal(oats.quantity, 3);
  assert.equal(JSON.parse((await store.get(markerKey))!).status, 'committed');
});

test('seed retry replays newer outbox metadata into cache instead of stale planned metadata', async () => {
  let now = 20_000;
  const operationId = 'op-seed-cache-repair';
  const markerKey = seedOperationKey(prodAlice, operationId);
  const itemCacheKey = cachedRecordKey(prodAlice, ALICE, PANTRY_ITEM_NSID, OATS_KEY);
  let markerPuts = 0;
  let failEditCacheWrite = false;
  const store = new FailingStore((key) => {
    if (key === markerKey) {
      markerPuts += 1;
      return markerPuts === 2;
    }
    return failEditCacheWrite && key === itemCacheKey;
  });
  const repo = makeRepo(store, { now: () => now });
  const source = localData([
    localItem({ barcode: OATS_BARCODE, name: 'Oats', quantity: 2 })
  ]);

  const interrupted = await seedSharedPantry(repo, source, {
    mode: 'seed',
    operationId,
    now: () => now,
    random: fixedRandom(4)
  });
  assert.equal(interrupted.ok, false);

  now = 30_000;
  failEditCacheWrite = true;
  const edit = await repo.updateItem(OATS_KEY, { name: 'Oats Renamed' });
  assert.equal(edit.ok, false, 'cache write fails but the newer edit stays durable in the outbox');
  failEditCacheWrite = false;
  const cachedAfterEdit = (await cachedRecords(store, prodAlice)).find(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      entry.authorDid === ALICE &&
      entry.recordKey === OATS_KEY
  )!;
  assert.equal((cachedAfterEdit.record as WireItemRecord).updatedAt, 20_000);

  now = 40_000;
  const retry = unwrap(
    await seedSharedPantry(repo, source, {
      mode: 'seed',
      operationId,
      now: () => now,
      random: fixedRandom(4)
    })
  );
  assert.equal(retry.applied, true);

  const cachedAfterRetry = (await cachedRecords(store, prodAlice)).find(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      entry.authorDid === ALICE &&
      entry.recordKey === OATS_KEY
  )!;
  assert.equal((cachedAfterRetry.record as WireItemRecord).name, 'Oats Renamed');
  assert.equal((cachedAfterRetry.record as WireItemRecord).updatedAt, 30_000);
  const view = await repo.loadView();
  const oats = view.data.items.find((item) => item.id === OATS_KEY)!;
  assert.equal(oats.name, 'Oats Renamed');
  assert.equal(oats.quantity, 2);
});

test('parseSeedPlan rejects malformed seed plans and outbox keys stay scoped', async () => {
  const store = new InMemoryKeyValueStore();
  const repo = makeRepo(store, { now: () => 1_000 });
  const bad = await repo.applySeedPlan(() => ({
    version: 1,
    operationId: 'bad',
    mode: 'seed',
    ops: [{ collection: PANTRY_ITEM_NSID, recordKey: OATS_KEY, record: { $type: PANTRY_ITEM_NSID } }],
    result: { items: 0, createdItems: 0, mergedItems: 0, movements: 0, unitsAdded: 0, zeroQuantityItems: 0 }
  }) as never);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.code, 'invalid-input');
  assert.equal((await store.listKeys(outboxPrefix(prodAlice))).length, 0);
  assert.equal((await store.listKeys(cachePrefix(prodAlice))).length, 0);
  assert.equal((await store.listKeys(seedOperationKey(prodAlice, 'bad'))).length, 0);

  const invalidMode = await seedSharedPantry(repo, [], {
    mode: 'wrong' as 'seed',
    operationId: 'op'
  });
  assert.equal(invalidMode.ok, false);
  if (!invalidMode.ok) assert.equal(invalidMode.error.code, 'invalid-input');
});
