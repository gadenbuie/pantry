import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import {
  createShoppingFacade,
  sanitizeShoppingIds,
  selectedShoppingItems,
  shoppingList,
  toggleShoppingId
} from '../src/lib/shoppingList.ts';
import {
  createLocalShoppingRepository,
  localShoppingRepository
} from '../src/lib/repository/localShoppingRepository.ts';
import { STORAGE_KEYS } from '../src/lib/profile.ts';
import type { PantryItem } from '../src/lib/types.ts';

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

afterEach(() => {
  restoreGlobals();
});

test('local shopping adapter persists the unchanged key and array-of-IDs shape', () => {
  const { map } = installFakeStorage();
  const repository = createLocalShoppingRepository();

  repository.toggle('oats');
  repository.toggle('flour');
  const raw = map.get(STORAGE_KEYS.shoppingList);
  assert.ok(raw, 'writes the profile-namespaced shopping list key');
  assert.equal(STORAGE_KEYS.shoppingList, 'pantry-prod-shopping-list-v1');
  assert.deepEqual(JSON.parse(raw), ['oats', 'flour']);

  const reloaded = createLocalShoppingRepository();
  assert.deepEqual(reloaded.load(), ['oats', 'flour']);
});

test('local shopping adapter sanitizes stored IDs on load', () => {
  installFakeStorage({
    [STORAGE_KEYS.shoppingList]: JSON.stringify([' a ', 'b', 'a', '', 42, null, 'c'])
  });
  const repository = createLocalShoppingRepository();
  assert.deepEqual(repository.load(), ['a', 'b', 'c']);

  installFakeStorage({ [STORAGE_KEYS.shoppingList]: '{not json' });
  assert.deepEqual(createLocalShoppingRepository().load(), []);

  installFakeStorage({ [STORAGE_KEYS.shoppingList]: JSON.stringify('not-an-array') });
  assert.deepEqual(createLocalShoppingRepository().load(), []);
});

test('local shopping adapter supports toggle, remove, clear, and has parity', () => {
  installFakeStorage();
  const repository = createLocalShoppingRepository();

  const toggled = repository.toggle('out-item');
  assert.equal(toggled.ok, true);
  if (!toggled.ok) throw new Error('Expected ok');
  assert.deepEqual(toggled.value, ['out-item']);
  assert.equal(repository.has('out-item'), true);
  assert.equal(repository.has('missing'), false);

  repository.toggle('ok-item');
  assert.deepEqual(repository.load(), ['out-item', 'ok-item']);
  repository.toggle('out-item');
  assert.deepEqual(repository.load(), ['ok-item']);

  repository.remove('missing');
  assert.deepEqual(repository.load(), ['ok-item']);
  const removed = repository.remove('ok-item');
  if (!removed.ok) throw new Error('Expected ok');
  assert.deepEqual(removed.value, []);

  repository.toggle('oats');
  const cleared = repository.clear();
  if (!cleared.ok) throw new Error('Expected ok');
  assert.deepEqual(cleared.value, []);
  assert.equal(repository.has('oats'), false);
});

test('local shopping adapter notifies subscribers immediately and on change', () => {
  installFakeStorage();
  const repository = createLocalShoppingRepository();
  const seen: string[][] = [];
  const unsubscribe = repository.subscribe((ids) => seen.push(ids));
  assert.deepEqual(seen.slice(), [[]], 'listeners receive the initial snapshot immediately');

  repository.toggle('oats');
  assert.deepEqual(seen.slice(), [[], ['oats']]);
  repository.remove('oats');
  assert.deepEqual(seen.slice(), [[], ['oats'], []]);
  repository.toggle('flour');
  repository.clear();
  assert.deepEqual(seen.slice(-1), [[]]);
  unsubscribe();

  repository.toggle('after-unsubscribe');
  assert.equal(seen[seen.length - 1].includes('after-unsubscribe'), false);
  assert.deepEqual(repository.load(), ['after-unsubscribe'], 'state still updates without subscriber');
});

test('shopping facade routes through the local adapter with existing signatures', () => {
  const facade = createShoppingFacade(createLocalShoppingRepository());
  facade.toggle('oats');
  facade.toggle('flour');
  assert.equal(facade.has('oats'), true);
  assert.deepEqual(get(facade), ['oats', 'flour']);
  facade.remove('oats');
  assert.deepEqual(get(facade), ['flour']);
  facade.clear();
  assert.deepEqual(get(facade), []);

  shoppingList.toggle('beans');
  assert.equal(shoppingList.has('beans'), true);
  assert.deepEqual(get(shoppingList), ['beans']);
  assert.deepEqual(
    localShoppingRepository.load(),
    ['beans'],
    'facade writes through the shared local adapter'
  );
});

test('shopping list pure helpers preserve parity and selection resolution', () => {
  assert.deepEqual(sanitizeShoppingIds(['a', ' b ', 'a', '', 42, null]), ['a', 'b']);
  assert.deepEqual(sanitizeShoppingIds('not-an-array'), []);
  assert.deepEqual(toggleShoppingId(['a'], 'a'), []);
  assert.deepEqual(toggleShoppingId(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(toggleShoppingId(['a'], ''), ['a']);

  const items = [
    item({ id: 'oats', name: 'Oats', quantity: 10 }),
    item({ id: 'flour', name: 'Flour', quantity: 0 }),
    item({ id: 'beans', name: 'Beans', quantity: 1, lowThreshold: 1 }),
    item({ id: 'almonds', name: 'Almonds', quantity: 1, lowThreshold: 1 })
  ];
  const selected = selectedShoppingItems(items, ['oats', 'deleted-item', 'flour', 'almonds']);
  assert.deepEqual(
    selected.map((entry) => entry.id),
    ['flour', 'almonds', 'oats'],
    'out first, then low, then ok; unselected low item excluded'
  );
});
