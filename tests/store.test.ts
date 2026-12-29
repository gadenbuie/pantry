import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import { pantry, sanitizeData } from '../src/lib/store.ts';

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
