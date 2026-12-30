import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import {
  assertItemKey,
  assertRecordKey,
  barcodeItemKey,
  createManualItemKey,
  isBarcodeItemKey,
  isItemKey,
  isManualItemKey,
  isValidRecordKey
} from '../src/lib/shared/keys.ts';
import type { ItemKey } from '../src/lib/shared/keys.ts';
import {
  PANTRY_COLLECTIONS,
  PANTRY_NSIDS,
  PANTRY_RECORD_COLLECTIONS,
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID,
  PANTRY_SHOPPING_PICK_NSID,
  PANTRY_SPACE_NSID,
  movementRef,
  sameMovementRef
} from '../src/lib/shared/records.ts';
import type { ItemMetadataRecord, StockMovementRecord } from '../src/lib/shared/records.ts';
import {
  compareMetadataLWW,
  isMetadataDeleted,
  mergeAllItemMetadata,
  mergeItemMetadata,
  selectLatestMetadata
} from '../src/lib/shared/metadata.ts';

const OATS_KEY = barcodeItemKey('4006381333931')!;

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
    image: 'https://example.test/oats.jpg',
    barcode: '4006381333931',
    lowThreshold: 1,
    nameEdited: false,
    updatedAt: 1000,
    authorDid,
    recordKey,
    ...patch
  };
}

test('NSID and collection constants use the accepted lexicon authority', () => {
  assert.equal(PANTRY_SPACE_NSID, 'xyz.grrrck.pantry.space');
  assert.equal(PANTRY_ITEM_NSID, 'xyz.grrrck.pantry.item');
  assert.equal(PANTRY_MOVEMENT_NSID, 'xyz.grrrck.pantry.movement');
  assert.equal(PANTRY_SHOPPING_PICK_NSID, 'xyz.grrrck.pantry.shoppingPick');
  assert.deepEqual(PANTRY_NSIDS, {
    space: PANTRY_SPACE_NSID,
    item: PANTRY_ITEM_NSID,
    movement: PANTRY_MOVEMENT_NSID,
    shoppingPick: PANTRY_SHOPPING_PICK_NSID
  });
  assert.deepEqual(PANTRY_RECORD_COLLECTIONS, {
    item: PANTRY_ITEM_NSID,
    movement: PANTRY_MOVEMENT_NSID,
    shoppingPick: PANTRY_SHOPPING_PICK_NSID
  });
  assert.deepEqual(PANTRY_COLLECTIONS, PANTRY_RECORD_COLLECTIONS);
  assert.equal(
    (Object.values(PANTRY_RECORD_COLLECTIONS) as string[]).includes(PANTRY_SPACE_NSID),
    false,
    'space is a type declaration, not a record collection'
  );
});

test('barcoded item keys normalize barcodes and reject invalid or unsafe values', () => {
  assert.equal(barcodeItemKey('4006381333931'), 'bc-4006381333931');
  assert.equal(barcodeItemKey(' 400-6381-333931 '), 'bc-4006381333931');
  assert.equal(barcodeItemKey('0036000291452'), 'bc-036000291452', 'EAN-13 leading zero normalizes to UPC-A');
  assert.equal(barcodeItemKey('96385074'), 'bc-96385074');

  for (const raw of ['', 'abcdef', '4006381333932', '96385075', '12345', '12345678901234567890']) {
    assert.equal(barcodeItemKey(raw), null, `rejects barcode ${JSON.stringify(raw)}`);
  }

  assert.equal(isBarcodeItemKey('bc-4006381333931'), true);
  assert.equal(isBarcodeItemKey('bc-036000291452'), true);
  assert.equal(isBarcodeItemKey('bc-0036000291452'), false, 'non-normalized leading zero is rejected');
  assert.equal(isBarcodeItemKey('bc-4006381333932'), false, 'bad check digit is rejected');
  assert.equal(isBarcodeItemKey('bc-4006381333931/x'), false);
  assert.equal(isBarcodeItemKey('bc-'), false);
  assert.equal(isBarcodeItemKey('manual-01ARZ3NDEKTSV4RRFFQ69G5FAV'), false);
  assert.equal(isBarcodeItemKey(4006381333931 as unknown), false);
});

test('manual item keys are unique, time-sortable ULIDs and validation rejects invalid keys', () => {
  const randomA = Uint8Array.from({ length: 10 }, () => 0);
  const randomB = Uint8Array.from({ length: 10 }, () => 0xff);
  const first = createManualItemKey(1_700_000_000_000, randomA);
  const second = createManualItemKey(1_700_000_000_000, randomB);
  const later = createManualItemKey(1_700_000_001_000, randomA);

  assert.match(first, /^manual-[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  assert.notEqual(first, second, 'different random bits yield distinct keys');
  assert.ok(first < second, 'same timestamp sorts by randomness');
  assert.ok(second < later, 'later timestamp sorts after earlier keys');
  assert.equal(isManualItemKey(first), true);
  assert.equal(isItemKey(first), true);
  assert.equal(isBarcodeItemKey(first), false);

  const generated = new Set<string>();
  for (let i = 0; i < 200; i++) generated.add(createManualItemKey());
  assert.equal(generated.size, 200, 'production generation produces unique keys');

  for (const bad of [
    'manual-',
    'manual-01ARZ3NDEKTSV4RRFFQ69G5FAV'.toLowerCase(),
    'manual-01ARZ3NDEKTSV4RRFFQ69G5FA', // too short
    'manual-01ARZ3NDEKTSV4RRFFQ69G5FAVV', // too long
    'manual-01ARZ3NDEKTSV4RRFFQ69G5FAI', // I is not Crockford base32
    'manual-81ARZ3NDEKTSV4RRFFQ69G5FAV', // timestamp overflow > 48 bits
    'manual-../01ARZ3NDEKTSV4RRFFQ69G5FAV',
    'manual-01ARZ3NDEKTSV4RRFFQ69G5FAV/x',
    '__proto__',
    '',
    null,
    42
  ]) {
    assert.equal(isManualItemKey(bad), false, `rejects manual key ${JSON.stringify(bad)}`);
    assert.equal(isItemKey(bad), false, `rejects item key ${JSON.stringify(bad)}`);
  }

  assert.throws(() => assertItemKey('bc-4006381333931/x'), /Invalid item key/);
  assert.doesNotThrow(() => assertItemKey(first));
});

test('record key validation rejects path and prototype-pollution keys', () => {
  assert.equal(isValidRecordKey('3l4k5m6n7o8p9'), true);
  assert.equal(isValidRecordKey('batch-01ARZ3NDEKTSV4RRFFQ69G5FAV'), true);
  assert.equal(isValidRecordKey('a'), true);
  assert.equal(isValidRecordKey(''), false);
  assert.equal(isValidRecordKey('a/b'), false);
  assert.equal(isValidRecordKey('.'), false);
  assert.equal(isValidRecordKey('..'), false);
  assert.equal(isValidRecordKey('has space'), false);
  assert.equal(isValidRecordKey('x'.repeat(513)), false);
  assert.equal(isValidRecordKey('__proto__'), false);
  assert.equal(isValidRecordKey('constructor'), false);
  assert.equal(isValidRecordKey(123), false);
  assert.throws(() => assertRecordKey('../escape'), /Invalid record key/);
  assert.doesNotThrow(() => assertRecordKey('3l4k5m6n7o8p9'));
});

test('movement refs identify a movement by author DID and record key', () => {
  const movement: StockMovementRecord = {
    itemKey: OATS_KEY,
    itemName: 'Oats',
    delta: -1,
    timestamp: 2000,
    source: 'undo',
    undoOf: { authorDid: 'did:plc:alice', recordKey: 'mov-1' },
    authorDid: 'did:plc:bob',
    recordKey: 'mov-2'
  };
  const ref = movementRef(movement);
  assert.deepEqual(ref, { authorDid: 'did:plc:bob', recordKey: 'mov-2' });
  assert.equal(sameMovementRef(ref, movement.undoOf!), false);
  assert.equal(sameMovementRef(ref, { authorDid: 'did:plc:bob', recordKey: 'mov-2' }), true);
  assert.equal(sameMovementRef(ref, { authorDid: 'did:plc:alice', recordKey: 'mov-2' }), false);
});

test('metadata LWW picks latest timestamp, then author DID, then record key', () => {
  const older = metadataRecord('did:plc:zoe', 'k9', { updatedAt: 1000, name: 'Old' });
  const newer = metadataRecord('did:plc:alice', 'k1', { updatedAt: 2000, name: 'New' });
  assert.ok(compareMetadataLWW(newer, older) > 0);
  assert.ok(compareMetadataLWW(older, newer) < 0);
  assert.equal(mergeItemMetadata([older, newer])?.name, 'New');

  const alice = metadataRecord('did:plc:alice', 'k9', { updatedAt: 2000, name: 'Alice' });
  const bob = metadataRecord('did:plc:bob', 'k1', { updatedAt: 2000, name: 'Bob' });
  assert.ok(compareMetadataLWW(bob, alice) > 0, 'greater author DID breaks timestamp tie');
  assert.equal(mergeItemMetadata([alice, bob])?.name, 'Bob');
  assert.equal(mergeItemMetadata([bob, alice])?.name, 'Bob', 'input order does not matter');

  const bobK1 = metadataRecord('did:plc:bob', 'k1', { updatedAt: 2000, name: 'K1' });
  const bobK2 = metadataRecord('did:plc:bob', 'k2', { updatedAt: 2000, name: 'K2' });
  assert.ok(compareMetadataLWW(bobK2, bobK1) > 0, 'greater record key breaks author tie');
  assert.equal(selectLatestMetadata([bobK1, bobK2])?.name, 'K2');
  assert.equal(mergeItemMetadata([bobK2, bobK1])?.name, 'K2');
});

test('user-typed name survives later lookup enrichment from another author', () => {
  const typed = metadataRecord('did:plc:alice', 'k1', {
    name: 'My porridge oats',
    nameEdited: true,
    updatedAt: 1000
  });
  const enriched = metadataRecord('did:plc:bob', 'k2', {
    name: 'Acme Rolled Oats',
    brand: 'Acme Foods',
    size: '1kg',
    nameEdited: false,
    updatedAt: 2000
  });
  const merged = mergeItemMetadata([enriched, typed]);
  assert.ok(merged);
  assert.equal(merged.name, 'My porridge oats');
  assert.equal(merged.nameEdited, true);
  assert.equal(merged.brand, 'Acme Foods', 'other metadata still comes from latest writer');
  assert.equal(merged.size, '1kg');
  assert.equal(merged.updatedAt, 2000);
  assert.equal(merged.authorDid, 'did:plc:bob');
  assert.equal(merged.recordKey, 'k2');

  const newerTyped = metadataRecord('did:plc:bob', 'k3', {
    name: 'Bob’s oats',
    nameEdited: true,
    updatedAt: 3000
  });
  assert.equal(mergeItemMetadata([typed, newerTyped])?.name, 'Bob’s oats', 'latest typed name wins over older typed name');

  const lookupOnly = metadataRecord('did:plc:alice', 'k4', {
    name: 'Plain Oats',
    nameEdited: false,
    updatedAt: 4000
  });
  assert.equal(mergeItemMetadata([lookupOnly, newerTyped])?.name, 'Bob’s oats');
  assert.equal(mergeItemMetadata([lookupOnly])?.name, 'Plain Oats');
});

test('delete tombstone hides the item until a newer non-deleted record revives it', () => {
  const alive = metadataRecord('did:plc:alice', 'k1', { updatedAt: 1000, name: 'Oats' });
  const tombstone = metadataRecord('did:plc:bob', 'k2', { updatedAt: 2000, deleted: true, name: 'Oats' });

  assert.equal(isMetadataDeleted([alive, tombstone]), true);
  assert.equal(mergeItemMetadata([alive, tombstone]), null);
  assert.equal(mergeItemMetadata([tombstone, alive]), null, 'order does not matter');

  const revived = metadataRecord('did:plc:alice', 'k3', { updatedAt: 3000, name: 'Oats again' });
  assert.equal(isMetadataDeleted([alive, tombstone, revived]), false);
  assert.equal(mergeItemMetadata([alive, tombstone, revived])?.name, 'Oats again');

  assert.equal(mergeItemMetadata([]), null);
  assert.equal(isMetadataDeleted([]), false);
});

test('mergeAllItemMetadata groups by logical key and omits tombstoned items', () => {
  const otherKey = barcodeItemKey('96385074')!;
  const oats = metadataRecord('did:plc:alice', 'k1', { name: 'Oats' });
  const oatsDeleted = metadataRecord('did:plc:bob', 'k2', { updatedAt: 5000, deleted: true });
  const corn = metadataRecord('did:plc:alice', 'k3', { itemKey: otherKey, name: 'Corn', updatedAt: 1500 });
  const cornOlder = metadataRecord('did:plc:bob', 'k4', { itemKey: otherKey, name: 'Old corn', updatedAt: 1400 });

  const merged = mergeAllItemMetadata([oatsDeleted, corn, oats, cornOlder]);
  assert.deepEqual([...merged.keys()], [otherKey]);
  assert.equal(merged.get(otherKey)?.name, 'Corn');

  assert.throws(
    () => mergeItemMetadata([oats, corn]),
    /different item keys/,
    'mixing logical keys in one merge is rejected'
  );

  const keys: ItemKey[] = [OATS_KEY, otherKey];
  assert.equal(new Set(keys).size, 2);
});

test('shared modules stay pure with no browser, Svelte, or atproto imports', () => {
  const dir = new URL('../src/lib/shared/', import.meta.url);
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
  assert.ok(files.length >= 3);
  for (const file of files) {
    const source = readFileSync(new URL(file, dir), 'utf8');
    for (const match of source.matchAll(/(?:^|\n)\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      assert.match(specifier, /^\.{1,2}\//, `${file} imports only relative pure modules, found ${specifier}`);
      assert.doesNotMatch(specifier, /svelte|atproto/i, `${file} imports no Svelte or atproto code`);
    }
    assert.doesNotMatch(source, /\b(?:window|document|localStorage)\b/, `${file} has no browser globals`);
  }
});
