import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import { createPantryFacade, pantry, sanitizeData } from '../src/lib/store.ts';
import { createLocalPantryRepository, localPantryRepository } from '../src/lib/repository/localPantryRepository.ts';
import { STORAGE_KEYS } from '../src/lib/profile.ts';
import type { PantryData } from '../src/lib/types.ts';

const originalWindow = (globalThis as { window?: unknown }).window;
const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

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
  if (originalLocalStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
  else (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
}

function empty(): PantryData {
  return { version: 1, items: [], movements: [] };
}

beforeEach(() => {
  pantry.replaceData(empty());
});

afterEach(() => {
  restoreGlobals();
});

test('local adapter persists the unchanged storage key and JSON shape', () => {
  const { map } = installFakeStorage();
  const repository = createLocalPantryRepository();

  repository.createItem({ name: 'Coffee', barcode: '012345678905' }, 2, 'scan');
  const raw = map.get(STORAGE_KEYS.data);
  assert.ok(raw, 'writes the profile-namespaced pantry key');
  assert.equal(STORAGE_KEYS.data, 'pantry-prod-data-v1');
  const parsed = JSON.parse(raw) as PantryData;
  assert.deepEqual(Object.keys(parsed).sort(), ['items', 'movements', 'version']);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.items[0].name, 'Coffee');
  assert.equal(parsed.movements[0].delta, 2);

  // A fresh adapter reloads the persisted JSON through the sanitizer.
  const reloaded = createLocalPantryRepository();
  assert.equal(reloaded.load().items[0].name, 'Coffee');
  assert.equal(reloaded.load().items[0].quantity, 2);
});

test('local adapter reads the legacy production key when the profile key is absent', () => {
  const legacy: PantryData = {
    version: 1,
    items: [
      {
        id: 'legacy-1',
        name: 'Legacy beans',
        brand: '',
        size: '',
        image: '',
        quantity: 4,
        lowThreshold: 0,
        createdAt: 1,
        updatedAt: 1
      }
    ],
    movements: []
  };
  installFakeStorage({ 'pantry-data-v1': JSON.stringify(legacy) });
  const repository = createLocalPantryRepository();
  assert.equal(repository.load().items[0].name, 'Legacy beans');
  assert.equal(repository.load().items[0].quantity, 4);
});

test('local adapter clamps at zero and records only the effective delta', () => {
  const repository = createLocalPantryRepository();
  const created = repository.createItem({ name: 'Cereal', barcode: '0012345678905' }, 3, 'scan');
  assert.equal(created.ok, true);
  if (!created.ok) throw new Error('Expected ok');
  assert.equal(created.value.item.quantity, 3);
  assert.equal(created.value.item.barcode, '012345678905');
  assert.ok(created.value.movement);

  const used = repository.adjustItem(created.value.item.id, -5, 'scan');
  assert.equal(used.ok, true);
  if (!used.ok || !used.value) throw new Error('Expected movement');
  assert.equal(used.value.delta, -3, 'records the actual quantity removed');
  assert.equal(used.value.quantityAfter, 0);

  const noop = repository.adjustItem(created.value.item.id, -1, 'scan');
  assert.equal(noop.ok, true);
  if (!noop.ok) throw new Error('Expected ok');
  assert.equal(noop.value, null, 'clamped no-op returns null and adds no movement');
  assert.equal(repository.load().movements.length, 2);
});

test('local adapter undo restores exact quantity and cannot undo twice', () => {
  const repository = createLocalPantryRepository();
  const created = repository.createItem({ name: 'Cereal' }, 3, 'scan');
  if (!created.ok) throw new Error('Expected ok');
  const itemId = created.value.item.id;

  const used = repository.adjustItem(itemId, -5, 'scan');
  if (!used.ok || !used.value) throw new Error('Expected movement');
  const undone = repository.undoMovement(used.value.id);
  assert.equal(undone.ok && undone.value, true);
  assert.equal(repository.load().items[0].quantity, 3);
  const second = repository.undoMovement(used.value.id);
  assert.equal(second.ok && second.value, false, 'cannot undo twice');
});

test('local adapter applyScanQueue is atomic and idempotent on retry', () => {
  const repository = createLocalPantryRepository();
  const existing = repository.createItem(
    { name: 'Coffee', brand: 'Old brand', barcode: '012345678905' },
    2,
    'scan'
  );
  if (!existing.ok) throw new Error('Expected ok');
  const batch = [
    {
      key: '012345678905',
      barcode: '012345678905',
      name: 'Coffee Beans',
      brand: 'Blue Bottle',
      size: '12 oz',
      image: 'https://example.com/coffee.png',
      lowThreshold: 2,
      count: 3,
      nameEdited: false,
      lookupState: 'done' as const,
      createdAt: 1,
      updatedAt: 1
    },
    {
      key: 'manual-1',
      name: 'Paper towels',
      brand: '',
      size: '',
      image: '',
      lowThreshold: 1,
      count: 4,
      nameEdited: true,
      lookupState: 'done' as const,
      createdAt: 3,
      updatedAt: 3
    }
  ];

  const first = repository.applyScanQueue(batch, 'adapter-batch');
  assert.equal(first.ok, true);
  if (!first.ok) throw new Error('Expected ok');
  assert.deepEqual(first.value, { applied: true, unitsAdded: 7, createdItems: 1, updatedItems: 1 });
  const after = repository.load();
  assert.equal(after.items.length, 2);
  assert.equal(after.items.find((item) => item.id === existing.value.item.id)?.quantity, 5);
  assert.equal(
    after.items.find((item) => item.id === existing.value.item.id)?.name,
    'Coffee',
    'unedited lookup name does not overwrite the existing item name'
  );
  assert.equal(after.movements.filter((movement) => movement.batchId === 'adapter-batch').length, 2);

  const retry = repository.applyScanQueue(batch, 'adapter-batch');
  if (!retry.ok) throw new Error('Expected ok');
  assert.equal(retry.value.applied, false);
  assert.equal(repository.load().items.length, 2);
  assert.equal(repository.load().items.find((item) => item.id === existing.value.item.id)?.quantity, 5);
});

test('local restock renames an existing item only when queue review edited the name', () => {
  const repository = createLocalPantryRepository();
  const created = repository.createItem({ name: 'Oat milk', barcode: '012345678905' }, 1, 'manual');
  if (!created.ok) throw new Error('Expected ok');
  const itemId = created.value.item.id;

  const lookupNamed = repository.applyScanQueue(
    [
      {
        key: '012345678905',
        barcode: '012345678905',
        name: 'Sphère plaisir',
        brand: '',
        size: '',
        image: '',
        lowThreshold: 0,
        count: 2,
        nameEdited: false,
        lookupState: 'done',
        createdAt: 10,
        updatedAt: 10
      }
    ],
    'lookup-restock'
  );
  if (!lookupNamed.ok) throw new Error('Expected ok');
  let item = repository.load().items.find((entry) => entry.id === itemId);
  assert.equal(item?.name, 'Oat milk');
  assert.equal(item?.quantity, 3);

  const renamed = repository.applyScanQueue(
    [
      {
        key: '012345678905',
        barcode: '012345678905',
        name: 'Oat milk barista',
        brand: '',
        size: '',
        image: '',
        lowThreshold: 0,
        count: 1,
        nameEdited: true,
        lookupState: 'done',
        createdAt: 20,
        updatedAt: 20
      }
    ],
    'rename-restock'
  );
  if (!renamed.ok) throw new Error('Expected ok');
  item = repository.load().items.find((entry) => entry.id === itemId);
  assert.equal(item?.name, 'Oat milk barista');
  assert.equal(item?.quantity, 4);
  assert.equal(
    repository.load().movements.find((movement) => movement.batchId === 'rename-restock')?.itemName,
    'Oat milk barista'
  );
});

test('local adapter imports sanitized backups, replaces data, and rejects invalid files', () => {
  const repository = createLocalPantryRepository();

  const invalid = repository.importData({ nope: true });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, 'invalid-input');
  assert.equal(repository.load().items.length, 0);

  const imported = repository.importData({
    items: [
      { name: '  Beans  ', quantity: -4, lowThreshold: 2.2, image: 'javascript:alert(1)' },
      { name: '' }
    ],
    movements: [{ itemId: 'x', itemName: 'Old item', delta: -2, quantityAfter: 1 }]
  });
  assert.equal(imported.ok, true);
  if (!imported.ok) throw new Error('Expected ok');
  assert.equal(imported.value.items.length, 1);
  const loaded = repository.load();
  assert.equal(loaded.items[0].name, 'Beans');
  assert.equal(loaded.items[0].quantity, 0);
  assert.equal(loaded.items[0].lowThreshold, 2);
  assert.equal(loaded.items[0].image, '');
  assert.equal(loaded.movements.length, 1);

  repository.replaceData(empty());
  assert.equal(repository.load().items.length, 0);
});

test('local adapter demo load seeds items and usage history', () => {
  const repository = createLocalPantryRepository();
  const loaded = repository.loadDemo();
  assert.equal(loaded.ok, true);
  const data = repository.load();
  assert.equal(data.items.length, 8);
  assert.equal(data.items.find((item) => item.name === 'Oat milk')?.quantity, 3);
  assert.ok(data.movements.length > 8, 'includes opening and usage movements');
  assert.ok(data.movements.every((movement, index, all) => index === 0 || all[index - 1].timestamp >= movement.timestamp));
});

test('local adapter notifies subscribers and exposes load/find/update/delete parity', () => {
  const repository = createLocalPantryRepository();
  const seen: PantryData[] = [];
  const unsubscribe = repository.subscribe((value) => seen.push(value));
  assert.equal(seen.length, 1, 'listeners receive the initial snapshot immediately');

  const created = repository.createItem({ name: 'Tea' }, 1, 'manual');
  if (!created.ok) throw new Error('Expected ok');
  const itemId = created.value.item.id;
  assert.equal(seen.length, 2);
  assert.equal(repository.findByBarcode('012345678905'), undefined);

  const updated = repository.updateItem(itemId, { name: 'Green tea', lowThreshold: 2 });
  assert.equal(updated.ok, true);
  if (!updated.ok) throw new Error('Expected ok');
  assert.equal(updated.value?.name, 'Green tea');
  assert.equal(updated.value?.lowThreshold, 2);

  const deleted = repository.deleteItem(itemId);
  assert.equal(deleted.ok && deleted.value, true);
  assert.equal(repository.load().items.length, 0);
  unsubscribe();
});

test('pantry facade routes through the local adapter with existing signatures', () => {
  const { item, movement } = pantry.createItem({ name: 'Oats', barcode: '012345678905' }, 3, 'scan');
  assert.ok(movement);
  assert.equal(pantry.findByBarcode('00 12345 67890 5')?.id, item.id);

  const facade = createPantryFacade(createLocalPantryRepository());
  facade.replaceData(empty());
  const made = facade.createItem({ name: 'Rice', lowThreshold: 3 }, 2);
  assert.equal(made.item.lowThreshold, 3);
  const adjusted = facade.adjustItem(made.item.id, -1, 'manual');
  assert.equal(adjusted?.quantityAfter, 1);
  assert.equal(facade.undoMovement(adjusted?.id ?? 'missing'), true);
  assert.equal(facade.undoMovement(adjusted?.id ?? 'missing'), false);
  facade.deleteItem(made.item.id);
  assert.equal(facade.findByBarcode('missing'), undefined);

  const queued = pantry.applyScanQueue(
    [
      {
        key: '012345678912',
        barcode: '012345678912',
        name: 'Beans',
        brand: '',
        size: '',
        image: '',
        lowThreshold: 0,
        count: 1,
        nameEdited: false,
        lookupState: 'done',
        createdAt: 1,
        updatedAt: 1
      }
    ],
    'facade-batch'
  );
  assert.equal(queued.createdItems, 1);
  assert.equal(get(pantry).items.find((entry) => entry.barcode === '012345678912')?.lowThreshold, 0);

  pantry.updateItem(item.id, { name: 'Rolled oats' });
  assert.equal(get(pantry).items.find((entry) => entry.id === item.id)?.name, 'Rolled oats');
  pantry.deleteItem(item.id);
  assert.equal(get(pantry).items.some((entry) => entry.id === item.id), false);

  pantry.loadDemo();
  assert.equal(get(pantry).items.length, 8);
  assert.equal(sanitizeData({ nope: true }), null);
  assert.equal(localPantryRepository.load().items.length, 8, 'facade writes through the shared local adapter');
});
