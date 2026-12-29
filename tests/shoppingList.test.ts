import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import {
  sanitizeShoppingIds,
  selectedShoppingItems,
  shoppingList,
  toggleShoppingId
} from '../src/lib/shoppingList.ts';
import { shoppingListText } from '../src/lib/pantry.ts';
import { storageKeysForProfile } from '../src/lib/profile.ts';
import type { PantryItem } from '../src/lib/types.ts';

function item(partial: Partial<PantryItem> & Pick<PantryItem, 'id' | 'name'>): PantryItem {
  const now = 1_700_000_000_000;
  return {
    brand: '',
    size: '',
    image: '',
    quantity: 5,
    lowThreshold: 0,
    createdAt: now,
    updatedAt: now,
    ...partial
  };
}

beforeEach(() => {
  shoppingList.clear();
});

test('shopping list storage keys are profile-namespaced', () => {
  const dev = storageKeysForProfile('dev');
  const prod = storageKeysForProfile('prod');
  assert.notEqual(dev.shoppingList, prod.shoppingList);
  assert.match(dev.shoppingList, /^pantry-dev-shopping-list/);
  assert.match(prod.shoppingList, /^pantry-prod-shopping-list/);
});

test('sanitizeShoppingIds dedupes and strips invalid entries', () => {
  assert.deepEqual(sanitizeShoppingIds(['a', ' b ', 'a', '', 42, null]), ['a', 'b']);
  assert.deepEqual(sanitizeShoppingIds('not-an-array'), []);
});

test('staging selection toggles any item ID on and off regardless of stock level', () => {
  let ids: string[] = [];
  ids = toggleShoppingId(ids, 'well-stocked');
  assert.deepEqual(ids, ['well-stocked']);
  ids = toggleShoppingId(ids, 'out-item');
  assert.deepEqual(ids, ['well-stocked', 'out-item']);
  ids = toggleShoppingId(ids, 'well-stocked');
  assert.deepEqual(ids, ['out-item']);

  shoppingList.toggle('out-item');
  assert.deepEqual(get(shoppingList), ['out-item']);
  shoppingList.toggle('out-item');
  assert.deepEqual(get(shoppingList), []);
  shoppingList.toggle('ok-item');
  shoppingList.toggle('out-item');
  assert.deepEqual(get(shoppingList), ['ok-item', 'out-item']);
  shoppingList.remove('ok-item');
  assert.deepEqual(get(shoppingList), ['out-item']);
});

test('shopping list resolves only selected items and ignores low/out items not picked', () => {
  const items = [
    item({ id: 'oats', name: 'Oats', quantity: 10 }),
    item({ id: 'flour', name: 'Flour', quantity: 0 }),
    item({ id: 'beans', name: 'Beans', quantity: 1, lowThreshold: 1 })
  ];
  const selected = selectedShoppingItems(items, ['oats', 'deleted-item', 'flour']);
  assert.deepEqual(selected.map((entry) => entry.id), ['flour', 'oats'], 'out first, includes well-stocked pick, drops unselected low item');

  const text = shoppingListText(selected);
  assert.match(text, /- Flour \(OUT\)/);
  assert.match(text, /- Oats \(have 10\)/);
  assert.ok(!text.includes('Beans'), 'unselected low item never appears in list text');
  assert.equal(shoppingListText([]), 'Your grocery list is empty.');
});
