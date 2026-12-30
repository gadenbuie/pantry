import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_BRAND_LENGTH,
  MAX_IMAGE_LENGTH,
  MAX_LOW_THRESHOLD,
  MAX_NAME_LENGTH,
  MAX_SIZE_LENGTH,
  MAX_TIMESTAMP,
  WireRecordError,
  assertRecordKey,
  assertTid,
  domainToWire,
  isValidRecordKey,
  isValidTid,
  itemMetadataToWire,
  movementToWire,
  shoppingPickToWire,
  tryWireToDomain,
  tryWireToItemMetadata,
  tryWireToMovement,
  tryWireToShoppingPick,
  wireToDomain,
  wireToItemMetadata,
  wireToMovement,
  wireToShoppingPick
} from '../src/lib/atproto/records.ts';
import type {
  DomainRecord,
  WireItemRecord,
  WireMovementRecord,
  WireShoppingPickRecord
} from '../src/lib/atproto/records.ts';
import { barcodeItemKey } from '../src/lib/shared/keys.ts';
import type { ItemKey } from '../src/lib/shared/keys.ts';
import {
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID,
  PANTRY_SHOPPING_PICK_NSID
} from '../src/lib/shared/records.ts';
import type {
  ItemMetadataRecord,
  ShoppingPickRecord,
  StockMovementRecord
} from '../src/lib/shared/records.ts';

const OATS_KEY = barcodeItemKey('4006381333931')!;
const CORN_KEY = barcodeItemKey('96385074')!;
const MANUAL_KEY = 'manual-01ARZ3NDEKTSV4RRFFQ69G5FAV' as ItemKey;
const TID_A = '3jzfcijpj2z2a';
const TID_B = '3jzfcijpj2z2b';
const ALICE = { authorDid: 'did:plc:alice', recordKey: TID_A };
const BOB = { authorDid: 'did:plc:bob', recordKey: TID_B };

function itemRecord(patch: Partial<ItemMetadataRecord> = {}): ItemMetadataRecord {
  return {
    itemKey: OATS_KEY,
    name: 'Rolled Oats',
    brand: 'Acme',
    size: '500g',
    image: 'https://example.test/oats.jpg',
    barcode: '4006381333931',
    lowThreshold: 1,
    nameEdited: true,
    updatedAt: 1_700_000_000_000,
    ...ALICE,
    ...patch
  };
}

function movementRecord(patch: Partial<StockMovementRecord> = {}): StockMovementRecord {
  return {
    itemKey: OATS_KEY,
    itemName: 'Rolled Oats',
    delta: 3,
    timestamp: 1_700_000_000_000,
    source: 'scan',
    batchId: 'batch-01ARZ3NDEKTSV4RRFFQ69G5FAV',
    ...ALICE,
    ...patch
  };
}

function pickRecord(patch: Partial<ShoppingPickRecord> = {}): ShoppingPickRecord {
  return {
    itemKey: OATS_KEY,
    selected: true,
    timestamp: 1_700_000_000_000,
    ...BOB,
    ...patch
  };
}

test('item metadata round-trips through Lexicon-shaped wire record with optional fields preserved', () => {
  const domain = itemRecord({ deleted: true });
  const wire = itemMetadataToWire(domain);
  assert.equal(wire.$type, PANTRY_ITEM_NSID);
  assert.equal(wire.$type, 'xyz.grrrck.pantry.item');
  assert.equal('authorDid' in wire, false, 'wire payload omits repository coordinates');
  assert.equal('recordKey' in wire, false);
  assert.deepEqual(wire, {
    $type: PANTRY_ITEM_NSID,
    itemKey: OATS_KEY,
    name: 'Rolled Oats',
    brand: 'Acme',
    size: '500g',
    image: 'https://example.test/oats.jpg',
    barcode: '4006381333931',
    lowThreshold: 1,
    nameEdited: true,
    deleted: true,
    updatedAt: 1_700_000_000_000
  });

  assert.deepEqual(wireToItemMetadata(wire, ALICE), domain);
  assert.deepEqual(wireToDomain(wire, ALICE), domain);
  assert.deepEqual(domainToWire(domain), wire);
  assert.deepEqual(tryWireToItemMetadata(wire, ALICE), domain);

  const withoutOptionals = itemRecord();
  delete withoutOptionals.barcode;
  const minimalWire = domainToWire(withoutOptionals);
  assert.equal('barcode' in minimalWire, false);
  assert.equal('deleted' in minimalWire, false);
  assert.deepEqual(wireToDomain(minimalWire, ALICE), withoutOptionals);

  const manualItem = itemRecord({
    itemKey: MANUAL_KEY,
    name: 'Market tomatoes',
    image: '',
    ...{ ...ALICE, recordKey: 'manual-01ARZ3NDEKTSV4RRFFQ69G5FAV' }
  });
  delete manualItem.barcode;
  const manualDomain = wireToDomain(domainToWire(manualItem), {
    authorDid: ALICE.authorDid,
    recordKey: 'manual-01ARZ3NDEKTSV4RRFFQ69G5FAV'
  });
  assert.equal(manualDomain.itemKey, MANUAL_KEY);
  assert.equal('barcode' in manualDomain, false);
});

test('wire item records tolerate omitted optional fields and ignore unknown fields', () => {
  const minimalWire = { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY };
  const parsed = wireToItemMetadata(minimalWire, ALICE);
  assert.deepEqual(parsed, {
    itemKey: OATS_KEY,
    name: '',
    brand: '',
    size: '',
    image: '',
    lowThreshold: 0,
    nameEdited: false,
    updatedAt: 0,
    authorDid: ALICE.authorDid,
    recordKey: ALICE.recordKey
  });
  assert.equal('barcode' in parsed, false);
  assert.equal('deleted' in parsed, false);

  const withFutureFields = {
    $type: PANTRY_ITEM_NSID,
    itemKey: CORN_KEY,
    name: 'Corn',
    // Future optional fields and unrelated repository metadata must not crash reads.
    futureField: { nested: [1, 2, 3] },
    notes: 'added by a later lexicon version',
    authorDid: 'did:plc:mallory',
    recordKey: 'ignored-wire-coordinate',
    $schema: 'https://example.test/future'
  };
  const corn = wireToItemMetadata(withFutureFields, BOB);
  assert.equal(corn.itemKey, CORN_KEY);
  assert.equal(corn.name, 'Corn');
  assert.equal(corn.authorDid, BOB.authorDid);
  assert.equal(corn.recordKey, BOB.recordKey);
  assert.equal('futureField' in corn, false);
  assert.equal('notes' in corn, false);
  assert.equal('$schema' in corn, false);

  const futureMovement = {
    $type: PANTRY_MOVEMENT_NSID,
    itemKey: OATS_KEY,
    itemName: 'Oats',
    delta: 1,
    timestamp: 5,
    source: 'manual',
    futureField: true
  };
  const movement = wireToMovement(futureMovement, ALICE);
  assert.equal(movement.delta, 1);
  assert.equal('futureField' in movement, false);

  const futurePick = {
    $type: PANTRY_SHOPPING_PICK_NSID,
    itemKey: OATS_KEY,
    selected: true,
    timestamp: 5,
    futureField: true
  };
  const pick = wireToShoppingPick(futurePick, BOB);
  assert.equal(pick.selected, true);
  assert.equal('futureField' in pick, false);
});

test('movement round-trip preserves source, batchId, and exact undo reference', () => {
  const undo = movementRecord({
    delta: -3,
    source: 'undo',
    timestamp: 1_700_000_000_500,
    recordKey: TID_B,
    authorDid: BOB.authorDid,
    undoOf: { authorDid: ALICE.authorDid, recordKey: TID_A }
  });
  const wire = movementToWire(undo);
  assert.equal(wire.$type, PANTRY_MOVEMENT_NSID);
  assert.equal(wire.$type, 'xyz.grrrck.pantry.movement');
  assert.equal('authorDid' in wire, false);
  assert.equal('recordKey' in wire, false);
  assert.deepEqual(wire, {
    $type: PANTRY_MOVEMENT_NSID,
    itemKey: OATS_KEY,
    itemName: 'Rolled Oats',
    delta: -3,
    timestamp: 1_700_000_000_500,
    source: 'undo',
    batchId: 'batch-01ARZ3NDEKTSV4RRFFQ69G5FAV',
    undoOf: { authorDid: ALICE.authorDid, recordKey: TID_A }
  });
  assert.deepEqual(wireToMovement(wire, BOB), undo);
  assert.deepEqual(wireToDomain(wire, BOB), undo);
  assert.deepEqual(domainToWire(undo), wire);
  assert.deepEqual(tryWireToMovement(wire, BOB), undo);

  const plain = movementRecord({ source: 'manual', delta: -1, ...BOB });
  delete plain.batchId;
  const plainWire = domainToWire(plain);
  assert.equal('batchId' in plainWire, false);
  assert.equal('undoOf' in plainWire, false);
  const parsed = wireToMovement(plainWire, BOB);
  assert.equal('batchId' in parsed, false);
  assert.equal('undoOf' in parsed, false);
  assert.deepEqual(parsed, plain);
});

test('shopping pick round-trip preserves selected boolean and timestamp without auto-picks', () => {
  const selected = pickRecord({ itemKey: MANUAL_KEY, selected: true });
  const deselected = pickRecord({
    itemKey: CORN_KEY,
    selected: false,
    timestamp: 1_700_000_001_000
  });

  for (const domain of [selected, deselected]) {
    const wire = shoppingPickToWire(domain);
    assert.equal(wire.$type, PANTRY_SHOPPING_PICK_NSID);
    assert.equal(wire.$type, 'xyz.grrrck.pantry.shoppingPick');
    assert.equal('authorDid' in wire, false);
    assert.equal('recordKey' in wire, false);
    assert.deepEqual(wireToShoppingPick(wire, BOB), domain);
    assert.deepEqual(wireToDomain(wire, BOB), domain);
    assert.deepEqual(domainToWire(domain), wire);
    assert.deepEqual(tryWireToShoppingPick(wire, BOB), domain);
  }
});

test('malformed records are rejected by throwing mappers and skipped by try helpers', () => {
  const badWires: unknown[] = [
    null,
    'not a record',
    [],
    {},
    { itemKey: OATS_KEY },
    { $type: 'xyz.grrrck.pantry.unknown', itemKey: OATS_KEY },
    { $type: PANTRY_ITEM_NSID },
    { $type: PANTRY_ITEM_NSID, itemKey: 'not-an-item-key' },
    { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY, name: 42 },
    { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY, lowThreshold: '2' },
    { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY, lowThreshold: Number.NaN },
    { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY, nameEdited: 'yes' },
    { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY, deleted: 1 },
    { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY, updatedAt: Number.POSITIVE_INFINITY },
    { $type: PANTRY_MOVEMENT_NSID, itemKey: OATS_KEY, itemName: 'Oats', delta: 1, timestamp: 1 },
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: 'Oats',
      delta: 1,
      timestamp: 1,
      source: 'other'
    },
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: 'Oats',
      delta: '1',
      timestamp: 1,
      source: 'scan'
    },
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: 'Oats',
      delta: 1,
      timestamp: '1',
      source: 'scan'
    },
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: 12,
      delta: 1,
      timestamp: 1,
      source: 'scan'
    },
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: 'bc-123',
      itemName: 'Oats',
      delta: 1,
      timestamp: 1,
      source: 'scan'
    },
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: 'Oats',
      delta: 1,
      timestamp: 1,
      source: 'scan',
      batchId: 99
    },
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: 'Oats',
      delta: 1,
      timestamp: 1,
      source: 'undo',
      undoOf: 'not an object'
    },
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: 'Oats',
      delta: 1,
      timestamp: 1,
      source: 'undo',
      undoOf: { authorDid: ALICE.authorDid }
    },
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: 'Oats',
      delta: 1,
      timestamp: 1,
      source: 'undo',
      undoOf: { authorDid: 'alice', recordKey: TID_A }
    },
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: 'Oats',
      delta: 1,
      timestamp: 1,
      source: 'undo',
      undoOf: { authorDid: ALICE.authorDid, recordKey: '../escape' }
    },
    { $type: PANTRY_SHOPPING_PICK_NSID, itemKey: OATS_KEY, selected: true },
    { $type: PANTRY_SHOPPING_PICK_NSID, itemKey: OATS_KEY, selected: 'true', timestamp: 1 },
    { $type: PANTRY_SHOPPING_PICK_NSID, itemKey: 'bc-123', selected: true, timestamp: 1 }
  ];

  for (const wire of badWires) {
    assert.throws(
      () => wireToDomain(wire, ALICE),
      WireRecordError,
      `rejects ${JSON.stringify(wire)}`
    );
    assert.equal(tryWireToDomain(wire, ALICE), null);
  }

  // Malformed coordinates are rejected as well.
  const validItemWire = { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY, name: 'Oats' };
  assert.throws(
    () => wireToItemMetadata(validItemWire, { authorDid: 'alice', recordKey: 'k1' }),
    WireRecordError
  );
  assert.throws(
    () => wireToItemMetadata(validItemWire, { authorDid: ALICE.authorDid, recordKey: '../escape' }),
    WireRecordError
  );
  assert.throws(
    () => wireToItemMetadata(validItemWire, { authorDid: ALICE.authorDid, recordKey: '__proto__' }),
    WireRecordError
  );

  // Movement lexicon keys are TIDs; item and pick records allow any valid rkey.
  const validMovementWire = {
    $type: PANTRY_MOVEMENT_NSID,
    itemKey: OATS_KEY,
    itemName: 'Oats',
    delta: 1,
    timestamp: 1,
    source: 'scan'
  };
  assert.throws(
    () => wireToMovement(validMovementWire, { authorDid: ALICE.authorDid, recordKey: 'mov-1' }),
    WireRecordError
  );
  assert.equal(tryWireToMovement(validMovementWire, { authorDid: ALICE.authorDid, recordKey: 'mov-1' }), null);
  const itemWithAnyKey = wireToItemMetadata(validItemWire, {
    authorDid: ALICE.authorDid,
    recordKey: 'custom-rkey_1'
  });
  assert.equal(itemWithAnyKey.recordKey, 'custom-rkey_1');
  const pickWithAnyKey = wireToShoppingPick(
    { $type: PANTRY_SHOPPING_PICK_NSID, itemKey: OATS_KEY, selected: true, timestamp: 1 },
    { authorDid: BOB.authorDid, recordKey: 'custom-rkey_2' }
  );
  assert.equal(pickWithAnyKey.recordKey, 'custom-rkey_2');

  // A sync loop can skip malformed entries without aborting the rest of the batch.
  const entries: unknown[] = [
    { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY, name: 'Oats' },
    { $type: PANTRY_ITEM_NSID, itemKey: 'bad-key' },
    null,
    { $type: PANTRY_SHOPPING_PICK_NSID, itemKey: OATS_KEY, selected: false, timestamp: 2 }
  ];
  const mapped = entries
    .map((entry) => tryWireToDomain(entry, ALICE))
    .filter((entry): entry is DomainRecord => entry !== null);
  assert.equal(mapped.length, 2);
  assert.equal(mapped[0].itemKey, OATS_KEY);
  assert.equal('selected' in mapped[1] && mapped[1].selected, false);
});

test('names, images, barcodes, and batch ids are sanitized in both directions', () => {
  const dirtyItem = itemRecord({
    name: '  Rolled\u0000\nOats  ',
    brand: `  ${'b'.repeat(MAX_BRAND_LENGTH + 20)}  `,
    size: ` ${'s'.repeat(MAX_SIZE_LENGTH + 20)} `,
    image: ' https://example.test/oats.jpg ',
    barcode: ' 400-6381-333931 '
  });
  const wire = itemMetadataToWire(dirtyItem);
  assert.equal(wire.name, 'Rolled Oats');
  assert.equal(wire.brand?.length, MAX_BRAND_LENGTH);
  assert.equal(wire.size?.length, MAX_SIZE_LENGTH);
  assert.equal(wire.image, 'https://example.test/oats.jpg');
  assert.equal(wire.barcode, '4006381333931');

  const domain = wireToItemMetadata(
    {
      ...wire,
      name: ` ${'n'.repeat(MAX_NAME_LENGTH + 50)}\n`,
      brand: 'Ac\u0007me',
      size: ' 500g\t',
      image: 'javascript:alert(1)',
      barcode: 'not-a-barcode'
    },
    ALICE
  );
  assert.equal(domain.name.length, MAX_NAME_LENGTH);
  assert.equal(domain.brand, 'Ac me');
  assert.equal(domain.size, '500g');
  assert.equal(domain.image, '');
  assert.equal('barcode' in domain, false);

  for (const unsafeImage of [
    'data:image/png;base64,AAAA',
    'javascript:alert(1)',
    'ftp://example.test/a.jpg',
    '//example.test/a.jpg',
    'https://exa mple.test/a.jpg',
    `https://example.test/${'a'.repeat(MAX_IMAGE_LENGTH)}`
  ]) {
    const parsed = wireToItemMetadata(
      { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY, image: unsafeImage },
      ALICE
    );
    assert.equal(parsed.image, '', `rejects unsafe image ${unsafeImage.slice(0, 40)}`);
  }
  assert.equal(
    wireToItemMetadata(
      { $type: PANTRY_ITEM_NSID, itemKey: OATS_KEY, image: 'http://example.test/ok.png' },
      ALICE
    ).image,
    'http://example.test/ok.png'
  );

  const dirtyMovement = movementRecord({
    itemName: '  Use\u0000\nOats  ',
    batchId: `  ${'x'.repeat(120)}  `
  });
  const movementWire = movementToWire(dirtyMovement);
  assert.equal(movementWire.itemName, 'Use Oats');
  assert.equal(movementWire.batchId?.length, 80);
  assert.equal(movementWire.batchId, 'x'.repeat(80));

  const parsedMovement = wireToMovement(
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: `  ${'m'.repeat(MAX_NAME_LENGTH + 10)}  `,
      delta: 1,
      timestamp: 1,
      source: 'manual',
      batchId: '   '
    },
    ALICE
  );
  assert.equal(parsedMovement.itemName.length, MAX_NAME_LENGTH);
  assert.equal('batchId' in parsedMovement, false, 'blank batchId is omitted');
});

test('timestamps and numeric fields sanitize bounds, rounding, and invalid values', () => {
  const item = wireToItemMetadata(
    {
      $type: PANTRY_ITEM_NSID,
      itemKey: OATS_KEY,
      lowThreshold: -5,
      updatedAt: -20
    },
    ALICE
  );
  assert.equal(item.lowThreshold, 0);
  assert.equal(item.updatedAt, 0);

  const rounded = wireToItemMetadata(
    {
      $type: PANTRY_ITEM_NSID,
      itemKey: OATS_KEY,
      lowThreshold: 2.6,
      updatedAt: 1234.6
    },
    ALICE
  );
  assert.equal(rounded.lowThreshold, 3);
  assert.equal(rounded.updatedAt, 1235);

  const capped = wireToItemMetadata(
    {
      $type: PANTRY_ITEM_NSID,
      itemKey: OATS_KEY,
      lowThreshold: 5000,
      updatedAt: 1e20
    },
    ALICE
  );
  assert.equal(capped.lowThreshold, MAX_LOW_THRESHOLD);
  assert.equal(capped.updatedAt, MAX_TIMESTAMP);

  const movement = wireToMovement(
    {
      $type: PANTRY_MOVEMENT_NSID,
      itemKey: OATS_KEY,
      itemName: 'Oats',
      delta: -1.6,
      timestamp: -50,
      source: 'scan'
    },
    ALICE
  );
  assert.equal(movement.delta, -2);
  assert.equal(movement.timestamp, 0);

  const pick = wireToShoppingPick(
    {
      $type: PANTRY_SHOPPING_PICK_NSID,
      itemKey: OATS_KEY,
      selected: true,
      timestamp: 9999.5
    },
    BOB
  );
  assert.equal(pick.timestamp, 10000);

  // Domain-to-wire applies the same sanitization.
  const sanitizedWire = itemMetadataToWire(
    itemRecord({
      name: '  Oats  ',
      image: 'javascript:alert(1)',
      lowThreshold: -1,
      updatedAt: -1
    })
  );
  assert.equal(sanitizedWire.name, 'Oats');
  assert.equal(sanitizedWire.image, '');
  assert.equal(sanitizedWire.lowThreshold, 0);
  assert.equal(sanitizedWire.updatedAt, 0);
});

test('TID and record key helpers enforce atproto key rules', () => {
  assert.equal(isValidTid(TID_A), true);
  assert.equal(isValidTid('3jzfcijpj2z2b'), true);
  assert.doesNotThrow(() => assertTid(TID_A));

  for (const bad of [
    'mov-1',
    '3jzfcijpj2z2', // too short
    '3jzfcijpj2z2aa', // too long
    '3JZFCIJPJ2Z2A', // uppercase not allowed
    'zjzfcijpj2z2a', // z is not in the TID alphabet
    '3jzfcijpj2z2l', // l is allowed? ensure alphabet check below
    '',
    null,
    42
  ]) {
    if (bad === '3jzfcijpj2z2l') {
      assert.equal(isValidTid(bad), true, 'lowercase l is part of the TID alphabet');
      continue;
    }
    assert.equal(isValidTid(bad), false, `rejects ${JSON.stringify(bad)}`);
    assert.throws(() => assertTid(bad), WireRecordError);
  }

  assert.equal(isValidRecordKey('custom-rkey_1'), true);
  assert.equal(isValidRecordKey('../escape'), false);
  assert.doesNotThrow(() => assertRecordKey(TID_A));
  assert.throws(() => assertRecordKey('__proto__'), /Invalid record key/);
});

test('atproto mapper module stays pure with no SDK, network, or browser dependency', () => {
  const source = readFileSync(new URL('../src/lib/atproto/records.ts', import.meta.url), 'utf8');
  for (const match of source.matchAll(/(?:^|\n)\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/g)) {
    assert.match(
      match[1],
      /^\.{1,2}\//,
      `mapper imports only relative pure modules, found ${match[1]}`
    );
  }
  assert.doesNotMatch(source, /@atproto\//);
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.doesNotMatch(source, /\b(?:XMLHttpRequest|WebSocket|EventSource)\b/);
  assert.doesNotMatch(source, /\b(?:window|document|localStorage|sessionStorage|indexedDB)\b/);
});
