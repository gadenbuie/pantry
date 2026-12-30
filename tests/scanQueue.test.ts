import test from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import { STORAGE_KEYS } from '../src/lib/profile.ts';
import {
  addScanToQueue,
  createEmptyScanQueue,
  createScanQueueStore,
  decrementScanInQueue,
  productIntoQueue,
  rawPantryHasBatch,
  sanitizeScanQueue,
  scanQueue,
  updateRepeatScanGuard,
  type RepeatScanGuard
} from '../src/lib/scanQueue.ts';

test('repeat guard blocks a held label but rearms after four empty frames', () => {
  let guard: RepeatScanGuard = { code: '012345678905', misses: 0 };
  for (let i = 0; i < 100; i++) {
    const result = updateRepeatScanGuard(guard, '012345678905');
    assert.equal(result.blocked, true);
    guard = result.guard;
  }
  for (let i = 0; i < 3; i++) {
    const result = updateRepeatScanGuard(guard, null);
    assert.equal(result.guard?.misses, i + 1);
    assert.notEqual(result.guard, null, 'still rearming before 4 consecutive misses');
    guard = result.guard;
  }
  assert.equal(updateRepeatScanGuard(guard, '012345678905').blocked, true, 'label still in frame');

  guard = { code: '012345678905', misses: 0 };
  for (let i = 0; i < 4; i++) guard = updateRepeatScanGuard(guard, null).guard;
  assert.equal(guard, null, 'rearmed after label left frame');
  assert.equal(updateRepeatScanGuard(guard, '012345678905').blocked, false, 'second package can now be scanned');
  assert.equal(updateRepeatScanGuard({ code: '012345678905', misses: 0 }, '4006381333931').blocked, false, 'different barcode is not blocked');
});

test('scans deduplicate by normalized barcode and increment count without resetting details', () => {
  let queue = createEmptyScanQueue();
  queue = addScanToQueue(queue, { barcode: '0012345678905', count: 1, lookupState: 'loading' }, 100);
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].barcode, '012345678905');
  assert.equal(queue.items[0].count, 1);

  // User types a name while the product lookup is still running.
  const key = queue.items[0].key;
  queue = {
    ...queue,
    items: queue.items.map((item) => ({ ...item, name: 'My oat milk', nameEdited: true }))
  };
  queue = addScanToQueue(queue, { barcode: '00 12345 67890 5', count: 2, name: 'Other name' }, 200);
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].count, 3);
  assert.equal(queue.items[0].name, 'My oat milk');
  assert.equal(queue.items[0].nameEdited, true);

  queue = productIntoQueue(queue, '012345678905', {
    barcode: key,
    name: 'Online Oat Milk',
    brand: 'Oatly',
    size: '64 fl oz',
    image: 'https://example.com/oat.png'
  });
  assert.equal(queue.items[0].name, 'My oat milk', 'user-typed name wins over late lookup');
  assert.equal(queue.items[0].brand, 'Oatly');
  assert.equal(queue.items[0].size, '64 fl oz');
  assert.equal(queue.items[0].lookupState, 'done');
});

test('late lookup never overwrites user-typed brand or size even before name is edited', () => {
  let queue = addScanToQueue(createEmptyScanQueue(), { barcode: '012345678905' });
  queue = {
    ...queue,
    items: queue.items.map((item) => ({ ...item, brand: 'Local Farm', size: '2 L' }))
  };
  queue = productIntoQueue(queue, '012345678905', {
    barcode: '012345678905',
    name: 'Online Milk',
    brand: '',
    size: '64 fl oz',
    image: ''
  });
  assert.equal(queue.items[0].brand, 'Local Farm');
  assert.equal(queue.items[0].size, '2 L');
  assert.equal(queue.items[0].name, 'Online Milk');
});

test('crash recovery recognizes an already-committed batch in saved pantry JSON', () => {
  const saved = JSON.stringify({ movements: [{ id: 'm1', batchId: 'batch-42' }, { id: 'm2' }] });
  assert.equal(rawPantryHasBatch(saved, 'batch-42'), true);
  assert.equal(rawPantryHasBatch(saved, 'batch-other'), false);
  assert.equal(rawPantryHasBatch('not json', 'batch-42'), false);
  assert.equal(rawPantryHasBatch(null, 'batch-42'), false);
});

test('local-only queue load still clears a batch found in local pantry JSON', () => {
  const storageMap = new Map<string, string>();
  storageMap.set(
    STORAGE_KEYS.scanQueue,
    JSON.stringify({
      version: 1,
      reviewIndex: 0,
      batchId: 'local-batch',
      updatedAt: 1,
      items: [{ key: '4006381333931', barcode: '4006381333931', count: 2, name: 'Oats' }]
    })
  );
  storageMap.set(
    STORAGE_KEYS.data,
    JSON.stringify({
      version: 1,
      items: [],
      movements: [{ id: 'm1', itemId: 'bc-4006381333931', itemName: 'Oats', delta: 2, quantityAfter: 2, timestamp: 1, source: 'scan', batchId: 'local-batch' }]
    })
  );
  const store = createScanQueueStore({
    storage: {
      getItem: (key) => storageMap.get(key) ?? null,
      setItem: (key, value) => {
        storageMap.set(key, value);
      }
    }
  });
  assert.equal(get(store).items.length, 0);
  assert.notEqual(get(store).batchId, 'local-batch');
});

test('late lookup fills missing details for untouched entries and handles misses cleanly', () => {
  let queue = addScanToQueue(createEmptyScanQueue(), { barcode: '012345678905' });
  queue = productIntoQueue(queue, '012345678905', {
    barcode: '012345678905',
    name: 'Barilla Penne',
    brand: 'Barilla',
    size: '16 oz',
    image: ''
  });
  assert.equal(queue.items[0].name, 'Barilla Penne');
  assert.equal(queue.items[0].brand, 'Barilla');

  let missed = addScanToQueue(createEmptyScanQueue(), { barcode: '012345678905' });
  missed = productIntoQueue(missed, '012345678905', null);
  assert.equal(missed.items[0].name, '');
  assert.equal(missed.items[0].lookupState, 'done');
});

test('productIntoQueue treats done entries as settled', () => {
  let queue = addScanToQueue(createEmptyScanQueue(), {
    barcode: '4006381333931',
    name: 'Oat milk',
    brand: 'Local brand',
    size: '1 L',
    lookupState: 'done'
  });
  queue = productIntoQueue(queue, '4006381333931', {
    barcode: '4006381333931',
    name: 'Sphère plaisir',
    brand: 'Online brand',
    size: '2 L',
    image: 'https://example.com/oat.png'
  });
  assert.equal(queue.items[0].name, 'Oat milk');
  assert.equal(queue.items[0].brand, 'Local brand');
  assert.equal(queue.items[0].size, '1 L');
  assert.equal(queue.items[0].image, '');
  assert.equal(queue.items[0].lookupState, 'done');
});

test('queue store skips product lookup for existing-pantry entries marked done', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(
      JSON.stringify({
        status: 1,
        product: {
          product_name: 'Sphère plaisir',
          brands: 'Example',
          quantity: '1 L'
        }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;
  try {
    const storageMap = new Map<string, string>();
    const store = createScanQueueStore({
      storage: {
        getItem: (key) => storageMap.get(key) ?? null,
        setItem: (key, value) => {
          storageMap.set(key, value);
        }
      }
    });
    const result = store.addScan({
      barcode: '012345678905',
      name: 'Oat milk',
      lookupState: 'done'
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fetchCalls, 0, 'existing pantry scan should not trigger an OFF lookup');
    const entry = get(store).items.find((item) => item.key === result.key);
    assert.equal(entry?.name, 'Oat milk');
    assert.equal(entry?.lookupState, 'done');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('queue sanitizer rejects malformed payloads and recovers interrupted state safely', () => {
  assert.equal(sanitizeScanQueue(null), null);
  assert.equal(sanitizeScanQueue({ items: 'bad' }), null);

  const clean = sanitizeScanQueue({
    version: 1,
    reviewIndex: 99,
    batchId: 'saved-batch',
    items: [
      { barcode: '0012345678905', count: 2, name: 'First', lookupState: 'loading' },
      { barcode: '012345678905', count: 4, name: 'Duplicate', lookupState: 'done' },
      { key: 'manual-abc', count: -5, name: '  ', lookupState: 'loading' },
      null
    ]
  });
  if (!clean) throw new Error('Expected sanitized queue');
  assert.equal(clean.items.length, 2, 'same normalized barcode merges into one entry');
  assert.equal(clean.items[0].count, 6);
  assert.equal(clean.items[0].lookupState, 'done');
  assert.equal(clean.items[1].count, 1, 'invalid manual count falls back to one');
  assert.equal(clean.items[1].lowThreshold, 0, 'new queue items default low warning to 0');
  assert.equal(clean.items[1].lookupState, 'idle', 'interrupted lookup resets to idle so it can retry');
  assert.equal(clean.reviewIndex, 1, 'review index clamps to last item');
  assert.equal(clean.batchId, 'saved-batch');
});

test('decrementScanInQueue decrements repeat scans and removes an item at one', () => {
  let queue = addScanToQueue(createEmptyScanQueue(), { barcode: '012345678905' });
  queue = addScanToQueue(queue, { barcode: '012345678905' });
  const key = queue.items[0].key;
  queue = decrementScanInQueue(queue, key);
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].count, 1);
  queue = decrementScanInQueue(queue, key);
  assert.equal(queue.items.length, 0);
  assert.equal(queue.reviewIndex, 0);
  assert.equal(decrementScanInQueue(queue, 'missing'), queue, 'unknown key is a no-op');
});

test('queue store keeps review index valid when removing items and persists fresh batch ids on clear', () => {
  scanQueue.clear();
  const firstBatchId = get(scanQueue).batchId;
  scanQueue.addManualScan();
  scanQueue.addManualScan();
  scanQueue.setReviewIndex(1);
  const secondKey = get(scanQueue).items[1].key;
  scanQueue.removeItem(secondKey);
  assert.equal(get(scanQueue).reviewIndex, 0, 'removing the last item clamps review index');
  assert.equal(get(scanQueue).items.length, 1);

  scanQueue.addManualScan();
  scanQueue.setReviewIndex(1);
  scanQueue.removeItem(get(scanQueue).items[0].key);
  assert.equal(get(scanQueue).reviewIndex, 0, 'removing an earlier item shifts review index');

  scanQueue.clear();
  assert.equal(get(scanQueue).items.length, 0);
  assert.notEqual(get(scanQueue).batchId, firstBatchId);
});
