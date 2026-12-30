import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import { pantry, sanitizeData } from '../src/lib/store.ts';
import { stockStatus } from '../src/lib/pantry.ts';

beforeEach(() => {
  pantry.replaceData({ version: 1, items: [], movements: [] });
});

test('create, adjust, clamp at zero, and undo restores exact quantity', () => {
  const { item, movement } = pantry.createItem({ name: 'Cereal', barcode: '0012345678905' }, 3, 'scan');
  assert.equal(item.quantity, 3);
  assert.equal(item.barcode, '012345678905');
  assert.ok(movement);

  const used = pantry.adjustItem(item.id, -5, 'scan');
  if (!used) throw new Error('Expected movement');
  assert.equal(used.delta, -3, 'records the actual quantity removed');
  assert.equal(used.quantityAfter, 0);

  assert.equal(pantry.undoMovement(used.id), true);
  const current = get(pantry).items[0];
  assert.equal(current.quantity, 3);
  assert.equal(pantry.undoMovement(used.id), false, 'cannot undo twice');
});

test('new items default to lowThreshold 0 (no Low warning, Out at 0 still applies) unless specified', () => {
  const { item } = pantry.createItem({ name: 'Rice' }, 2);
  assert.equal(item.lowThreshold, 0);
  assert.equal(stockStatus({ quantity: 1, lowThreshold: item.lowThreshold }), 'ok');
  assert.equal(stockStatus({ quantity: 0, lowThreshold: item.lowThreshold }), 'out');

  const explicit = pantry.createItem({ name: 'Pasta', lowThreshold: 3 }, 2).item;
  assert.equal(explicit.lowThreshold, 3);
  assert.equal(stockStatus(explicit), 'low');

  const queuedNew = pantry.applyScanQueue(
    [{
      key: '012345678905', barcode: '012345678905', name: 'Beans', brand: '', size: '', image: '',
      lowThreshold: 0, count: 1, nameEdited: false, lookupState: 'done', createdAt: 1, updatedAt: 1
    }],
    'low-default-batch'
  );
  assert.equal(queuedNew.createdItems, 1);
  assert.equal(get(pantry).items.find((entry) => entry.barcode === '012345678905')?.lowThreshold, 0);
});

test('lookup by normalized barcode finds matching pantry item', () => {
  pantry.createItem({ name: 'Coffee', barcode: '012345678905' }, 2);
  assert.equal(pantry.findByBarcode('00 12345 67890 5')?.name, 'Coffee');
  assert.equal(pantry.findByBarcode('987654321098')?.name, undefined);
});

test('import sanitizer strips invalid fields and rejects malformed data', () => {
  assert.equal(sanitizeData({ nope: true }), null);
  const clean = sanitizeData({
    items: [
      { name: '  Beans  ', quantity: -4, lowThreshold: 2.2, image: 'javascript:alert(1)' },
      { name: '' }
    ],
    movements: [{ itemId: 'x', itemName: 'Old item', delta: -2, quantityAfter: 1 }]
  });
  if (!clean) throw new Error('Expected sanitized data');
  assert.equal(clean.items.length, 1);
  assert.equal(clean.items[0].name, 'Beans');
  assert.equal(clean.items[0].quantity, 0);
  assert.equal(clean.items[0].lowThreshold, 2);
  assert.equal(clean.items[0].image, '');
  assert.equal(clean.movements.length, 1);
});

test('applyScanQueue adds a whole batch atomically and is idempotent on retry after a crash', () => {
  const existing = pantry.createItem({ name: 'Coffee', brand: 'Old brand', barcode: '012345678905' }, 2, 'scan').item;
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
      key: '012345678912',
      barcode: '012345678912',
      name: 'Oat milk',
      brand: '',
      size: '',
      image: '',
      lowThreshold: 1,
      count: 2,
      nameEdited: false,
      lookupState: 'done' as const,
      createdAt: 2,
      updatedAt: 2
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

  const result = pantry.applyScanQueue(batch, 'batch-crash-test');
  assert.deepEqual(result, { applied: true, unitsAdded: 9, createdItems: 2, updatedItems: 1 });
  const after = get(pantry);
  assert.equal(after.items.length, 3);
  const updatedExisting = after.items.find((item) => item.id === existing.id);
  assert.equal(updatedExisting?.quantity, 5);
  assert.equal(updatedExisting?.name, 'Coffee', 'restock keeps the existing item name when queue name was not edited');
  assert.ok(after.items.some((item) => item.name === 'Paper towels' && item.quantity === 4));
  assert.equal(after.movements.filter((movement) => movement.batchId === 'batch-crash-test').length, 3);

  // Simulate reload sanitizing movements with the batch marker preserved.
  const reloaded = sanitizeData(JSON.parse(JSON.stringify(after)));
  if (!reloaded) throw new Error('Expected sanitized data');
  assert.ok(reloaded.movements.some((movement) => movement.batchId === 'batch-crash-test'));

  const retry = pantry.applyScanQueue(batch, 'batch-crash-test');
  assert.equal(retry.applied, false);
  assert.equal(get(pantry).items.length, 3);
  assert.equal(get(pantry).items.find((item) => item.id === existing.id)?.quantity, 5);
});
