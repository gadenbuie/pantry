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
import { nextTid } from '../src/lib/shared/tid.ts';
import { barcodeItemKey, isManualItemKey } from '../src/lib/shared/keys.ts';
import { InMemoryKeyValueStore, type KeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import { cachePrefix, type SyncScope } from '../src/lib/sync/namespaces.ts';
import {
  CACHED_SPACE_RECORD_VERSION,
  cachedRecordKey,
  createSharedPantryRepository,
  parseCachedSpaceRecord,
  type CachedSpaceRecord,
  type SharedPantryRepository
} from '../src/lib/repository/sharedPantryRepository.ts';
import type { RepositoryResult } from '../src/lib/repository/pantryRepository.ts';
import { sanitizeData } from '../src/lib/store.ts';
import {
  SHARED_BACKUP_GUIDANCE,
  createSharedBackup,
  exportSharedPantryBackup,
  parseSharedBackup,
  restoreSharedBackup,
  serializeSharedBackup,
  sharedBackupFilename
} from '../src/lib/sync/backup.ts';

const OATS_BARCODE = '4006381333931';
const CORN_BARCODE = '96385074';
const RICE_BARCODE = '036000291452';
const OATS_KEY = barcodeItemKey(OATS_BARCODE)!;
const CORN_KEY = barcodeItemKey(CORN_BARCODE)!;
const RICE_KEY = barcodeItemKey(RICE_BARCODE)!;

const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
const SPACE_B = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/other';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const prodAlice: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_A };
const prodAliceOtherSpace: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_B };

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

test('export reads the cached folded shared view offline and matches the backup shape', async () => {
  const store = new InMemoryKeyValueStore();
  const repo = makeRepo(store);

  await putCached(
    store,
    prodAlice,
    BOB,
    OATS_KEY,
    itemWire({ updatedAt: 1_000, name: "Bob's Oats", brand: 'BobCo' })
  );
  await putCached(
    store,
    prodAlice,
    BOB,
    tid(2_000),
    movementWire({ itemKey: OATS_KEY, itemName: "Bob's Oats", delta: 2, timestamp: 2_000 })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    CORN_KEY,
    itemWire({
      itemKey: CORN_KEY,
      barcode: CORN_BARCODE,
      name: 'Alice Corn',
      brand: 'AliceCo',
      updatedAt: 1_500
    })
  );
  await putCached(
    store,
    prodAlice,
    ALICE,
    tid(2_500),
    movementWire({
      itemKey: CORN_KEY,
      itemName: 'Alice Corn',
      delta: 4,
      timestamp: 2_500,
      source: 'scan'
    })
  );
  // A tombstoned item is hidden from the folded view and must not be exported.
  await putCached(
    store,
    prodAlice,
    BOB,
    RICE_KEY,
    itemWire({
      itemKey: RICE_KEY,
      barcode: RICE_BARCODE,
      name: 'Deleted rice',
      updatedAt: 1_800,
      deleted: true
    })
  );

  const view = await repo.loadView();
  assert.equal(view.data.items.length, 2);
  const exportedAt = 1_700_000_000_000;
  const backup = await exportSharedPantryBackup(repo, { profile: 'prod', now: exportedAt });

  assert.equal(backup.version, 1);
  assert.equal(backup.exportedAt, new Date(exportedAt).toISOString());
  assert.equal(backup.profile, 'prod');
  assert.deepEqual(backup.items, view.data.items);
  assert.deepEqual(backup.movements, view.data.movements);
  assert.equal(backup.items.some((item) => item.id === RICE_KEY), false);

  assert.equal(
    sharedBackupFilename('prod', exportedAt),
    'pantry-prod-backup-2023-11-14.json'
  );
  assert.equal(
    sharedBackupFilename('dev', new Date('2026-12-30T23:00:00Z')),
    'pantry-dev-backup-2026-12-30.json'
  );

  const json = serializeSharedBackup(backup);
  assert.deepEqual(JSON.parse(json), backup);
  const sanitized = sanitizeData(JSON.parse(json));
  assert.ok(sanitized);
  assert.deepEqual(sanitized, view.data, 'existing local backup sanitizer accepts the shared export');
  assert.deepEqual(parseSharedBackup(json), view.data);

  // Export helpers copy their input rather than mutating the live view.
  const source = { ...view.data, items: view.data.items.map((item) => ({ ...item })) };
  const copied = createSharedBackup(source, { profile: 'dev', now: '2026-12-30T10:00:00Z' });
  copied.items[0].name = 'Changed locally';
  assert.notEqual(source.items[0].name, 'Changed locally');

  assert.equal(typeof SHARED_BACKUP_GUIDANCE, 'string');
  assert.match(SHARED_BACKUP_GUIDANCE, /folded household pantry/);
  assert.match(SHARED_BACKUP_GUIDANCE, /never deletes or rewrites another member/);
});

test('export fails on storage list/get errors instead of returning an empty or partial backup', async () => {
  for (const mode of ['listKeys', 'get'] as const) {
    const store: KeyValueStore = {
      async listKeys() {
        if (mode === 'listKeys') throw new Error('storage down');
        return ['pantry-prod-sync-v1/cache/seed'];
      },
      async get() {
        if (mode === 'get') throw new Error('storage down');
        return undefined;
      },
      async put() {},
      async delete() {},
      async clearPrefix() {}
    };
    const repo = makeRepo(store);
    await assert.rejects(
      () => exportSharedPantryBackup(repo, { profile: 'prod', now: 1_700_000_000_000 }),
      /storage down/,
      `export must reject when ${mode} fails`
    );
  }
});

test('restore merges backup items and quantities without touching other members records', async () => {
  const targetStore = new InMemoryKeyValueStore();
  const targetRepo = makeRepo(targetStore, prodAlice, { now: () => 20_000 });

  await putCached(
    targetStore,
    prodAlice,
    BOB,
    OATS_KEY,
    itemWire({
      updatedAt: 1_000,
      name: "Bob's Oats",
      brand: 'BobCo',
      size: '1kg',
      lowThreshold: 2
    })
  );
  await putCached(
    targetStore,
    prodAlice,
    BOB,
    tid(2_000),
    movementWire({
      itemKey: OATS_KEY,
      itemName: "Bob's Oats",
      delta: 2,
      timestamp: 2_000,
      source: 'scan'
    })
  );
  await putCached(
    targetStore,
    prodAlice,
    BOB,
    CORN_KEY,
    itemWire({
      itemKey: CORN_KEY,
      barcode: CORN_BARCODE,
      name: "Bob's Corn",
      brand: 'CornCo',
      updatedAt: 1_100
    })
  );
  await putCached(
    targetStore,
    prodAlice,
    BOB,
    tid(2_100),
    movementWire({
      itemKey: CORN_KEY,
      itemName: "Bob's Corn",
      delta: 1,
      timestamp: 2_100,
      source: 'scan'
    })
  );
  await putCached(targetStore, prodAlice, BOB, OATS_KEY, pickWire({ timestamp: 1_200 }));

  const bobBefore = (await cachedRecords(targetStore, prodAlice)).filter(
    (record) => record.authorDid === BOB
  );
  assert.equal(bobBefore.length, 5);
  const bobKeyValues = new Map<string, string | undefined>();
  for (const record of bobBefore) {
    const key = cachedRecordKey(prodAlice, BOB, record.collection, record.recordKey);
    bobKeyValues.set(key, await targetStore.get(key));
  }
  assert.equal(bobKeyValues.size, 5);

  // Build an exported backup from a different Space/device.
  const sourceStore = new InMemoryKeyValueStore();
  const sourceRepo = makeRepo(sourceStore, prodAliceOtherSpace, {
    now: () => 9_000,
    random: fixedRandom(5)
  });
  unwrap(
    await sourceRepo.createItem(
      {
        name: 'Exported Oats',
        brand: 'OtherCo',
        size: '500g',
        barcode: OATS_BARCODE,
        lowThreshold: 9
      },
      3,
      'scan'
    )
  );
  unwrap(
    await sourceRepo.createItem(
      { name: 'Rice', brand: 'RiceCo', barcode: RICE_BARCODE },
      2,
      'scan'
    )
  );
  unwrap(await sourceRepo.createItem({ name: 'Granola' }, 1, 'manual'));
  const backup = await exportSharedPantryBackup(sourceRepo, {
    profile: 'prod',
    now: '2026-12-30T12:00:00Z'
  });
  const json = serializeSharedBackup(backup);
  const beforeView = await targetRepo.loadView();

  const restored = unwrap(
    await restoreSharedBackup(targetRepo, json, {
      operationId: 'restore-backup-1',
      now: 50_000,
      random: fixedRandom(6)
    })
  );
  assert.equal(restored.seed.applied, true);
  assert.equal(restored.seed.alreadyApplied, false);
  assert.equal(restored.seed.items, 3);
  assert.equal(restored.seed.createdItems, 2, 'only rice and the manual item are new keys');
  assert.equal(restored.seed.mergedItems, 1, 'existing oats receives a quantity movement');
  assert.equal(restored.seed.movements, 3);
  assert.equal(restored.seed.unitsAdded, 6);
  assert.deepEqual(restored.data, parseSharedBackup(json));

  const view = await targetRepo.loadView();
  const oats = view.data.items.find((item) => item.id === OATS_KEY)!;
  assert.equal(oats.quantity, 5, 'Bob had 2 and the backup adds 3');
  assert.equal(oats.name, "Bob's Oats", 'existing shared metadata is preserved');
  assert.equal(oats.brand, 'BobCo');
  assert.equal(oats.size, '1kg');
  assert.equal(oats.lowThreshold, 2);

  const corn = view.data.items.find((item) => item.id === CORN_KEY)!;
  assert.equal(corn.quantity, 1, 'unrelated shared items are untouched');
  assert.equal(corn.name, "Bob's Corn");

  const rice = view.data.items.find((item) => item.id === RICE_KEY)!;
  assert.equal(rice.quantity, 2);
  assert.equal(rice.name, 'Rice');
  assert.equal(rice.barcode, RICE_BARCODE);

  const granola = view.data.items.find((item) => item.name === 'Granola')!;
  assert.equal(isManualItemKey(granola.id), true);
  assert.equal(granola.quantity, 1);

  // Restore only appended records authored by Alice; Bob's cached records are byte-identical.
  for (const [key, value] of bobKeyValues) {
    assert.equal(await targetStore.get(key), value, `Bob record changed at ${key}`);
  }
  const recordsAfter = await cachedRecords(targetStore, prodAlice);
  const bobAfter = recordsAfter.filter((record) => record.authorDid === BOB);
  assert.deepEqual(bobAfter, bobBefore);
  assert.equal(
    recordsAfter.some(
      (record) => record.authorDid === ALICE && record.collection === PANTRY_ITEM_NSID && record.recordKey === OATS_KEY
    ),
    false,
    'merge never writes metadata over an existing shared item'
  );
  assert.equal(
    recordsAfter.some(
      (record) => (record.record as { deleted?: boolean }).deleted === true
    ),
    false,
    'restore never writes tombstones or deletes shared items'
  );
  const restoreMovements = recordsAfter.filter(
    (record) =>
      record.collection === PANTRY_MOVEMENT_NSID &&
      (record.record as WireMovementRecord).batchId === 'restore-backup-1'
  );
  assert.equal(restoreMovements.length, 3);
  for (const record of restoreMovements) assert.equal(record.authorDid, ALICE);
  const oatsMovement = restoreMovements.find(
    (record) => (record.record as WireMovementRecord).itemKey === OATS_KEY
  )!;
  assert.equal((oatsMovement.record as WireMovementRecord).delta, 3);
  assert.equal((oatsMovement.record as WireMovementRecord).source, 'manual');

  // Existing movement history and explicit shopping picks remain visible.
  for (const old of beforeView.data.movements) {
    assert.ok(
      view.data.movements.some((movement) => movement.id === old.id && movement.delta === old.delta),
      `existing movement ${old.id} remains`
    );
  }
  assert.deepEqual(view.selectedShoppingIds, [OATS_KEY]);

  // Repeating the same restore operation is a no-op.
  const outboxKeyCount = (await targetStore.listKeys('pantry-prod-sync-v1/')).length;
  const repeated = unwrap(
    await restoreSharedBackup(targetRepo, json, {
      operationId: 'restore-backup-1',
      now: 60_000,
      random: fixedRandom(6)
    })
  );
  assert.equal(repeated.seed.applied, false);
  assert.equal(repeated.seed.alreadyApplied, true);
  assert.equal((await targetRepo.loadView()).data.items.find((item) => item.id === OATS_KEY)?.quantity, 5);
  assert.equal((await targetStore.listKeys('pantry-prod-sync-v1/')).length, outboxKeyCount);
});

test('restore merges a barcode-free manual item by its shared folded key without duplicating', async () => {
  const manualKey = 'manual-01ARZ3NDEKTSV4RRFFQ69G5FAV';
  assert.equal(isManualItemKey(manualKey), true);
  const store = new InMemoryKeyValueStore();
  const repo = makeRepo(store, prodAlice, { now: () => 20_000 });
  await putCached(
    store,
    prodAlice,
    BOB,
    manualKey,
    itemWire({
      itemKey: manualKey,
      barcode: undefined,
      name: 'Berries',
      brand: 'Market',
      updatedAt: 1_000
    })
  );
  await putCached(
    store,
    prodAlice,
    BOB,
    tid(2_000),
    movementWire({
      itemKey: manualKey,
      itemName: 'Berries',
      delta: 2,
      timestamp: 2_000,
      source: 'scan'
    })
  );

  const backup = {
    version: 1,
    items: [
      {
        id: manualKey,
        name: 'Berries',
        brand: 'Market',
        size: '',
        image: '',
        quantity: 3,
        lowThreshold: 0,
        createdAt: 1_000,
        updatedAt: 2_000
      }
    ],
    movements: []
  };
  const restored = unwrap(
    await restoreSharedBackup(repo, backup, {
      operationId: 'restore-manual-key',
      now: 50_000,
      random: fixedRandom(6)
    })
  );
  assert.equal(restored.seed.items, 1);
  assert.equal(restored.seed.mergedItems, 1, 'existing shared manual key is merged, not duplicated');
  assert.equal(restored.seed.createdItems, 0);
  assert.equal(restored.seed.movements, 1);
  assert.equal(restored.seed.unitsAdded, 3);

  const view = await repo.loadView();
  const berries = view.data.items.filter((item) => item.name === 'Berries');
  assert.equal(berries.length, 1, 'no duplicate manual item is created');
  assert.equal(berries[0]!.id, manualKey);
  assert.equal(berries[0]!.quantity, 5, 'existing 2 plus restored 3');
  assert.equal(berries[0]!.brand, 'Market');

  const aliceMetadata = (await cachedRecords(store, prodAlice)).filter(
    (record) =>
      record.authorDid === ALICE &&
      record.collection === PANTRY_ITEM_NSID &&
      record.recordKey === manualKey
  );
  assert.equal(
    aliceMetadata.length,
    0,
    'merge keeps the existing shared metadata instead of writing new metadata'
  );
});

test('malformed backups and parse failures reject safely without changing shared data', async () => {
  assert.equal(parseSharedBackup('not json'), null);
  assert.equal(parseSharedBackup('{}'), null);
  assert.equal(parseSharedBackup('[]'), null);
  assert.equal(parseSharedBackup(null), null);
  assert.equal(parseSharedBackup('{"items":"nope"}'), null);
  assert.equal(parseSharedBackup({ items: {} }), null);

  const store = new InMemoryKeyValueStore();
  const repo = makeRepo(store);
  await putCached(store, prodAlice, BOB, OATS_KEY, itemWire({ updatedAt: 1_000 }));
  await putCached(
    store,
    prodAlice,
    BOB,
    tid(2_000),
    movementWire({ delta: 2, timestamp: 2_000 })
  );
  const before = await snapshotStore(store);
  const beforeView = await repo.loadView();

  for (const malformed of ['not json', '{}', '[]', '{"items":"nope"}']) {
    const result = await restoreSharedBackup(repo, malformed, {
      operationId: 'bad-backup',
      now: 50_000,
      random: fixedRandom(9)
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'invalid-input');
  }
  const missingOperation = await restoreSharedBackup(repo, JSON.stringify(beforeView.data), {
    operationId: '   ',
    now: 50_000
  });
  assert.equal(missingOperation.ok, false);
  if (!missingOperation.ok) assert.equal(missingOperation.error.code, 'invalid-input');

  assert.deepEqual(await snapshotStore(store), before);
  assert.deepEqual((await repo.loadView()).data, beforeView.data);
});
