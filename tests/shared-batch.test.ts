import test from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import { STORAGE_KEYS } from '../src/lib/profile.ts';
import { createScanQueueStore } from '../src/lib/scanQueue.ts';
import {
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID
} from '../src/lib/shared/records.ts';
import type { WireItemRecord, WireMovementRecord } from '../src/lib/atproto/records.ts';
import { isValidTid } from '../src/lib/atproto/records.ts';
import { barcodeItemKey, isManualItemKey } from '../src/lib/shared/keys.ts';
import { InMemoryKeyValueStore, type KeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import {
  cachePrefix,
  outboxPrefix,
  type SyncScope
} from '../src/lib/sync/namespaces.ts';
import { Outbox, type OutboxEntry, type OutboxPutEntry } from '../src/lib/sync/outbox.ts';
import {
  createSharedPantryRepository,
  type SharedPantryRepository
} from '../src/lib/repository/sharedPantryRepository.ts';
import type { RepositoryResult } from '../src/lib/repository/pantryRepository.ts';
import type { PantryItem, QueuedScan } from '../src/lib/types.ts';

const OATS_BARCODE = '4006381333931';
const CORN_BARCODE = '96385074';
const RICE_BARCODE = '036000291452';
const OATS_KEY = barcodeItemKey(OATS_BARCODE)!;
const CORN_KEY = barcodeItemKey(CORN_BARCODE)!;
const RICE_KEY = barcodeItemKey(RICE_BARCODE)!;
const SHARED_MANUAL_KEY = 'manual-01ARZ3NDEKTSV4RRFFQ69G5FAV';

const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
const ALICE = 'did:plc:alice';
const prodAlice: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_A };

function fixedRandom(byte = 1) {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

function unwrap<T>(result: RepositoryResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`);
  return (result as { ok: true; value: T }).value;
}

function queued(patch: Partial<QueuedScan> & { name: string; count: number }): QueuedScan {
  const barcode = patch.barcode;
  return {
    key: patch.key ?? barcode ?? `manual-${patch.name}`,
    ...(barcode ? { barcode } : {}),
    name: patch.name,
    brand: patch.brand ?? '',
    size: patch.size ?? '',
    image: patch.image ?? '',
    lowThreshold: patch.lowThreshold ?? 0,
    count: patch.count,
    nameEdited: patch.nameEdited ?? false,
    lookupState: patch.lookupState ?? 'done',
    createdAt: patch.createdAt ?? 1,
    updatedAt: patch.updatedAt ?? 1
  };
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

function batchMovements(entries: OutboxPutEntry[], batchId: string): OutboxPutEntry[] {
  return entries.filter(
    (entry) =>
      entry.collection === PANTRY_MOVEMENT_NSID &&
      (entry.record as WireMovementRecord).batchId === batchId
  );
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

test('shared batch creates metadata and one batchId movements for new/existing/manual items', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 10_000;
  const repo = makeRepo(store, { now: () => now });
  unwrap(
    await repo.createItem(
      { name: 'Oats', brand: 'OldCo', size: '500g', barcode: OATS_BARCODE, lowThreshold: 1 },
      2,
      'scan'
    )
  );

  now = 20_000;
  const batchId = 'batch-mixed-1';
  const queue = [
    queued({
      key: OATS_BARCODE,
      barcode: OATS_BARCODE,
      name: 'Oats Plus',
      brand: 'NewCo',
      size: '1kg',
      image: 'https://cdn.example.com/oats.png',
      lowThreshold: 3,
      count: 3,
      nameEdited: true
    }),
    queued({ key: CORN_BARCODE, barcode: CORN_BARCODE, name: 'Corn', count: 2 }),
    queued({
      key: 'manual-not-a-shared-key',
      name: 'Paper towels',
      lowThreshold: 1,
      count: 4,
      nameEdited: true
    })
  ];

  const result = unwrap(await repo.applyScanQueue(queue, batchId));
  assert.deepEqual(result, { applied: true, unitsAdded: 9, createdItems: 2, updatedItems: 1 });

  const view = await repo.loadView();
  const oats = byId(view.data.items, OATS_KEY);
  assert.equal(oats.quantity, 5);
  assert.equal(oats.name, 'Oats Plus');
  assert.equal(oats.brand, 'NewCo');
  assert.equal(oats.size, '1kg');
  assert.equal(oats.image, 'https://cdn.example.com/oats.png');
  assert.equal(oats.lowThreshold, 3);
  assert.equal(byId(view.data.items, CORN_KEY).quantity, 2);

  const manual = view.data.items.find((item) => item.name === 'Paper towels');
  assert.ok(manual);
  assert.equal(isManualItemKey(manual!.id), true, 'manual queue keys become shared manual item keys');
  assert.equal(manual!.id.startsWith('manual-'), true);
  assert.notEqual(manual!.id, 'manual-not-a-shared-key');
  assert.equal(manual!.quantity, 4);
  assert.equal(manual!.lowThreshold, 1);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const batch = batchMovements(entries, batchId);
  assert.equal(batch.length, 3, 'one movement per queued item');
  const movementKeys = batch.map((entry) => entry.recordKey);
  assert.equal(new Set(movementKeys).size, 3, 'movement record keys are unique');
  for (const entry of batch) assert.equal(isValidTid(entry.recordKey), true);
  assert.deepEqual(
    batch.map((entry) => (entry.record as WireMovementRecord).itemKey).sort(),
    [OATS_KEY, CORN_KEY, manual!.id].sort()
  );
  for (const entry of batch) {
    const record = entry.record as WireMovementRecord;
    assert.equal(record.source, 'scan');
    assert.equal(record.batchId, batchId);
    assertNoQuantityField(record);
  }
  const oatsMovement = batch.find(
    (entry) => (entry.record as WireMovementRecord).itemKey === OATS_KEY
  )!;
  assert.equal((oatsMovement.record as WireMovementRecord).delta, 3);
  assert.equal((oatsMovement.record as WireMovementRecord).itemName, 'Oats Plus');
  assert.equal((oatsMovement.record as WireMovementRecord).timestamp, 20_000);

  const oatsItemEntries = entries.filter(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      (entry.record as WireItemRecord).itemKey === OATS_KEY
  );
  const batchItemEntry = oatsItemEntries.find(
    (entry) => (entry.record as WireItemRecord).updatedAt === 20_000
  );
  assert.ok(batchItemEntry, 'existing item metadata was updated by the batch');
  assert.equal((batchItemEntry.record as WireItemRecord).name, 'Oats Plus');
  assert.equal((batchItemEntry.record as WireItemRecord).nameEdited, true);
  assert.equal((batchItemEntry.record as WireItemRecord).brand, 'NewCo');
  assertNoQuantityField(batchItemEntry.record);

  const cachedBatchMovements = (
    await repo.loadView()
  ).data.movements.filter((movement) => movement.batchId === batchId);
  assert.equal(cachedBatchMovements.length, 3);
  assert.equal(
    cachedBatchMovements.find((movement) => movement.itemId === OATS_KEY)?.delta,
    3
  );
  assert.equal(
    cachedBatchMovements.find((movement) => movement.itemId === OATS_KEY)?.quantityAfter,
    5
  );
});

test('restocking an existing item preserves typed-name protection and typed name', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 15_000;
  const repo = makeRepo(store, { now: () => now });
  unwrap(await repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 1, 'scan'));
  unwrap(await repo.updateItem(OATS_KEY, { name: 'My Oats' }));

  now = 25_000;
  const batchId = 'batch-typed-name-restock';
  const result = unwrap(
    await repo.applyScanQueue(
      [
        queued({
          key: OATS_BARCODE,
          barcode: OATS_BARCODE,
          name: 'Oats (lookup)',
          count: 2
        })
      ],
      batchId
    )
  );
  assert.deepEqual(result, { applied: true, unitsAdded: 2, createdItems: 0, updatedItems: 1 });

  const view = await repo.loadView();
  const oats = byId(view.data.items, OATS_KEY);
  assert.equal(oats.name, 'My Oats', 'restock keeps the household typed name');
  assert.equal(oats.quantity, 3);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const batchItem = entries.find(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      (entry.record as WireItemRecord).itemKey === OATS_KEY &&
      (entry.record as WireItemRecord).updatedAt === 25_000
  );
  assert.ok(batchItem, 'restock wrote updated metadata');
  assert.equal((batchItem.record as WireItemRecord).name, 'My Oats');
  assert.equal((batchItem.record as WireItemRecord).nameEdited, true);
});

test('repeated finalize of the same shared batch is a no-op in-session and after reload', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 30_000;
  const repo = makeRepo(store, { now: () => now });
  const batchId = 'batch-retry-1';
  const queue = [
    queued({ key: OATS_BARCODE, barcode: OATS_BARCODE, name: 'Oats', count: 3 }),
    queued({
      key: SHARED_MANUAL_KEY,
      name: 'Paper towels',
      count: 2,
      nameEdited: true
    })
  ];

  const first = unwrap(await repo.applyScanQueue(queue, batchId));
  assert.equal(first.applied, true);
  assert.equal(first.unitsAdded, 5);
  const entriesAfterFirst = putEntries(await outboxEntries(store, prodAlice, () => now));
  const cacheBefore = await repo.loadView();
  assert.equal(byId(cacheBefore.data.items, OATS_KEY).quantity, 3);
  assert.equal(byId(cacheBefore.data.items, SHARED_MANUAL_KEY).quantity, 2);
  const movementKeys = batchMovements(entriesAfterFirst, batchId)
    .map((entry) => entry.recordKey)
    .sort();

  now = 30_500;
  const second = unwrap(await repo.applyScanQueue(queue, batchId));
  assert.deepEqual(second, { applied: false, unitsAdded: 0, createdItems: 0, updatedItems: 0 });

  // Simulate reloading the app over the same durable store.
  const reloaded = makeRepo(store, { now: () => now });
  const retry = unwrap(await reloaded.applyScanQueue(queue, batchId));
  assert.deepEqual(retry, { applied: false, unitsAdded: 0, createdItems: 0, updatedItems: 0 });

  const entriesAfterRetry = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(entriesAfterRetry.length, entriesAfterFirst.length, 'no duplicate outbox entries');
  assert.deepEqual(
    batchMovements(entriesAfterRetry, batchId)
      .map((entry) => entry.recordKey)
      .sort(),
    movementKeys,
    'movement TIDs stay stable and unchanged'
  );
  const view = await reloaded.loadView();
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 3);
  assert.equal(byId(view.data.items, SHARED_MANUAL_KEY).quantity, 2);
  assert.equal(view.data.movements.filter((movement) => movement.batchId === batchId).length, 2);

  // Empty pending input and missing batch ids never write.
  const empty = unwrap(
    await reloaded.applyScanQueue([queued({ name: 'Zero', count: 0 })], 'empty-batch')
  );
  assert.equal(empty.applied, false);
  const missing = await reloaded.applyScanQueue(queue, '   ');
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.code, 'invalid-input');
  assert.equal(
    putEntries(await outboxEntries(store, prodAlice, () => now)).length,
    entriesAfterFirst.length
  );
});

test('crash between shared commit and queue clear rejects a retry from cache or outbox', async () => {
  const batchId = 'batch-crash-1';
  const queue = [queued({ key: CORN_BARCODE, barcode: CORN_BARCODE, name: 'Corn', count: 4 })];
  let now = 40_000;

  // Crash with both cache and outbox holding the batch (queue still persisted).
  const store = new InMemoryKeyValueStore();
  const repo = makeRepo(store, { now: () => now });
  assert.equal(unwrap(await repo.applyScanQueue(queue, batchId)).applied, true);
  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(entries.length, 2);
  now = 40_100;
  const afterCrash = makeRepo(store, { now: () => now });
  const retry = unwrap(await afterCrash.applyScanQueue(queue, batchId));
  assert.equal(retry.applied, false);
  assert.equal(byId(await afterCrash.loadView().then((view) => view.data.items), CORN_KEY).quantity, 4);
  assert.equal((await outboxEntries(store, prodAlice, () => now)).length, 2);

  // Cache-only: outbox was flushed/acked, stale queue still retries.
  const cacheOnlyStore = new InMemoryKeyValueStore();
  const cacheOnlyRepo = makeRepo(cacheOnlyStore, { now: () => 40_000 });
  assert.equal(unwrap(await cacheOnlyRepo.applyScanQueue(queue, batchId)).applied, true);
  const outbox = new Outbox({ store: cacheOnlyStore, now: () => 40_000, random: fixedRandom(2) });
  for (const entry of await outbox.list(prodAlice)) await outbox.ack(prodAlice, entry.id);
  assert.equal((await outboxEntries(cacheOnlyStore, prodAlice, () => 40_000)).length, 0);
  const cacheRetry = unwrap(await makeRepo(cacheOnlyStore, { now: () => 40_100 }).applyScanQueue(queue, batchId));
  assert.equal(cacheRetry.applied, false);
  assert.equal((await outboxEntries(cacheOnlyStore, prodAlice, () => 40_100)).length, 0);
  assert.equal(
    byId((await cacheOnlyRepo.load()).items, CORN_KEY).quantity,
    4
  );

  // Outbox-only: crash after enqueue before cache write; retry must not re-enqueue
  // and must replay the missing cached records from the durable outbox entries.
  const outboxOnlyStore = new InMemoryKeyValueStore();
  const outboxOnlyRepo = makeRepo(outboxOnlyStore, { now: () => 40_000 });
  assert.equal(unwrap(await outboxOnlyRepo.applyScanQueue(queue, batchId)).applied, true);
  for (const key of await outboxOnlyStore.listKeys(cachePrefix(prodAlice))) {
    await outboxOnlyStore.delete(key);
  }
  assert.equal((await outboxOnlyStore.listKeys(cachePrefix(prodAlice))).length, 0);
  const repairedRepo = makeRepo(outboxOnlyStore, { now: () => 40_100 });
  const outboxRetry = unwrap(await repairedRepo.applyScanQueue(queue, batchId));
  assert.equal(outboxRetry.applied, false);
  assert.equal((await outboxEntries(outboxOnlyStore, prodAlice, () => 40_100)).length, 2);
  assert.equal(
    (await outboxOnlyStore.listKeys(cachePrefix(prodAlice))).length,
    2,
    'missing cache records are replayed from the outbox on retry'
  );
  const repaired = await repairedRepo.loadView();
  assert.equal(byId(repaired.data.items, CORN_KEY).quantity, 4);
  assert.equal(repaired.data.movements.filter((movement) => movement.batchId === batchId).length, 1);
});

test('shared batch clamps counts and aggregates duplicate items without cross-batch collisions', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 50_000;
  const repo = makeRepo(store, { now: () => now, random: fixedRandom(9) });
  unwrap(await repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 9998, 'scan'));

  now = 60_000;
  const batchId = 'batch-clamp-1';
  const queue = [
    // At 9998, adding 5 only adds 1 effective unit but records requested delta 5.
    queued({ key: OATS_BARCODE, barcode: OATS_BARCODE, name: 'Oats', count: 5 }),
    // 1.6 rounds to 2; 25000 clamps to 9999; zero/negative entries are skipped.
    queued({ key: CORN_BARCODE, barcode: CORN_BARCODE, name: 'Corn', count: 1.6 }),
    queued({ key: RICE_BARCODE, barcode: RICE_BARCODE, name: 'Rice', count: 25_000 }),
    queued({ key: 'manual-zero', name: 'Zero', count: 0 }),
    queued({ key: 'manual-negative', name: 'Negative', count: -3 }),
    // Same normalized barcode twice in one batch aggregates the count.
    queued({ key: '0012345678905', barcode: '0012345678905', name: 'Beans', count: 2 }),
    queued({ key: '012345678905', barcode: '012345678905', name: 'Beans', count: 3 }),
    // Two normal manual queue keys mint distinct shared manual keys.
    queued({ key: 'manual-local-a', name: 'Tape', count: 1 }),
    queued({ key: 'manual-local-b', name: 'Glue', count: 1 })
  ];

  const result = unwrap(await repo.applyScanQueue(queue, batchId));
  assert.deepEqual(result, { applied: true, unitsAdded: 1 + 2 + 9999 + 5 + 1 + 1, createdItems: 5, updatedItems: 1 });

  const view = await repo.loadView();
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 9999);
  assert.equal(byId(view.data.items, CORN_KEY).quantity, 2);
  assert.equal(byId(view.data.items, RICE_KEY).quantity, 9999);
  const beansId = barcodeItemKey('012345678905')!;
  assert.equal(byId(view.data.items, beansId).quantity, 5);
  const manualItems = view.data.items.filter((item) => item.name === 'Tape' || item.name === 'Glue');
  assert.equal(manualItems.length, 2);
  assert.notEqual(manualItems[0].id, manualItems[1].id);
  for (const item of manualItems) assert.equal(isManualItemKey(item.id), true);
  assert.equal(view.data.items.some((item) => item.name === 'Zero' || item.name === 'Negative'), false);

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const batch = batchMovements(entries, batchId);
  assert.equal(batch.length, 6, 'existing + 3 new barcoded + 2 manual; duplicates aggregate');

  const oatsMovement = batch.find(
    (entry) => (entry.record as WireMovementRecord).itemKey === OATS_KEY
  )!;
  assert.equal(
    (oatsMovement.record as WireMovementRecord).delta,
    5,
    'wire movement stores the requested count; the fold clamps 9998 + 5 to 9999'
  );
  const oatsViewMovement = view.data.movements.find(
    (movement) => movement.batchId === batchId && movement.itemId === OATS_KEY
  );
  assert.equal(oatsViewMovement?.delta, 1, 'view reports the effective clamped delta');
  assert.equal(oatsViewMovement?.quantityAfter, 9999);

  const riceMovement = batch.find(
    (entry) => (entry.record as WireMovementRecord).itemKey === RICE_KEY
  )!;
  assert.equal((riceMovement.record as WireMovementRecord).delta, 9999);
  const cornMovement = batch.find(
    (entry) => (entry.record as WireMovementRecord).itemKey === CORN_KEY
  )!;
  assert.equal((cornMovement.record as WireMovementRecord).delta, 2);
  const beansMovements = batch.filter(
    (entry) => (entry.record as WireMovementRecord).itemKey === beansId
  );
  assert.equal(beansMovements.length, 1);
  assert.equal((beansMovements[0].record as WireMovementRecord).delta, 5);
});

class FailingStore implements KeyValueStore {
  private readonly inner = new InMemoryKeyValueStore();
  private puts = 0;
  private deletesAttempted = 0;
  private readonly shouldFail: (key: string, putIndex: number) => boolean;
  private readonly shouldFailDelete?: (key: string, deleteIndex: number) => boolean;
  readonly deletes: Array<{ key: string; existed: boolean }> = [];

  constructor(
    shouldFail: (key: string, putIndex: number) => boolean,
    shouldFailDelete?: (key: string, deleteIndex: number) => boolean
  ) {
    this.shouldFail = shouldFail;
    this.shouldFailDelete = shouldFailDelete;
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
    this.deletesAttempted += 1;
    this.deletes.push({ key, existed: (await this.inner.get(key)) !== undefined });
    if (this.shouldFailDelete?.(key, this.deletesAttempted)) {
      return Promise.reject(new Error(`simulated delete failure for ${key}`));
    }
    return this.inner.delete(key);
  }
  listKeys(prefix: string) {
    return this.inner.listKeys(prefix);
  }
  clearPrefix(prefix: string) {
    return this.inner.clearPrefix(prefix);
  }
}

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key: string): string | null {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    }
  };
}

test('shared batch rolls back enqueued entries when a later enqueue fails', async () => {
  // Two records (metadata + movement): puts are TID state, item entry,
  // TID state, movement entry. Fail on the 4th put so the item entry is durable
  // before rollback removes it and no cache records are written.
  const failing = new FailingStore((_key, index) => index >= 4);
  const repo = makeRepo(failing, { now: () => 70_000 });
  const result = await repo.applyScanQueue(
    [queued({ key: OATS_BARCODE, barcode: OATS_BARCODE, name: 'Oats', count: 2 })],
    'batch-fail-1'
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'storage');
  assert.equal((await outboxEntries(failing, prodAlice, () => 70_000)).length, 0);
  assert.equal((await failing.listKeys(cachePrefix(prodAlice))).length, 0);
  assert.equal((await repo.loadView()).data.items.length, 0);
  const outboxDeletes = failing.deletes.filter((entry) =>
    entry.key.startsWith(outboxPrefix(prodAlice))
  );
  assert.equal(outboxDeletes.length, 1, 'first outbox entry was rolled back');
  assert.equal(outboxDeletes[0].existed, true, 'rolled-back entry was durable before removal');
});

test('shared batch retry completes a partially enqueued batch with stable keys and no orphans', async () => {
  let now = 90_000;
  let crashing = true;
  // Put 9 is the fourth batch entry (manual item movement), leaving Oats
  // metadata, Oats movement (with batchId), and manual metadata durable.
  // Rollback deletes also fail, simulating a crash that strands partial state.
  const store = new FailingStore(
    (_key, index) => crashing && index === 9,
    (key) => crashing && key.startsWith(outboxPrefix(prodAlice))
  );
  const repo = makeRepo(store, { now: () => now, random: fixedRandom(5) });
  const batchId = 'batch-partial-enqueue';
  const queue = [
    queued({ key: OATS_BARCODE, barcode: OATS_BARCODE, name: 'Oats', count: 2 }),
    queued({ key: 'manual-local-paper', name: 'Paper towels', count: 3, nameEdited: true })
  ];

  const first = await repo.applyScanQueue(queue, batchId);
  assert.equal(first.ok, false);
  if (!first.ok) {
    assert.equal(first.error.code, 'storage');
    assert.match(first.error.message, /rollback failed/i);
    assert.match(first.error.message, /partial outbox entries remain/i);
  }
  const partialEntries = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(partialEntries.length, 3, 'three entries stayed durable after failed rollback');
  assert.equal(batchMovements(partialEntries, batchId).length, 1, 'partial batch has one movement');
  const manualMetadataEntry = partialEntries.find(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      (entry.record as WireItemRecord).name === 'Paper towels'
  );
  assert.ok(manualMetadataEntry, 'manual metadata entry is durable');
  const plannedManualKey = (manualMetadataEntry.record as WireItemRecord).itemKey;
  assert.equal(isManualItemKey(plannedManualKey), true);

  // A partial shared batch must not let next-load recovery clear the queue.
  const partialStorage = memoryStorage({
    [STORAGE_KEYS.scanQueue]: JSON.stringify({
      version: 1,
      reviewIndex: 0,
      batchId,
      updatedAt: 123,
      items: queue
    }),
    [STORAGE_KEYS.data]: JSON.stringify({ version: 1, items: [], movements: [] })
  });
  const partialLoad = createScanQueueStore({ storage: partialStorage });
  assert.equal(
    await partialLoad.setSharedBatchDetector((id) => repo.isBatchCommitted(id)),
    false
  );
  assert.equal(get(partialLoad).items.length, 2, 'partial batch keeps the stale queue for retry');

  // Retry with a new clock and random source: the persisted plan keeps the same
  // manual key and only enqueues the one missing operation.
  crashing = false;
  now = 95_000;
  const reloaded = makeRepo(store, { now: () => now, random: fixedRandom(6) });
  const retry = unwrap(await reloaded.applyScanQueue(queue, batchId));
  assert.deepEqual(retry, { applied: true, unitsAdded: 5, createdItems: 2, updatedItems: 0 });

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(entries.length, 4, 'metadata and movement per item, no duplicates');
  const movements = batchMovements(entries, batchId);
  assert.equal(movements.length, 2);
  assert.deepEqual(
    movements.map((entry) => (entry.record as WireMovementRecord).itemKey).sort(),
    [OATS_KEY, plannedManualKey].sort()
  );
  assert.equal(new Set(movements.map((entry) => entry.recordKey)).size, 2);
  const manualMetadataEntries = entries.filter(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      (entry.record as WireItemRecord).itemKey === plannedManualKey
  );
  assert.equal(manualMetadataEntries.length, 1, 'manual item metadata is not duplicated or orphaned');
  const manualMetadataKeys = entries
    .filter(
      (entry) =>
        entry.collection === PANTRY_ITEM_NSID &&
        (entry.record as WireItemRecord).name === 'Paper towels'
    )
    .map((entry) => (entry.record as WireItemRecord).itemKey);
  assert.deepEqual(manualMetadataKeys, [plannedManualKey]);

  const view = await reloaded.loadView();
  assert.equal(view.data.items.length, 2);
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 2);
  const manual = byId(view.data.items, plannedManualKey);
  assert.equal(manual.quantity, 3);
  assert.equal(manual.name, 'Paper towels');

  const secondRetry = unwrap(await reloaded.applyScanQueue(queue, batchId));
  assert.deepEqual(secondRetry, { applied: false, unitsAdded: 0, createdItems: 0, updatedItems: 0 });
  assert.equal((await outboxEntries(store, prodAlice, () => now)).length, 4);
});

test('retry after partial cache write crash repairs missing cached records without re-enqueueing', async () => {
  let now = 100_000;
  let failCache = true;
  // Put 1 plan, 2/3 metadata entry, 4/5 movement entry, 6 metadata cache,
  // 7 movement cache -> fail second cache write after all outbox entries exist.
  const store = new FailingStore((_key, index) => failCache && index >= 7);
  const repo = makeRepo(store, { now: () => now });
  const batchId = 'batch-partial-cache';
  const queue = [queued({ key: CORN_BARCODE, barcode: CORN_BARCODE, name: 'Corn', count: 4 })];

  const first = await repo.applyScanQueue(queue, batchId);
  assert.equal(first.ok, false);
  if (!first.ok) assert.equal(first.error.code, 'storage');
  assert.equal((await outboxEntries(store, prodAlice, () => now)).length, 2);
  assert.equal(
    (await store.listKeys(cachePrefix(prodAlice))).length,
    1,
    'only metadata reached cache before the crash'
  );

  failCache = false;
  now = 100_500;
  const reloaded = makeRepo(store, { now: () => now });
  const retry = unwrap(await reloaded.applyScanQueue(queue, batchId));
  assert.deepEqual(retry, { applied: false, unitsAdded: 0, createdItems: 0, updatedItems: 0 });
  assert.equal((await outboxEntries(store, prodAlice, () => now)).length, 2, 'no duplicate entries');
  assert.equal(
    (await store.listKeys(cachePrefix(prodAlice))).length,
    2,
    'missing movement cache record was repaired'
  );
  const view = await reloaded.loadView();
  assert.equal(byId(view.data.items, CORN_KEY).quantity, 4);
  assert.equal(view.data.movements.filter((movement) => movement.batchId === batchId).length, 1);
});

test('newer metadata edit supersedes stale batch plan metadata on retry and commit checks', async () => {
  let now = 10_000;
  let failAt: number | null = null;
  const store = new FailingStore((_key, index) => failAt !== null && index === failAt);
  const repo = makeRepo(store, { now: () => now });
  unwrap(
    await repo.createItem(
      { name: 'Oats', barcode: OATS_BARCODE, lowThreshold: 1 },
      0,
      'scan'
    )
  );

  now = 20_000;
  const batchId = 'batch-newer-edit';
  const queue = [
    queued({ key: OATS_BARCODE, barcode: OATS_BARCODE, name: 'Oats Plus', count: 2 })
  ];
  // Put 4 saves the batch plan; 5-6 enqueue metadata; 7-8 enqueue movement.
  // Fail saving the movement entry so rollback removes the planned metadata
  // cleanly and only the batch plan remains.
  failAt = 8;
  const first = await repo.applyScanQueue(queue, batchId);
  assert.equal(first.ok, false);
  if (!first.ok) assert.equal(first.error.code, 'storage');
  const afterFailure = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(afterFailure.length, 1, 'only the original createItem metadata entry remains');
  assert.equal((afterFailure[0]!.record as WireItemRecord).updatedAt, 10_000);

  failAt = null;
  now = 30_000;
  unwrap(await repo.updateItem(OATS_KEY, { name: 'Oats Renamed', lowThreshold: 4 }));
  const editedEntries = putEntries(await outboxEntries(store, prodAlice, () => now));
  assert.equal(editedEntries.length, 2);
  const editEntry = editedEntries[1]!;
  assert.equal((editEntry.record as WireItemRecord).updatedAt, 30_000);
  assert.equal((editEntry.record as WireItemRecord).name, 'Oats Renamed');
  assert.equal(
    await repo.isBatchCommitted(batchId),
    false,
    'superseded metadata does not hide the still-missing movement'
  );

  now = 40_000;
  const retry = unwrap(await repo.applyScanQueue(queue, batchId));
  assert.deepEqual(retry, { applied: true, unitsAdded: 2, createdItems: 0, updatedItems: 1 });

  const entries = putEntries(await outboxEntries(store, prodAlice, () => now));
  const metadataEntries = entries.filter(
    (entry) =>
      entry.collection === PANTRY_ITEM_NSID &&
      (entry.record as WireItemRecord).itemKey === OATS_KEY
  );
  assert.deepEqual(
    metadataEntries
      .map((entry) => (entry.record as WireItemRecord).updatedAt ?? -1)
      .sort((a, b) => a - b),
    [10_000, 30_000],
    'stale planned metadata is not re-enqueued over the newer edit'
  );
  const editRecord = metadataEntries.find(
    (entry) => (entry.record as WireItemRecord).updatedAt === 30_000
  )!.record as WireItemRecord;
  assert.equal(editRecord.name, 'Oats Renamed');
  assert.equal(editRecord.lowThreshold, 4);
  assert.equal(batchMovements(entries, batchId).length, 1, 'missing movement is still enqueued');

  const view = await repo.loadView();
  const oats = byId(view.data.items, OATS_KEY);
  assert.equal(oats.name, 'Oats Renamed');
  assert.equal(oats.lowThreshold, 4);
  assert.equal(oats.quantity, 2);

  assert.equal(
    await repo.isBatchCommitted(batchId),
    true,
    'newer metadata supersedes the plan op once the movement exists'
  );

  // An outbox-acked batch plus a newer edit still counts as committed and
  // never restores stale plan metadata into cache.
  const outbox = new Outbox({ store, now: () => now, random: fixedRandom(2) });
  for (const entry of await outbox.list(prodAlice)) await outbox.ack(prodAlice, entry.id);
  now = 50_000;
  unwrap(await repo.updateItem(OATS_KEY, { name: 'Oats Final' }));
  assert.equal(await repo.isBatchCommitted(batchId), true);
  for (const entry of await outbox.list(prodAlice)) await outbox.ack(prodAlice, entry.id);
  assert.equal(await repo.isBatchCommitted(batchId), true);
  const finalView = await repo.loadView();
  const finalOats = byId(finalView.data.items, OATS_KEY);
  assert.equal(finalOats.name, 'Oats Final');
  assert.equal(finalOats.quantity, 2);
  assert.equal(finalView.data.movements.filter((movement) => movement.batchId === batchId).length, 1);
});

test('next load clears a stale local scan queue when the shared batch is committed', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 110_000;
  const repo = makeRepo(store, { now: () => now });
  const batchId = 'batch-next-load';
  const queueItems = [
    queued({ key: OATS_BARCODE, barcode: OATS_BARCODE, name: 'Oats', count: 2 }),
    queued({ key: 'manual-local-paper', name: 'Paper towels', count: 3, nameEdited: true })
  ];
  assert.equal(unwrap(await repo.applyScanQueue(queueItems, batchId)).applied, true);
  const entriesBefore = putEntries(await outboxEntries(store, prodAlice, () => now));
  const viewBefore = await repo.loadView();

  const storage = memoryStorage({
    [STORAGE_KEYS.scanQueue]: JSON.stringify({
      version: 1,
      reviewIndex: 0,
      batchId,
      updatedAt: 123,
      items: queueItems
    }),
    [STORAGE_KEYS.data]: JSON.stringify({ version: 1, items: [], movements: [] })
  });
  const loaded = createScanQueueStore({ storage });
  assert.equal(get(loaded).items.length, 2, 'local-only load alone cannot see shared commits');

  const cleared = await loaded.setSharedBatchDetector((id) => repo.isBatchCommitted(id));
  assert.equal(cleared, true);
  assert.equal(get(loaded).items.length, 0);
  assert.notEqual(get(loaded).batchId, batchId);
  const persisted = JSON.parse(storage.getItem(STORAGE_KEYS.scanQueue) ?? '{}') as {
    items?: unknown[];
  };
  assert.equal(persisted.items?.length, 0, 'cleared stale queue is persisted');
  assert.equal(
    (await outboxEntries(store, prodAlice, () => now)).length,
    entriesBefore.length,
    'recovery check never enqueues or duplicates'
  );
  const viewAfter = await repo.loadView();
  assert.deepEqual(
    viewAfter.data.items.map((item) => [item.id, item.quantity]).sort(),
    viewBefore.data.items.map((item) => [item.id, item.quantity]).sort()
  );
  assert.equal(viewAfter.data.movements.filter((movement) => movement.batchId === batchId).length, 2);
});

test('shared batch storage read failure reports storage and writes nothing', async () => {
  const store = new InMemoryKeyValueStore();
  await store.put(
    `unrelated`,
    'kept'
  );
  let failReads = false;
  const failing = new (class implements KeyValueStore {
    get(key: string) {
      if (failReads && key.startsWith(cachePrefix(prodAlice))) {
        return Promise.reject(new Error('read failed'));
      }
      return store.get(key);
    }
    put(key: string, value: string) {
      return store.put(key, value);
    }
    delete(key: string) {
      return store.delete(key);
    }
    listKeys(prefix: string) {
      if (failReads && prefix === cachePrefix(prodAlice)) {
        return Promise.reject(new Error('list failed'));
      }
      return store.listKeys(prefix);
    }
    clearPrefix(prefix: string) {
      return store.clearPrefix(prefix);
    }
  })();
  const repo = makeRepo(failing, { now: () => 80_000 });
  failReads = true;
  const result = await repo.applyScanQueue(
    [queued({ key: CORN_BARCODE, barcode: CORN_BARCODE, name: 'Corn', count: 1 })],
    'batch-read-fail'
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'storage');
  assert.equal((await outboxEntries(store, prodAlice, () => 80_000)).length, 0);
  assert.equal((await store.listKeys(cachePrefix(prodAlice))).length, 0);
});
