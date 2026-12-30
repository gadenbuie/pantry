import test from 'node:test';
import assert from 'node:assert/strict';
import { barcodeItemKey } from '../src/lib/shared/keys.ts';
import type { ItemKey } from '../src/lib/shared/keys.ts';
import type {
  ItemMetadataRecord,
  ShoppingPickRecord,
  StockMovementRecord
} from '../src/lib/shared/records.ts';
import {
  compareShoppingPickLWW,
  mergeShoppingPicks,
  selectedShoppingPickKeys,
  selectLatestShoppingPick
} from '../src/lib/shared/picks.ts';
import { buildSharedPantryView, sharedMovementId } from '../src/lib/shared/view.ts';
import { filterAndSortItems, stockStatus, usageForItem } from '../src/lib/pantry.ts';

const OATS_KEY = barcodeItemKey('4006381333931')!;
const CORN_KEY = barcodeItemKey('96385074')!;
const RICE_KEY = barcodeItemKey('036000291452')!;
const DAY = 86_400_000;

function metadataRecord(
  authorDid: string,
  recordKey: string,
  patch: Partial<ItemMetadataRecord> = {}
): ItemMetadataRecord {
  return {
    itemKey: OATS_KEY,
    name: 'Oats',
    brand: 'Acme',
    size: '500g',
    image: '',
    barcode: '4006381333931',
    lowThreshold: 1,
    nameEdited: false,
    updatedAt: 1000,
    authorDid,
    recordKey,
    ...patch
  };
}

function movement(
  authorDid: string,
  recordKey: string,
  patch: Partial<StockMovementRecord> = {}
): StockMovementRecord {
  return {
    itemKey: OATS_KEY,
    itemName: 'Oats',
    delta: 0,
    timestamp: 1000,
    source: 'scan',
    authorDid,
    recordKey,
    ...patch
  };
}

function pick(
  authorDid: string,
  recordKey: string,
  patch: Partial<ShoppingPickRecord> = {}
): ShoppingPickRecord {
  return {
    itemKey: OATS_KEY,
    selected: true,
    timestamp: 1000,
    authorDid,
    recordKey,
    ...patch
  };
}

test('shopping pick merge orders by timestamp then author and record key', () => {
  const alice = pick('did:plc:alice', 'p1', { selected: true, timestamp: 5000 });
  const bobEarlier = pick('did:plc:bob', 'p1', { selected: false, timestamp: 4000 });
  assert.ok(compareShoppingPickLWW(alice, bobEarlier) > 0);
  assert.equal(selectLatestShoppingPick([bobEarlier, alice])?.selected, true);
  assert.equal(selectLatestShoppingPick([alice, bobEarlier])?.selected, true);

  const bobSameTime = pick('did:plc:bob', 'p1', { selected: false, timestamp: 5000 });
  assert.ok(compareShoppingPickLWW(bobSameTime, alice) > 0, 'greater author DID breaks timestamp ties');
  assert.equal(selectLatestShoppingPick([alice, bobSameTime])?.selected, false);

  const bobSameAuthorLaterKey = pick('did:plc:bob', 'p2', { selected: true, timestamp: 5000 });
  assert.ok(compareShoppingPickLWW(bobSameAuthorLaterKey, bobSameTime) > 0, 'greater record key breaks author ties');
  assert.equal(selectLatestShoppingPick([bobSameAuthorLaterKey, alice, bobSameTime])?.selected, true);
});

test('conflicting copies of one pick identity resolve deterministically and deselects stick', () => {
  const selected = pick('did:plc:alice', 'p1', { selected: true, timestamp: 1000 });
  const deselected = pick('did:plc:alice', 'p1', { selected: false, timestamp: 1000 });
  assert.equal(compareShoppingPickLWW(selected, deselected), 1);
  assert.equal(selectLatestShoppingPick([selected, deselected])?.selected, true);
  assert.equal(selectLatestShoppingPick([deselected, selected])?.selected, true);

  const laterDeselect = pick('did:plc:bob', 'p2', { selected: false, timestamp: 2000 });
  assert.equal(selectLatestShoppingPick([selected, laterDeselect])?.selected, false);
  assert.equal(mergeShoppingPicks([selected, laterDeselect]).get(OATS_KEY)?.selected, false);

  // Shuffled input never changes the merged winners.
  const records = [
    pick('did:plc:alice', 'p1', { selected: true, timestamp: 3000, itemKey: OATS_KEY }),
    pick('did:plc:bob', 'p1', { selected: false, timestamp: 3000, itemKey: OATS_KEY }),
    pick('did:plc:alice', 'p2', { selected: true, timestamp: 2000, itemKey: CORN_KEY }),
    pick('did:plc:bob', 'p1', { selected: true, timestamp: 1000, itemKey: RICE_KEY })
  ];
  const sortedEntries = (input: readonly ShoppingPickRecord[]) =>
    [...mergeShoppingPicks(input).entries()]
      .map(([key, value]) => [key, value.selected, value.authorDid] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  assert.deepEqual(sortedEntries(records), sortedEntries([...records].reverse()));
  assert.equal(mergeShoppingPicks(records).get(OATS_KEY)?.selected, false, 'greater author DID deselect wins tie');
  assert.deepEqual(selectedShoppingPickKeys(records), [RICE_KEY, CORN_KEY]);
});

test('selectLatestShoppingPick rejects records for different item keys', () => {
  assert.throws(
    () => selectLatestShoppingPick([pick('did:plc:alice', 'p1'), pick('did:plc:alice', 'p2', { itemKey: CORN_KEY })]),
    /different item keys/
  );
  assert.equal(selectLatestShoppingPick([]), null);
});

test('view includes only explicit picks for existing non-deleted items', () => {
  const metadata = [
    metadataRecord('did:plc:alice', 'm-oats', { itemKey: OATS_KEY, name: 'Oats', lowThreshold: 5 }),
    metadataRecord('did:plc:alice', 'm-corn', { itemKey: CORN_KEY, name: 'Corn', barcode: '96385074' }),
    metadataRecord('did:plc:alice', 'm-rice', {
      itemKey: RICE_KEY,
      name: 'Rice',
      barcode: '036000291452',
      updatedAt: 2000,
      deleted: true
    })
  ];
  const movements = [
    movement('did:plc:alice', 'oats-1', { itemKey: OATS_KEY, timestamp: 1000, delta: 1 }),
    movement('did:plc:alice', 'corn-1', { itemKey: CORN_KEY, itemName: 'Corn', timestamp: 1000, delta: 0 }),
    movement('did:plc:alice', 'rice-1', { itemKey: RICE_KEY, itemName: 'Rice', timestamp: 1000, delta: 3 })
  ];
  const picks = [
    pick('did:plc:alice', 'pick-oats', { itemKey: OATS_KEY, selected: true }),
    pick('did:plc:alice', 'pick-corn', { itemKey: CORN_KEY, selected: false }),
    pick('did:plc:alice', 'pick-rice', { itemKey: RICE_KEY, selected: true }),
    pick('did:plc:alice', 'pick-unknown', {
      itemKey: barcodeItemKey('4006381333931')!,
      selected: true,
      timestamp: 500
    })
  ];

  const view = buildSharedPantryView({ metadata, movements, picks });
  assert.deepEqual(view.data.items.map((item) => item.id), [OATS_KEY, CORN_KEY]);
  // Oats is low (1 <= 5) and Corn is out (0), yet neither is auto-added.
  assert.equal(stockStatus(view.data.items[0]), 'low');
  assert.equal(stockStatus(view.data.items[1]), 'out');
  assert.deepEqual(view.selectedShoppingIds, [OATS_KEY]);

  const noPicks = buildSharedPantryView({ metadata, movements });
  assert.deepEqual(noPicks.selectedShoppingIds, [], 'Low/Out never auto-adds picks');
});

test('tombstones hide items from the view while movement history stays available', () => {
  const metadata = [
    metadataRecord('did:plc:alice', 'm1', { name: 'Old Oats', updatedAt: 1000 }),
    metadataRecord('did:plc:bob', 'm2', { name: 'Deleted Oats', updatedAt: 2000, deleted: true })
  ];
  const movements = [
    movement('did:plc:alice', 'add', { timestamp: 1500, delta: 3 }),
    movement('did:plc:bob', 'use', { timestamp: 1600, delta: -1 })
  ];
  const view = buildSharedPantryView({
    metadata,
    movements,
    picks: [pick('did:plc:alice', 'pick', { selected: true })]
  });

  assert.deepEqual(view.data.items, []);
  assert.equal(view.data.movements.length, 2);
  assert.equal(view.data.movements[0].itemId, OATS_KEY);
  assert.deepEqual(view.selectedShoppingIds, [], 'picks for tombstoned items do not resolve');
});

test('view derives quantity, status, usage, pace inputs, and history after-values', () => {
  const now = 1_800_000_000_000;
  const metadata = [
    metadataRecord('did:plc:alice', 'm-oats', {
      name: 'Oats',
      brand: 'Acme',
      size: '500g',
      image: 'https://example.test/oats.jpg',
      lowThreshold: 3,
      updatedAt: now - 5 * DAY
    }),
    metadataRecord('did:plc:alice', 'm-corn', {
      itemKey: CORN_KEY,
      name: 'Corn',
      brand: '',
      size: '',
      image: '',
      barcode: '96385074',
      lowThreshold: 0,
      updatedAt: now - 2 * DAY
    })
  ];
  const movements = [
    movement('did:plc:alice', 'a-add', {
      itemName: 'Oats',
      delta: 3,
      timestamp: now - 3 * DAY,
      source: 'scan',
      batchId: 'batch-1'
    }),
    movement('did:plc:bob', 'b-add', {
      itemName: 'Oats',
      delta: 5,
      timestamp: now - 3 * DAY + 1,
      source: 'scan',
      batchId: 'batch-1'
    }),
    // Same author/batch/item replay is suppressed in the fold.
    movement('did:plc:alice', 'a-replay', {
      itemName: 'Oats',
      delta: 3,
      timestamp: now - 2 * DAY,
      source: 'scan',
      batchId: 'batch-1'
    }),
    movement('did:plc:bob', 'b-use', {
      itemName: 'Oats',
      delta: -5,
      timestamp: now - 1 * DAY,
      source: 'manual'
    }),
    movement('did:plc:alice', 'corn-add', {
      itemKey: CORN_KEY,
      itemName: 'Corn',
      delta: 1,
      timestamp: now - 2 * DAY
    })
  ];

  const view = buildSharedPantryView({ metadata, movements });
  const oats = view.data.items.find((item) => item.id === OATS_KEY)!;
  const corn = view.data.items.find((item) => item.id === CORN_KEY)!;

  // 3 + 5 - 5 = 3; replay suppressed to 0.
  assert.equal(oats.quantity, 3);
  assert.equal(oats.createdAt, now - 3 * DAY);
  assert.equal(oats.updatedAt, now - 1 * DAY, 'updatedAt follows latest movement activity');
  assert.equal(stockStatus(oats), 'low');
  assert.equal(corn.quantity, 1);
  assert.equal(stockStatus(corn), 'ok', 'zero threshold is never Low while in stock');

  // Newest-first like the local store, with fold-derived after-values and clamped deltas.
  const oatsHistory = view.data.movements.filter((entry) => entry.itemId === OATS_KEY);
  assert.deepEqual(
    oatsHistory.map((entry) => [entry.id, entry.delta, entry.quantityAfter]),
    [
      [`did:plc:bob/b-use`, -5, 3],
      [`did:plc:alice/a-replay`, 0, 8],
      [`did:plc:bob/b-add`, 5, 8],
      [`did:plc:alice/a-add`, 3, 3]
    ]
  );

  const stats = usageForItem(oats, view.data.movements, now);
  assert.equal(stats.last7Days, 5);
  assert.equal(stats.last28Days, 5);
  assert.equal(stats.weeklyAverage, 1.25);
  assert.equal(stats.estimatedDaysLeft, Math.floor(3 / (1.25 / 7)));

  // Existing filters and sorts consume the view unchanged.
  assert.deepEqual(
    filterAndSortItems(view.data.items, view.data.movements, { filter: 'need', sort: 'usage', now }).map((item) => item.id),
    [OATS_KEY]
  );
  assert.deepEqual(
    filterAndSortItems(view.data.items, view.data.movements, { filter: 'low', now }).map((item) => item.id),
    [OATS_KEY]
  );
});

test('clamped and reversed movements keep exact undo semantics and compatible history', () => {
  const metadata = [metadataRecord('did:plc:alice', 'm1', { lowThreshold: 0 })];
  const use = movement('did:plc:alice', 'use', { delta: -5, timestamp: 1000, source: 'manual' });
  const undo = movement('did:plc:bob', 'undo', {
    delta: 5,
    timestamp: 2000,
    source: 'undo',
    undoOf: { authorDid: 'did:plc:alice', recordKey: 'use' }
  });

  const noStock = buildSharedPantryView({ metadata, movements: [use, undo] });
  assert.equal(noStock.data.items[0].quantity, 0, 'undoing a no-effect use cannot create stock');
  assert.equal(noStock.data.movements.length, 2);
  const [undoView, useView] = noStock.data.movements;
  assert.equal(undoView.id, sharedMovementId(undo));
  assert.equal(undoView.undoOf, sharedMovementId(use));
  assert.equal(undoView.delta, 0);
  assert.equal(undoView.quantityAfter, 0);
  assert.equal(useView.delta, 0);
  assert.equal(useView.undone, true);
  assert.equal(usageForItem(noStock.data.items[0], noStock.data.movements, 5000).last28Days, 0);

  const add = movement('did:plc:alice', 'add', { delta: 2, timestamp: 500 });
  const bigUse = movement('did:plc:alice', 'big-use', { delta: -5, timestamp: 1000, source: 'manual' });
  const restore = movement('did:plc:bob', 'restore', {
    delta: 5,
    timestamp: 2000,
    source: 'undo',
    undoOf: { authorDid: 'did:plc:alice', recordKey: 'big-use' }
  });
  const view = buildSharedPantryView({ metadata, movements: [add, bigUse, restore] });
  assert.equal(view.data.items[0].quantity, 2, 'undo reverses the clamped -2 effect');
  assert.deepEqual(
    view.data.movements.map((entry) => [entry.id, entry.delta, entry.quantityAfter, entry.undone ?? false]),
    [
      [`did:plc:bob/restore`, 2, 2, false],
      [`did:plc:alice/big-use`, -2, 0, true],
      [`did:plc:alice/add`, 2, 2, false]
    ]
  );
  const usage = usageForItem(view.data.items[0], view.data.movements, 5000);
  assert.equal(usage.last28Days, 0, 'reversed use and its undo are excluded from usage');
});

test('items with metadata and no movements default to zero and preserve optional barcode', () => {
  const manualKey = 'manual-01ARZ3NDEKTSV4RRFFQ69G5FAV' as ItemKey;
  const view = buildSharedPantryView({
    metadata: [
      metadataRecord('did:plc:alice', 'm-manual', {
        itemKey: manualKey,
        name: 'Farmers market greens',
        brand: '',
        size: '',
        image: '',
        barcode: undefined,
        lowThreshold: 0,
        updatedAt: 1234
      })
    ]
  });
  assert.deepEqual(view.data.items, [
    {
      id: manualKey,
      name: 'Farmers market greens',
      brand: '',
      size: '',
      image: '',
      quantity: 0,
      lowThreshold: 0,
      createdAt: 1234,
      updatedAt: 1234
    }
  ]);
  assert.equal('barcode' in view.data.items[0], false);
  assert.deepEqual(view.data.movements, []);
});
