import test from 'node:test';
import assert from 'node:assert/strict';
import { filterAndSortItems, hasValidGs1CheckDigit, isValidBarcode, normalizeBarcode, shoppingListText, stockStatus, usageForItem } from '../src/lib/pantry.ts';
import type { Movement, PantryItem } from '../src/lib/types.ts';
import { storageKeysForProfile } from '../src/lib/profile.ts';

test('dev and production storage namespaces never overlap', () => {
  const dev = storageKeysForProfile('dev');
  const prod = storageKeysForProfile('prod');
  assert.notEqual(dev.data, prod.data);
  assert.notEqual(dev.lookup, prod.lookup);
  assert.notEqual(dev.scanQueue, prod.scanQueue);
  assert.notEqual(dev.shoppingList, prod.shoppingList);
  assert.match(dev.shoppingList, /pantry-dev-shopping-list/);
  assert.match(dev.scanQueue, /^pantry-dev-scan-queue/);
  assert.match(dev.data, /pantry-dev/);
  assert.match(prod.data, /pantry-prod/);
});

function item(partial: Partial<PantryItem> & Pick<PantryItem, 'id' | 'name'>): PantryItem {
  const now = 1_700_000_000_000;
  return {
    brand: '',
    size: '',
    image: '',
    quantity: 4,
    lowThreshold: 1,
    createdAt: now,
    updatedAt: now,
    ...partial
  };
}

test('normalizes UPC-A versus EAN-13 leading zero and validates lengths', () => {
  assert.equal(normalizeBarcode('00 12345 67890 5'), '012345678905');
  assert.equal(normalizeBarcode('012345678905'), '012345678905');
  assert.equal(normalizeBarcode('3017620422003'), '3017620422003');
  assert.equal(hasValidGs1CheckDigit('012345678905'), true);
  assert.equal(hasValidGs1CheckDigit('012345678904'), false);
  assert.equal(isValidBarcode('012345678905'), true);
  assert.equal(isValidBarcode('123'), false);
});

test('stock statuses and need/low/out filters separate out from low', () => {
  const items = [
    item({ id: 'a', name: 'Rice', quantity: 0 }),
    item({ id: 'b', name: 'Beans', quantity: 1, lowThreshold: 1 }),
    item({ id: 'c', name: 'Pasta', quantity: 4, lowThreshold: 1 })
  ];
  assert.equal(stockStatus(items[0]), 'out');
  assert.equal(stockStatus(items[1]), 'low');
  assert.equal(stockStatus(items[2]), 'ok');
  assert.deepEqual(filterAndSortItems(items, [], { filter: 'need' }).map((i) => i.id), ['b', 'a']);
  assert.deepEqual(filterAndSortItems(items, [], { filter: 'low' }).map((i) => i.id), ['b']);
  assert.deepEqual(filterAndSortItems(items, [], { filter: 'out' }).map((i) => i.id), ['a']);
});

test('search matches brand, barcode, and multi-word names', () => {
  const items = [item({ id: '1', name: 'Crunchy Oat Cereal', brand: 'Acme', barcode: '123456789012' })];
  assert.equal(filterAndSortItems(items, [], { query: 'acme cereal' }).length, 1);
  assert.equal(filterAndSortItems(items, [], { query: '123456789012' }).length, 1);
  assert.equal(filterAndSortItems(items, [], { query: 'pasta' }).length, 0);
});

test('usage ignores undone, undo, and old movements and estimates run-out', () => {
  const now = 1_800_000_000_000;
  const target = item({ id: 'x', name: 'Milk', quantity: 4 });
  const movements: Movement[] = [
    { id: '1', itemId: 'x', itemName: 'Milk', delta: -4, quantityAfter: 4, timestamp: now - 2 * 86_400_000, source: 'scan' },
    { id: '2', itemId: 'x', itemName: 'Milk', delta: -8, quantityAfter: 0, timestamp: now - 10 * 86_400_000, source: 'scan' },
    { id: '3', itemId: 'x', itemName: 'Milk', delta: -99, quantityAfter: 0, timestamp: now - 1 * 86_400_000, source: 'scan', undone: true },
    { id: '4', itemId: 'x', itemName: 'Milk', delta: -50, quantityAfter: 0, timestamp: now - 40 * 86_400_000, source: 'scan' },
    { id: '5', itemId: 'x', itemName: 'Milk', delta: 4, quantityAfter: 4, timestamp: now - 86_400_000, source: 'undo', undoOf: '1' }
  ];
  // Note: movement 1 was reversed by an undo movement; current model marks undone on originals.
  const marked = movements.map((m) => (m.id === '1' ? { ...m, undone: true } : m));
  const stats = usageForItem(target, marked, now);
  assert.equal(stats.last7Days, 0);
  assert.equal(stats.last28Days, 8);
  assert.equal(stats.weeklyAverage, 2);
  assert.equal(stats.estimatedDaysLeft, 14);
});

test('shopping list text formats only the selected items passed to it, out first with stock notes', () => {
  const text = shoppingListText([
    item({ id: 'a', name: 'Oats', quantity: 4 }),
    item({ id: 'b', name: 'Flour', size: '2 lb', quantity: 0 }),
    item({ id: 'c', name: 'Beans', quantity: 1, lowThreshold: 1 })
  ]);
  assert.match(text, /Grocery list/);
  assert.ok(text.indexOf('Flour') < text.indexOf('Oats'));
  assert.match(text, /Flour · 2 lb \(OUT\)/);
  assert.match(text, /Oats \(have 4\)/);
  assert.match(text, /Beans \(1 left\)/);
});
