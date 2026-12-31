import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { get } from 'svelte/store';
import {
  activeRepository,
  clearSavedHouseholdSpace,
  createActiveRepository,
  readSavedHouseholdSpace,
  saveHouseholdSpaceUri,
  type ActivePantryRepository
} from '../src/lib/repository/activeRepository.ts';
import { createLocalPantryRepository } from '../src/lib/repository/localPantryRepository.ts';
import { createLocalShoppingRepository } from '../src/lib/repository/localShoppingRepository.ts';
import {
  createSharedPantryRepository,
  type SharedPantryRepository
} from '../src/lib/repository/sharedPantryRepository.ts';
import {
  InMemoryKeyValueStore,
  type KeyValueStore
} from '../src/lib/sync/keyValueStore.ts';
import {
  cachePrefix,
  outboxPrefix,
  scopePrefix,
  type SyncScope
} from '../src/lib/sync/namespaces.ts';
import { Outbox } from '../src/lib/sync/outbox.ts';
import { storageKeysForProfile } from '../src/lib/profile.ts';
import { PANTRY_ITEM_NSID } from '../src/lib/shared/records.ts';
import type { WireItemRecord } from '../src/lib/atproto/records.ts';
import { createActivePantryFacade } from '../src/lib/store.ts';
import { createActiveShoppingFacade } from '../src/lib/shoppingList.ts';
import type { PantryData, QueuedScan } from '../src/lib/types.ts';

const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/3jzfcijpj2z2a';
const SPACE_B = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/3jzfcijpj2z2b';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';

const OATS_BARCODE = '4006381333931';
const CORN_BARCODE = '96385074';
const COFFEE_BARCODE = '036000291452';

const scopeAliceA: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_A };
const scopeBobB: SyncScope = { profile: 'prod', accountDid: BOB, spaceUri: SPACE_B };
const scopeAliceB: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_B };

const originalWindow = (globalThis as { window?: unknown }).window;
const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
const originalLocation = (globalThis as { location?: unknown }).location;

function installFakeStorage(initial: Record<string, string> = {}) {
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
  return { map, localStorage };
}

function restoreGlobals() {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = originalWindow;
  if (originalLocalStorage === undefined)
    delete (globalThis as { localStorage?: unknown }).localStorage;
  else (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
  if (originalLocation === undefined) delete (globalThis as { location?: unknown }).location;
  else (globalThis as { location?: unknown }).location = originalLocation;
}

function emptyData(): PantryData {
  return { version: 1, items: [], movements: [] };
}

function fixedRandom(byte = 3) {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

function queued(entry: {
  barcode: string;
  name: string;
  count: number;
}): QueuedScan {
  return {
    key: entry.barcode,
    barcode: entry.barcode,
    name: entry.name,
    brand: '',
    size: '',
    image: '',
    lowThreshold: 0,
    count: entry.count,
    nameEdited: false,
    lookupState: 'done',
    createdAt: 1,
    updatedAt: 1
  };
}

type Harness = {
  active: ActivePantryRepository;
  store: KeyValueStore;
  localPantry: ReturnType<typeof createLocalPantryRepository>;
  localShopping: ReturnType<typeof createLocalShoppingRepository>;
  storage: ReturnType<typeof installFakeStorage>;
  detectors: Array<(batchId: string) => Promise<boolean>>;
  sharedCreations: { count: number };
};

let disposers: Array<() => void> = [];
let now = 10_000;

function makeHarness(
  overrides: {
    store?: KeyValueStore;
    storage?: ReturnType<typeof installFakeStorage>;
    sharedFactory?: (options: {
      store: KeyValueStore;
      scope: SyncScope;
    }) => SharedPantryRepository;
  } = {}
): Harness {
  const storage = overrides.storage ?? installFakeStorage();
  const localPantry = createLocalPantryRepository();
  const localShopping = createLocalShoppingRepository();
  const store = overrides.store ?? new InMemoryKeyValueStore();
  const detectors: Array<(batchId: string) => Promise<boolean>> = [];
  const sharedCreations = { count: 0 };
  const active = createActiveRepository({
    profile: 'prod',
    localPantry,
    localShopping,
    store,
    storage: storage.localStorage,
    now: () => now,
    random: fixedRandom(3),
    setSharedBatchDetector: (detector) => {
      if (detector) detectors.push(detector);
    },
    createShared: (options) => {
      sharedCreations.count += 1;
      if (overrides.sharedFactory) return overrides.sharedFactory(options);
      return createSharedPantryRepository(options);
    }
  });
  disposers.push(() => active.dispose());
  return {
    active,
    store,
    localPantry,
    localShopping,
    storage,
    detectors,
    sharedCreations
  };
}

async function dumpPrefix(store: KeyValueStore, prefix: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  for (const key of await store.listKeys(prefix)) {
    const value = await store.get(key);
    if (value !== undefined) entries[key] = value;
  }
  return entries;
}

beforeEach(() => {
  now = 10_000;
  disposers = [];
  installFakeStorage();
});

afterEach(() => {
  for (const dispose of disposers) dispose();
  disposers = [];
  restoreGlobals();
});

test('starts local-only; switching modes updates the view and preserves local data', async () => {
  const harness = makeHarness();
  const { active, store, localPantry } = harness;

  assert.equal(active.getStatus().mode, 'local-only');
  assert.equal(active.getStatus().hydrating, false, 'local-only never enters a shared loading state');
  assert.deepEqual(await store.listKeys(''), []);
  assert.equal(harness.sharedCreations.count, 0);

  const local = await active.createItem({ name: 'Coffee', barcode: COFFEE_BARCODE }, 2, 'manual');
  assert.equal(local.ok, true);
  assert.equal(active.getData().items[0].name, 'Coffee');
  assert.equal(active.findByBarcode('00 36000 29145 2')?.name, 'Coffee');
  assert.equal(localPantry.load().items[0].name, 'Coffee');
  assert.deepEqual(await store.listKeys(''), [], 'local-only writes never touch shared storage');
  assert.equal(harness.sharedCreations.count, 0);

  const connected = await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A });
  assert.equal(connected, true);
  assert.equal(active.getStatus().mode, 'shared');
  assert.equal(active.getStatus().accountDid, ALICE);
  assert.equal(active.getStatus().spaceUri, SPACE_A);
  assert.equal(active.getData().items.length, 0, 'shared view does not show local-only items');
  assert.equal(harness.detectors.length, 1, 'shared activation registers the batch detector');

  const shared = await active.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 3, 'scan');
  assert.equal(shared.ok, true);
  assert.equal(active.getData().items.length, 1);
  assert.equal(active.getData().items[0].name, 'Oats');
  assert.equal(active.findByBarcode(OATS_BARCODE)?.name, 'Oats');
  assert.equal(
    localPantry.load().items.some((item) => item.name === 'Oats'),
    false,
    'shared writes never touch local data'
  );
  assert.equal(localPantry.load().items.length, 1);
  assert.equal(localPantry.load().items[0].name, 'Coffee');

  const scopedKeys = await store.listKeys(scopePrefix(scopeAliceA));
  assert.ok(scopedKeys.length > 0, 'shared writes populate the scoped outbox/cache');
  assert.ok(scopedKeys.some((key) => key.startsWith(cachePrefix(scopeAliceA))));
  assert.ok(scopedKeys.some((key) => key.startsWith(outboxPrefix(scopeAliceA))));

  await active.disconnect();
  assert.equal(active.getStatus().mode, 'local-only');
  assert.equal(active.getStatus().spaceUri, null);
  assert.deepEqual(
    active.getData().items.map((item) => item.name),
    ['Coffee'],
    'local pantry is intact after leaving shared mode'
  );
  assert.equal(localPantry.load().items[0].name, 'Coffee');
  const sharedKeysAfterLeave = await dumpPrefix(store, scopePrefix(scopeAliceA));
  assert.ok(Object.keys(sharedKeysAfterLeave).length > 0, 'leaving keeps scoped shared data');

  const localAgain = await active.createItem({ name: 'Tea' }, 1, 'manual');
  assert.equal(localAgain.ok, true);
  assert.equal(active.getData().items.length, 2);
  assert.deepEqual(
    await dumpPrefix(store, scopePrefix(scopeAliceA)),
    sharedKeysAfterLeave,
    'local writes after sign-out never write shared storage'
  );

  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  assert.deepEqual(
    active.getData().items.map((item) => item.name),
    ['Oats'],
    'reconnecting reads the scoped shared cache again'
  );
  assert.ok(
    active.getStatus().pendingOutboxCount >= 2,
    'status reports unflushed shared outbox operations'
  );
  await active.disconnect();
  assert.deepEqual(
    active.getData().items.map((item) => item.name).sort(),
    ['Coffee', 'Tea']
  );
});

test('account and Space switches isolate cache/outbox data and reset the view', async () => {
  const harness = makeHarness();
  const { active, store } = harness;

  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  const shared = await active.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'scan');
  assert.equal(shared.ok, true);
  assert.equal(shared.ok && shared.value.item.id, 'bc-4006381333931');
  await active.toggleShopping('bc-4006381333931');
  assert.deepEqual(active.getShoppingIds(), ['bc-4006381333931']);
  const aliceABefore = await dumpPrefix(store, scopePrefix(scopeAliceA));
  assert.ok(Object.keys(aliceABefore).length > 0);

  // Different account + Space: view resets empty and writes stay in its scope.
  assert.equal(await active.connectHousehold({ accountDid: BOB, spaceUri: SPACE_B }), true);
  assert.equal(active.getStatus().accountDid, BOB);
  assert.equal(active.getStatus().spaceUri, SPACE_B);
  assert.equal(active.getData().items.length, 0);
  assert.deepEqual(active.getShoppingIds(), []);
  assert.deepEqual(await store.listKeys(scopePrefix(scopeBobB)), []);

  const bobItem = await active.createItem({ name: 'Corn', barcode: CORN_BARCODE }, 4, 'manual');
  assert.equal(bobItem.ok, true);
  assert.deepEqual(
    await dumpPrefix(store, scopePrefix(scopeAliceA)),
    aliceABefore,
    'writes in Bob/Space B never touch Alice/Space A cache or outbox'
  );
  const bobKeys = await store.listKeys(scopePrefix(scopeBobB));
  assert.ok(bobKeys.length > 0);
  const bobB = await dumpPrefix(store, scopePrefix(scopeBobB));
  assert.ok(
    Object.values(bobB).some((value) => {
      try {
        const parsed = JSON.parse(value) as { record?: WireItemRecord };
        return parsed.record?.$type === PANTRY_ITEM_NSID && parsed.record.itemKey === 'bc-96385074';
      } catch {
        return false;
      }
    }),
    'Bob/Space B records are written under Bob/Space B scope'
  );

  // Same account, different Space: still isolated and empty.
  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_B }), true);
  assert.equal(active.getData().items.length, 0);
  assert.deepEqual(active.getShoppingIds(), []);
  assert.deepEqual(await store.listKeys(scopePrefix(scopeAliceB)), []);

  // Switching back restores only the original scope's view and picks.
  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  assert.deepEqual(
    active.getData().items.map((item) => item.name),
    ['Oats']
  );
  assert.deepEqual(active.getShoppingIds(), ['bc-4006381333931']);
  assert.equal(active.getSharedScope()?.accountDid, ALICE);
  assert.equal(active.getSharedScope()?.spaceUri, SPACE_A);
  assert.equal((await active.getSharedRepository()?.isBatchCommitted('missing')) ?? false, false);
});

test('sign-out and failed session/activation fall back to working local-only storage', async () => {
  const harness = makeHarness();
  const { active, store, localPantry } = harness;
  await active.createItem({ name: 'Coffee', barcode: COFFEE_BARCODE }, 2, 'manual');
  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  await active.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 1, 'scan');
  const sharedBefore = await dumpPrefix(store, scopePrefix(scopeAliceA));

  const signedOut = await active.setSignedOutFailure({ kind: 'auth', message: 'Session expired' });
  assert.equal(signedOut.mode, 'signed-out');
  assert.equal(active.getStatus().mode, 'signed-out');
  assert.equal(active.getStatus().errorKind, 'auth');
  assert.equal(active.getData().items[0].name, 'Coffee');
  assert.equal(localPantry.load().items[0].name, 'Coffee');

  // Writes after auth failure route to local-only and leave shared storage alone.
  await active.createItem({ name: 'Tea' }, 1, 'manual');
  assert.equal(active.getData().items.length, 2);
  assert.deepEqual(await dumpPrefix(store, scopePrefix(scopeAliceA)), sharedBefore);
  assert.equal(localPantry.load().items.length, 2);

  // Session failure keeps the saved Space config so a later sign-in can retry.
  assert.equal(readSavedHouseholdSpace('prod', harness.storage.localStorage), SPACE_A);
  const restored = await active.applyLaunchAuthState({
    phase: 'signed-in',
    session: { did: ALICE, hasPantryScope: true }
  });
  assert.equal(restored.mode, 'shared');
  assert.deepEqual(
    active.getData().items.map((item) => item.name),
    ['Oats']
  );

  // A failing sign-out revoke still returns to local-only and preserves data.
  await assert.rejects(
    () =>
      active.signOut(async () => {
        throw new Error('revoke unavailable');
      }),
    /revoke unavailable/
  );
  assert.equal(active.getStatus().mode, 'local-only');
  assert.deepEqual(
    active.getData().items.map((item) => item.name).sort(),
    ['Coffee', 'Tea']
  );
  assert.equal(localPantry.load().items.length, 2);

  // Invalid Space configuration falls back locally without creating shared data.
  await active.createItem({ name: 'Shared Oats' }, 1, 'manual');
  const beforeInvalid = await dumpPrefix(store, scopePrefix(scopeAliceA));
  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: 'not-a-space' }), false);
  assert.equal(active.getStatus().mode, 'local-only');
  assert.equal(active.getStatus().errorKind, 'config');
  assert.ok(active.getData().items.length >= 2);
  assert.deepEqual(await dumpPrefix(store, scopePrefix(scopeAliceA)), beforeInvalid);
});

test('shared activation failure returns local-only without disturbing local data', async () => {
  class FailingListStore extends InMemoryKeyValueStore {
    override async listKeys(): Promise<string[]> {
      throw new Error('IndexedDB unavailable');
    }
  }
  const harness = makeHarness({ store: new FailingListStore() });
  const { active, localPantry } = harness;
  await active.createItem({ name: 'Coffee' }, 2, 'manual');
  assert.equal(active.getData().items[0].name, 'Coffee');

  const connecting = active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A });
  assert.equal(active.getStatus().hydrating, true, 'shared activation starts in hydration');
  assert.equal(active.getData().items.length, 0, 'local items hide behind shared hydration');
  const connected = await connecting;
  assert.equal(connected, false);
  assert.equal(active.getStatus().mode, 'local-only');
  assert.equal(active.getStatus().hydrating, false);
  assert.equal(active.getStatus().errorKind, 'unknown');
  assert.ok(active.getStatus().error);
  assert.equal(active.getData().items[0].name, 'Coffee');
  assert.equal(localPantry.load().items[0].name, 'Coffee');
  assert.equal(harness.sharedCreations.count, 1);
  assert.equal(harness.detectors.length, 0, 'failed activation does not register a detector');

  // Still fully usable locally.
  const created = await active.createItem({ name: 'Tea' }, 1, 'manual');
  assert.equal(created.ok, true);
  assert.equal(active.getData().items.length, 2);
  assert.equal(localPantry.load().items.length, 2);
});

test('local-only mode performs no shared repository creation or shared writes', async () => {
  const harness = makeHarness();
  const { active, store, localPantry, localShopping } = harness;

  const created = await active.createItem({ name: 'Coffee', barcode: COFFEE_BARCODE }, 2, 'manual');
  assert.equal(created.ok, true);
  const itemId = created.ok ? created.value.item.id : 'missing';
  assert.equal((await active.adjustItem(itemId, -1, 'manual')).ok, true);
  assert.equal((await active.updateItem(itemId, { name: 'Coffee beans' })).ok, true);
  assert.equal((await active.undoMovement(get(active.data).movements.find((m) => m.delta < 0)!.id)).ok, true);
  assert.equal((await active.toggleShopping(itemId)).ok, true);
  assert.equal((await active.removeShopping(itemId)).ok, true);
  assert.equal((await active.toggleShopping(itemId)).ok, true);
  assert.equal((await active.clearShopping()).ok, true);
  assert.equal((await active.applyScanQueue([queued({ barcode: CORN_BARCODE, name: 'Corn', count: 2 })], 'local-batch')).ok, true);
  assert.equal((await active.replaceData(emptyData())).ok, true);
  const imported = await active.importData({
    version: 1,
    items: [{ name: 'Imported', quantity: 1 }],
    movements: []
  });
  assert.equal(imported.ok, true);
  assert.equal((await active.loadDemo()).ok, true);
  assert.equal((await active.deleteItem(itemId)).ok, true);

  assert.equal(harness.sharedCreations.count, 0);
  assert.equal(harness.detectors.length, 0);
  assert.deepEqual(await store.listKeys(''), [], 'no cache/outbox keys are ever created');
  assert.ok(localPantry.load().items.length > 0);
  assert.ok(localShopping.load().length >= 0);

  // Seed/leave adapters refuse to write or export anything in local-only mode.
  const seed = await active.seedService.apply({
    role: 'authority',
    choice: 'seed',
    mode: 'seed',
    source: active.getData(),
    operationId: 'local-seed'
  });
  assert.equal(seed.ok, false);
  if (!seed.ok) assert.equal(seed.error.code, 'unavailable');
  const leave = active.createLeaveService();
  await assert.rejects(() => leave.exportFoldedBackup(), /No household Space/);
  await assert.rejects(() => leave.exportOwnRecords(), /No household Space/);
  const reseed = await leave.reSeedNewSpace({ operationId: 'local-reseed' });
  assert.equal(reseed.ok, false);
  if (!reseed.ok) assert.equal(reseed.error.code, 'unavailable');
  assert.deepEqual(await store.listKeys(''), []);
});

test('seed and leave services operate on the active shared scope and keep local data intact', async () => {
  const harness = makeHarness();
  const { active, store, localPantry } = harness;
  await active.createItem({ name: 'Coffee', barcode: COFFEE_BARCODE }, 2, 'manual');
  const localBefore = JSON.parse(JSON.stringify(localPantry.load())) as PantryData;
  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);

  const seeded = await active.seedService.apply({
    role: 'authority',
    choice: 'seed',
    mode: 'seed',
    source: localBefore,
    operationId: 'seed-active-1'
  });
  assert.equal(seeded.ok, true);
  if (seeded.ok) {
    assert.equal(seeded.value.applied, true);
    assert.equal(seeded.value.createdItems, 1);
  }
  assert.equal(active.getData().items.length, 1);
  assert.equal(active.getData().items[0].name, 'Coffee');
  assert.equal(active.getData().items[0].quantity, 2);
  assert.deepEqual(localPantry.load(), localBefore, 'seeding never mutates the local pantry');
  const outboxEntries = await new Outbox({
    store,
    now: () => now,
    random: fixedRandom(2)
  }).list(scopeAliceA);
  assert.ok(outboxEntries.length >= 2, 'seed writes metadata and movement operations');
  const entryCount = outboxEntries.length;

  const repeat = await active.seedService.apply({
    role: 'authority',
    choice: 'seed',
    mode: 'seed',
    source: localBefore,
    operationId: 'seed-active-1'
  });
  assert.equal(repeat.ok, true);
  if (repeat.ok) {
    assert.equal(repeat.value.applied, false);
    assert.equal(repeat.value.alreadyApplied, true);
  }
  assert.equal(
    (await new Outbox({ store, now: () => now, random: fixedRandom(2) }).list(scopeAliceA)).length,
    entryCount,
    'idempotent seed retry adds no duplicate operations'
  );

  const leave = active.createLeaveService({ now: () => new Date('2026-12-30T12:00:00Z') });
  const backup = await leave.exportFoldedBackup();
  assert.equal(backup.profile, 'prod');
  assert.equal(backup.items.length, 1);
  assert.equal(backup.items[0].name, 'Coffee');
  assert.equal(backup.items[0].quantity, 2);
  assert.deepEqual(localPantry.load(), localBefore);

  const own = await leave.exportOwnRecords();
  assert.equal(own.accountDid, ALICE);
  assert.equal(own.spaceUri, SPACE_A);
  assert.equal(own.partial, false);
  assert.ok(own.records.length > 0);
  assert.ok(own.records.every((record) => record.authorDid === ALICE));

  // Re-seed targets an explicitly supplied new-Space repository only.
  const newSpaceStore = new InMemoryKeyValueStore();
  const newScope: SyncScope = {
    profile: 'prod',
    accountDid: ALICE,
    spaceUri: 'at:space/did:plc:authority/xyz.grrrck.pantry.space/3jzfcijpj2z2c'
  };
  const newSpace = createSharedPantryRepository({
    store: newSpaceStore,
    scope: newScope,
    now: () => now,
    random: fixedRandom(4)
  });
  const leaveWithNew = active.createLeaveService({
    now: () => new Date('2026-12-30T12:00:00Z'),
    newSpaceRepository: newSpace
  });
  const reseeded = await leaveWithNew.reSeedNewSpace({ operationId: 'reseed-1' });
  assert.equal(reseeded.ok, true);
  if (reseeded.ok) assert.equal(reseeded.value.createdItems, 1);
  const newView = await newSpace.loadView();
  assert.equal(newView.data.items[0].name, 'Coffee');
  assert.equal(active.getData().items[0].name, 'Coffee', 'old Space view is untouched');
  assert.deepEqual(localPantry.load(), localBefore, 're-seed never mutates local data');
});

test('shared-mode backup import merges through the active repository and keeps local data untouched', async () => {
  const harness = makeHarness();
  const { active, localPantry, store } = harness;
  await active.createItem({ name: 'Local Coffee' }, 2, 'manual');
  const localBefore = JSON.stringify(localPantry.load());
  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  await active.createItem({ name: 'Existing Oats', barcode: OATS_BARCODE }, 1, 'scan');

  const backup = {
    version: 1,
    exportedAt: '2026-12-30T12:00:00.000Z',
    profile: 'prod',
    items: [
      { id: 'bc-4006381333931', name: 'Backup Oats', barcode: OATS_BARCODE, quantity: 2 },
      { id: 'bc-96385074', name: 'Backup Corn', barcode: CORN_BARCODE, quantity: 3 }
    ],
    movements: []
  };
  const imported = await active.importData(backup, { operationId: 'shared-import-1' });
  assert.equal(imported.ok, true, imported.ok ? '' : imported.error.message);
  const oats = active.getData().items.find((item) => item.barcode === OATS_BARCODE)!;
  const corn = active.getData().items.find((item) => item.barcode === CORN_BARCODE)!;
  assert.equal(oats.name, 'Existing Oats', 'merge keeps existing shared metadata');
  assert.equal(oats.quantity, 3, 'existing quantity 1 plus imported quantity 2');
  assert.equal(corn.name, 'Backup Corn');
  assert.equal(corn.quantity, 3);
  assert.equal(JSON.stringify(localPantry.load()), localBefore, 'shared restore never mutates local data');

  const outboxKeys = await store.listKeys(scopePrefix(scopeAliceA));
  const cacheKeys = await store.listKeys(cachePrefix(scopeAliceA));
  assert.ok(outboxKeys.length > 0 && cacheKeys.length > 0);

  const repeated = await active.importData(backup, { operationId: 'shared-import-1' });
  assert.equal(repeated.ok, true);
  assert.equal(
    active.getData().items.find((item) => item.barcode === OATS_BARCODE)!.quantity,
    3,
    'retrying the same import operation is idempotent'
  );
  assert.equal(
    active.getData().items.find((item) => item.barcode === CORN_BARCODE)!.quantity,
    3
  );

  const invalid = await active.importData({ items: 'nope' });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, 'invalid-input');

  // Leaving shared mode returns to the untouched local pantry.
  await active.disconnect();
  assert.equal(active.getData().items[0].name, 'Local Coffee');
  assert.equal(active.getData().items[0].quantity, 2);
});

test('live re-seed creates and seeds a new Space, then activates it without touching old or local data', async () => {
  const harness = makeHarness();
  const { active, localPantry, store, storage } = harness;
  await active.createItem({ name: 'Local Coffee' }, 2, 'manual');
  const localBefore = JSON.stringify(localPantry.load());
  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  await active.createItem({ name: 'Shared Oats', barcode: OATS_BARCODE }, 3, 'scan');
  const oldScope = scopeAliceA;
  const oldBefore = await dumpPrefix(store, scopePrefix(oldScope));
  const newSpaceUri = 'at:space/did:plc:alice/xyz.grrrck.pantry.space/3jzfcijpj2z2c';
  const newScope: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: newSpaceUri };
  let createCalls = 0;

  const leave = active.createLeaveService({
    now: () => new Date('2026-12-30T12:00:00Z'),
    createNewSpace: async () => {
      createCalls += 1;
      return { uri: newSpaceUri };
    }
  });
  const reseeded = await leave.reSeedNewSpace({ operationId: 'live-reseed-1' });
  assert.equal(reseeded.ok, true, reseeded.ok ? '' : reseeded.error.message);
  if (reseeded.ok) {
    assert.equal(reseeded.value.applied, true);
    assert.equal(reseeded.value.createdItems, 1);
  }
  assert.equal(createCalls, 1);

  // The new Space is seeded in the same store/outbox and becomes the active scope.
  assert.equal(active.getStatus().mode, 'shared');
  assert.equal(active.getStatus().accountDid, ALICE);
  assert.equal(active.getStatus().spaceUri, newSpaceUri);
  assert.equal(active.getSharedScope()?.spaceUri, newSpaceUri);
  assert.equal(active.getData().items.length, 1);
  assert.equal(active.getData().items[0].name, 'Shared Oats');
  assert.equal(active.getData().items[0].quantity, 3);
  assert.equal(readSavedHouseholdSpace('prod', storage.localStorage), newSpaceUri);
  assert.ok((await store.listKeys(scopePrefix(newScope))).length > 0, 'new scope has seeded cache/outbox entries');

  // Old Space cache/outbox and local pantry stay untouched.
  assert.deepEqual(await dumpPrefix(store, scopePrefix(oldScope)), oldBefore);
  assert.equal(JSON.stringify(localPantry.load()), localBefore);

  // A fresh local service reports unavailable; auth failures from Space creation map safely.
  const localOnly = makeHarness();
  const noSpace = await localOnly.active
    .createLeaveService({ createNewSpace: async () => ({ uri: newSpaceUri }) })
    .reSeedNewSpace({ operationId: 'local-reseed-live' });
  assert.equal(noSpace.ok, false);
  if (!noSpace.ok) assert.equal(noSpace.error.code, 'unavailable');

  const authFailure = await active.createLeaveService({
    createNewSpace: async () => {
      throw Object.assign(new Error('Session expired'), { kind: 'auth' });
    }
  }).reSeedNewSpace({ operationId: 'live-reseed-auth-fail' });
  assert.equal(authFailure.ok, false);
  if (!authFailure.ok) {
    assert.equal(authFailure.error.code, 'auth');
    assert.match(authFailure.error.message, /Session expired/);
  }
  assert.equal(active.getStatus().spaceUri, newSpaceUri, 'failed re-seed keeps the active Space');
});

test('persists the active Space per profile and restores it through launch auth state', async () => {
  const storage = installFakeStorage();
  const initialStore = new InMemoryKeyValueStore();
  const first = makeHarness({ storage, store: initialStore });
  first.localPantry.replaceData(emptyData());
  assert.equal(await first.active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  await first.active.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 3, 'scan');
  assert.equal(
    first.storage.map.get(storageKeysForProfile('prod').householdSpace),
    SPACE_A
  );
  assert.equal(readSavedHouseholdSpace('prod', storage.localStorage), SPACE_A);

  // A fresh coordinator with the same persistent store/local data restores shared mode.
  second: {
    const secondActive = createActiveRepository({
      profile: 'prod',
      localPantry: createLocalPantryRepository(),
      localShopping: createLocalShoppingRepository(),
      store: initialStore,
      storage: storage.localStorage,
      now: () => now,
      random: fixedRandom(3),
      setSharedBatchDetector: null
    });
    disposers.push(() => secondActive.dispose());
    await secondActive.applyLaunchAuthState({
      phase: 'signed-in',
      session: { did: ALICE, hasPantryScope: true }
    });
    assert.equal(secondActive.getStatus().mode, 'shared');
    assert.equal(secondActive.getData().items[0].name, 'Oats');

    // Restore failure falls back to local-only/signed-out, keeps saved Space config.
    await secondActive.applyLaunchAuthState({
      phase: 'failed',
      error: { kind: 'session' }
    });
    assert.equal(secondActive.getStatus().mode, 'signed-out');
    assert.equal(secondActive.getData().items.length, 0, 'local pantry is used in fallback');
    assert.equal(readSavedHouseholdSpace('prod', storage.localStorage), SPACE_A);

    // A later sign-in restores the same shared scope from cache.
    await secondActive.setSession({ did: ALICE, hasPantryScope: true });
    assert.equal(secondActive.getStatus().mode, 'shared');
    assert.equal(secondActive.getData().items[0].name, 'Oats');

    // Explicit disconnect clears the persisted household Space config.
    await secondActive.disconnect();
    assert.equal(readSavedHouseholdSpace('prod', storage.localStorage), null);
    assert.equal(storage.map.has(storageKeysForProfile('prod').householdSpace), false);
  }

  // Persistence helpers validate Space URIs and never touch local pantry data.
  assert.equal(saveHouseholdSpaceUri('prod', 'not-a-space', storage.localStorage), false);
  assert.equal(get(activeRepository.status).mode, 'local-only');
  saveHouseholdSpaceUri('prod', SPACE_B, storage.localStorage);
  assert.equal(readSavedHouseholdSpace('prod', storage.localStorage), SPACE_B);
  clearSavedHouseholdSpace('prod', storage.localStorage);
  assert.equal(readSavedHouseholdSpace('prod', storage.localStorage), null);
});

test('shared cold start hydrates from saved markers and cache without exposing local or stale data', async () => {
  const keys = storageKeysForProfile('prod');
  const storage = installFakeStorage({
    [keys.authSession]: ALICE,
    [keys.householdSpace]: SPACE_A
  });
  const localPantry = createLocalPantryRepository();
  localPantry.createItem({ name: 'Local Coffee' }, 1, 'manual');
  const store = new InMemoryKeyValueStore();
  const seedRepo = createSharedPantryRepository({
    store,
    scope: scopeAliceA,
    now: () => now,
    random: fixedRandom(5)
  });
  const seeded = await seedRepo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'scan');
  assert.equal(seeded.ok, true);
  const harness = makeHarness({ storage, store });

  // The constructor already holds a loading state for a saved shared
  // household: local-only items are not published as an empty shared pantry.
  assert.equal(harness.active.getStatus().hydrating, true);
  assert.equal(harness.active.getStatus().mode, 'local-only');
  assert.equal(harness.active.getData().items.length, 0);
  assert.deepEqual(harness.active.getShoppingIds(), []);

  // Launch auth initializing keeps loading until shared activation begins.
  const initializing = await harness.active.applyLaunchAuthState({
    phase: 'initializing',
    source: 'restore',
    did: ALICE
  });
  assert.equal(initializing.hydrating, true);
  assert.equal(harness.active.getData().items.length, 0);

  // Activation clears the view and stays hydrating until the scoped cache is
  // folded; the shared items then replace the loading skeleton.
  const activation = harness.active.applyLaunchAuthState({
    phase: 'signed-in',
    source: 'restore',
    session: { did: ALICE, hasPantryScope: true }
  });
  assert.equal(harness.active.getStatus().mode, 'shared');
  assert.equal(harness.active.getStatus().hydrating, true);
  assert.equal(harness.active.getData().items.length, 0);
  const restored = await activation;
  assert.equal(restored.mode, 'shared');
  assert.equal(restored.hydrating, false);
  assert.deepEqual(harness.active.getData().items.map((item) => item.name), ['Oats']);
  assert.equal(harness.localPantry.load().items[0].name, 'Local Coffee');
});

test('pending shared cold start falls back to local data without loading state on failed restore', async () => {
  const keys = storageKeysForProfile('prod');
  const storage = installFakeStorage({
    [keys.authSession]: ALICE,
    [keys.householdSpace]: SPACE_A
  });
  const localPantry = createLocalPantryRepository();
  localPantry.createItem({ name: 'Local Coffee' }, 1, 'manual');
  const harness = makeHarness({ storage });
  assert.equal(harness.active.getStatus().hydrating, true);
  assert.equal(harness.active.getData().items.length, 0);

  const failed = await harness.active.applyLaunchAuthState({
    phase: 'failed',
    source: 'restore',
    did: ALICE,
    error: { kind: 'transient' }
  });
  assert.equal(failed.mode, 'local-only');
  assert.equal(failed.hydrating, false);
  assert.deepEqual(harness.active.getData().items.map((item) => item.name), ['Local Coffee']);
  assert.equal(readSavedHouseholdSpace('prod', storage.localStorage), SPACE_A);
});

test('saved markers on a non-public origin stay synchronous local-only with no hydration state', () => {
  const keys = storageKeysForProfile('prod');
  const storage = installFakeStorage({
    [keys.authSession]: ALICE,
    [keys.householdSpace]: SPACE_A
  });
  const localPantry = createLocalPantryRepository();
  localPantry.createItem({ name: 'Local Coffee' }, 1, 'manual');
  (globalThis as { location?: unknown }).location = { origin: 'http://localhost:5174' };
  const harness = makeHarness({ storage });
  assert.equal(harness.active.getStatus().hydrating, false);
  assert.deepEqual(harness.active.getData().items.map((item) => item.name), ['Local Coffee']);
});

test('launch auth failures keep source/kind, pause transient restores in local view, and only auth settles signed-out', async () => {
  const harness = makeHarness();
  const { active } = harness;
  await active.createItem({ name: 'Coffee' }, 1, 'manual');
  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  await active.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'scan');
  assert.equal(active.getStatus().mode, 'shared');

  const paused = await active.applyLaunchAuthState({
    phase: 'failed',
    source: 'restore',
    did: ALICE,
    error: { kind: 'transient' }
  });
  assert.equal(paused.mode, 'local-only');
  assert.equal(paused.errorKind, 'transient');
  assert.equal(paused.errorSource, 'restore');
  assert.equal(paused.accountDid, ALICE);
  assert.equal(active.getSharedStore(), null, 'transient restore pauses triggers/shared activation');
  assert.deepEqual(active.getData().items.map((item) => item.name), ['Coffee']);
  assert.equal(readSavedHouseholdSpace('prod', harness.storage.localStorage), SPACE_A);

  const restored = await active.applyLaunchAuthState({
    phase: 'signed-in',
    source: 'restore',
    session: { did: ALICE, hasPantryScope: true }
  });
  assert.equal(restored.mode, 'shared');
  assert.equal(restored.errorKind, null);
  assert.equal(restored.errorSource, null);
  assert.deepEqual(active.getData().items.map((item) => item.name), ['Oats']);

  const config = await active.applyLaunchAuthState({
    phase: 'failed',
    source: 'callback',
    error: { kind: 'config', code: 'invalid_scope' }
  });
  assert.equal(config.mode, 'local-only');
  assert.equal(config.errorKind, 'config');
  assert.equal(config.errorSource, 'callback');
  assert.match(config.error ?? '', /setup needs attention/i);
  assert.equal(active.getData().items[0].name, 'Coffee');

  const auth = await active.applyLaunchAuthState({
    phase: 'failed',
    source: 'restore',
    error: { kind: 'session' }
  });
  assert.equal(auth.mode, 'signed-out');
  assert.equal(auth.errorKind, 'auth');
  assert.equal(auth.errorSource, 'restore');
});

test('sessions without Pantry Space scope fail as config and clear stale DID markers', async () => {
  const harness = makeHarness();
  const { active } = harness;
  const authKey = storageKeysForProfile('prod').authSession;

  harness.storage.localStorage.setItem(authKey, ALICE);
  const viaLaunch = await active.applyLaunchAuthState({
    phase: 'signed-in',
    source: 'restore',
    session: { did: ALICE, hasPantryScope: false }
  });
  assert.equal(viaLaunch.mode, 'local-only');
  assert.equal(viaLaunch.errorKind, 'config');
  assert.equal(harness.storage.localStorage.getItem(authKey), null);
  assert.equal(harness.sharedCreations.count, 0);

  harness.storage.localStorage.setItem(authKey, ALICE);
  const connected = await active.connectHousehold({
    accountDid: ALICE,
    spaceUri: SPACE_A,
    hasPantryScope: false
  });
  assert.equal(connected, false);
  assert.equal(active.getStatus().mode, 'local-only');
  assert.equal(active.getStatus().errorKind, 'config');
  assert.equal(harness.storage.localStorage.getItem(authKey), null);

  harness.storage.localStorage.setItem(authKey, ALICE);
  const viaSession = await active.setSession({ did: ALICE, hasPantryScope: false });
  assert.equal(viaSession.mode, 'local-only');
  assert.equal(viaSession.errorKind, 'config');
  assert.equal(harness.storage.localStorage.getItem(authKey), null);
});

test('active store and shopping facades follow the current mode through one contract', async () => {
  const harness = makeHarness();
  const { active, localPantry } = harness;
  const pantryFacade = createActivePantryFacade(active);
  const shoppingFacade = createActiveShoppingFacade(active);
  const seen: string[] = [];
  const unsubscribe = pantryFacade.subscribe((data) => {
    seen.push(data.items.map((item) => item.name).join(','));
  });
  const shoppingSeen: string[][] = [];
  const unsubscribeShopping = shoppingFacade.subscribe((ids) => shoppingSeen.push([...ids]));

  const local = await pantryFacade.createItem({ name: 'Coffee', barcode: COFFEE_BARCODE }, 2);
  assert.equal(local.item.name, 'Coffee');
  assert.equal(pantryFacade.findByBarcode(COFFEE_BARCODE)?.name, 'Coffee');
  assert.equal(seen.at(-1), 'Coffee');
  await shoppingFacade.toggle(local.item.id);
  assert.equal(await shoppingFacade.has(local.item.id), true);
  assert.deepEqual(shoppingSeen.at(-1), [local.item.id]);

  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  assert.equal(seen.at(-1), '', 'switching to shared resets the view to shared scope');
  const shared = await pantryFacade.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 1);
  assert.equal(shared.item.id, 'bc-4006381333931');
  assert.equal(seen.at(-1), 'Oats');
  await shoppingFacade.toggle(shared.item.id);
  assert.deepEqual(shoppingSeen.at(-1), ['bc-4006381333931']);
  await assert.rejects(
    () => pantryFacade.replaceData(emptyData()),
    /local-only mode/
  );
  const sharedImport = await active.importData({ version: 1, items: [], movements: [] }, { operationId: 'facade-empty-import' });
  assert.equal(sharedImport.ok, true);
  assert.equal(localPantry.load().items[0].name, 'Coffee');

  await shoppingFacade.clear();
  assert.deepEqual(active.getShoppingIds(), []);
  await active.disconnect();
  assert.equal(seen.at(-1), 'Coffee');
  assert.deepEqual(shoppingSeen.at(-1), [local.item.id]);

  unsubscribe();
  unsubscribeShopping();
});

test('Space changes reset the active view and disconnect from the Space without touching local data', async () => {
  const harness = makeHarness();
  const { active, localPantry } = harness;
  await active.createItem({ name: 'Coffee' }, 2, 'manual');
  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  await active.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 1, 'scan');
  assert.equal(active.getStatus().mode, 'shared');
  assert.equal(active.getData().items[0].name, 'Oats');

  const switching = active.setHouseholdSpace(SPACE_B);
  assert.equal(active.getStatus().hydrating, true, 'Space switch shows loading while hydrating');
  assert.equal(active.getData().items.length, 0, 'previous Space items never show during switch');
  assert.deepEqual(active.getShoppingIds(), []);
  const switched = await switching;
  assert.equal(switched.mode, 'shared');
  assert.equal(switched.spaceUri, SPACE_B);
  assert.equal(switched.hydrating, false);
  assert.equal(active.getStatus().spaceUri, SPACE_B);
  assert.equal(active.getData().items.length, 0, 'new Space shows only its own cache');
  assert.equal(localPantry.load().items[0].name, 'Coffee');

  const cleared = await active.setHouseholdSpace(null);
  assert.equal(cleared.mode, 'local-only');
  assert.equal(cleared.spaceUri, null);
  assert.equal(active.getData().items[0].name, 'Coffee');
  assert.equal(localPantry.load().items[0].name, 'Coffee');
  assert.equal(readSavedHouseholdSpace('prod', harness.storage.localStorage), null);

  let revoked = false;
  await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A });
  await active.signOut(async () => {
    revoked = true;
  });
  assert.equal(revoked, true);
  assert.equal(active.getStatus().mode, 'local-only');
  assert.equal(active.getData().items[0].name, 'Coffee');
});

test('active repository notifies subscribeLocalWrites only for active shared writes', async () => {
  const harness = makeHarness();
  const { active } = harness;
  let writes = 0;
  const unsubscribe = active.subscribeLocalWrites(() => {
    writes += 1;
  });

  await active.createItem({ name: 'Coffee' }, 1, 'manual');
  assert.equal(writes, 0, 'local-only writes never notify shared write triggers');

  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  const created = await active.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'scan');
  assert.equal(created.ok, true);
  assert.equal(writes, 1, 'shared pantry write notifies');
  const itemId = created.ok ? created.value.item.id : '';
  assert.equal((await active.toggleShopping(itemId)).ok, true);
  assert.equal(writes, 2, 'shared shopping pick write notifies');
  const beforeNoopClear = writes;
  assert.equal((await active.clearShopping()).ok, true);
  assert.equal(writes, beforeNoopClear + 1, 'clearing selected picks is a shared write');
  assert.equal((await active.clearShopping()).ok, true);
  assert.equal(writes, beforeNoopClear + 1, 'clearing with no picks selected does not notify');

  const oldRepo = active.getSharedRepository();
  assert.ok(oldRepo);
  const switched = await active.setHouseholdSpace(SPACE_B);
  assert.equal(switched.mode, 'shared');
  assert.equal(switched.spaceUri, SPACE_B);
  const beforeOldWrite = writes;
  const oldWrite = await oldRepo.createItem({ name: 'Stale scope write' }, 1, 'manual');
  assert.equal(oldWrite.ok, true);
  assert.equal(writes, beforeOldWrite, 'writes to a detached scope repository do not notify');

  assert.equal((await active.createItem({ name: 'New scope item' }, 1, 'manual')).ok, true);
  assert.equal(writes, beforeOldWrite + 1);

  await active.disconnect();
  const beforeLocal = writes;
  await active.createItem({ name: 'Local again' }, 1, 'manual');
  assert.equal(writes, beforeLocal, 'writes after leaving shared mode do not notify');

  unsubscribe();
  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  const beforeUnsubscribed = writes;
  await active.createItem({ name: 'Unobserved shared' }, 1, 'manual');
  assert.equal(writes, beforeUnsubscribed, 'unsubscribed listeners stop receiving write notifications');
});

test('active pantry facade rejects adjust/undo failures while preserving no-op results', async () => {
  class FailableStore extends InMemoryKeyValueStore {
    failReads = false;
    override async listKeys(prefix: string): Promise<string[]> {
      if (this.failReads) throw new Error('IndexedDB unavailable');
      return super.listKeys(prefix);
    }
  }
  const store = new FailableStore();
  const harness = makeHarness({ store });
  const { active } = harness;
  const pantryFacade = createActivePantryFacade(active);

  // Local ok(null) / ok(false) stay no-op results; not-found failures reject.
  const local = await pantryFacade.createItem({ name: 'Coffee', barcode: COFFEE_BARCODE }, 0);
  assert.equal(await pantryFacade.adjustItem(local.item.id, -1), null);
  assert.equal(await pantryFacade.undoMovement('missing-movement'), false);
  await assert.rejects(
    () => pantryFacade.adjustItem('missing-item', 1),
    /Pantry item not found/
  );

  assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
  const shared = await pantryFacade.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'scan');
  const movement = await pantryFacade.adjustItem(shared.item.id, -1, 'scan');
  assert.ok(movement, 'shared adjustment succeeds before storage fails');
  assert.equal(pantryFacade.findByBarcode(OATS_BARCODE)?.quantity, 1);

  store.failReads = true;
  await assert.rejects(
    () => pantryFacade.adjustItem(shared.item.id, -1, 'scan'),
    /Could not adjust shared pantry item/
  );
  await assert.rejects(
    () => pantryFacade.undoMovement(movement.id),
    /Could not undo shared movement/
  );
  assert.equal(
    pantryFacade.findByBarcode(OATS_BARCODE)?.quantity,
    1,
    'failed shared adjustment does not report success or change the view'
  );
});

test('adjust and undo write failures surface visible UI error states', () => {
  const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
  const adjust = read('components/AdjustSheet.svelte');
  assert.match(adjust, /let saveError = ''/);
  assert.match(adjust, /catch \{\s*saveError = 'Could not save that change\. Please try again\.'/);
  assert.match(adjust, /catch \{\s*saveError = 'Could not save this item\. Please try again\.'/);
  assert.equal(
    (adjust.match(/\{#if saveError\}[\s\S]*?role="alert"/g) ?? []).length,
    2,
    'adjust error renders in both existing-item and unknown-item branches'
  );
  assert.match(
    adjust,
    /<div class="product-summary">[\s\S]*?\{#if saveError\}[\s\S]*?\{#if localMode !== 'check'\}/
  );
  assert.match(
    adjust,
    /<div class="unknown-banner">[\s\S]*?\{#if saveError\}[\s\S]*?\{#if !isManual\}/
  );
  assert.match(
    adjust,
    /const created = await activePantry\.createItem\([\s\S]*?if \(untrackedUse\) \{\s*const used = await activePantry\.adjustItem\(created\.item\.id, -1, 'scan'\);[\s\S]*?\} catch \{\s*saveError = 'Could not save this item/
  );

  const pantryView = read('views/PantryView.svelte');
  assert.match(
    pantryView,
    /async function quickAdjust[\s\S]*?await activePantry\.adjustItem\([\s\S]*?\} catch \{\s*toasts\.push\(\{ text: 'Could not update that item' \}, 2600\);/
  );

  const toastHost = read('components/ToastHost.svelte');
  assert.match(
    toastHost,
    /await activePantry\.undoMovement\(movementId\)[\s\S]*?\} catch \{\s*toasts\.push\(\{ text: 'Could not undo that change' \}, 2600\);/
  );

  const itemSheet = read('components/ItemSheet.svelte');
  assert.match(
    itemSheet,
    /async function undo\(movementId: string\)[\s\S]*?await activePantry\.undoMovement\(movementId\)[\s\S]*?\} catch \{\s*toasts\.push\(\{ text: 'Could not undo that change' \}, 2600\);/
  );
  assert.doesNotMatch(itemSheet, /void activePantry\.undoMovement/);

  const insights = read('views/InsightsView.svelte');
  assert.match(insights, /import \{ toasts \} from '\.\.\/lib\/toast'/);
  assert.match(
    insights,
    /async function undoMovement\(movementId: string\)[\s\S]*?await activePantry\.undoMovement\(movementId\)[\s\S]*?\} catch \{\s*toasts\.push\(\{ text: 'Could not undo that change' \}, 2600\);/
  );
  assert.doesNotMatch(insights, /void activePantry\.undoMovement/);
});
