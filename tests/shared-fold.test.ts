import test from 'node:test';
import assert from 'node:assert/strict';
import { barcodeItemKey } from '../src/lib/shared/keys.ts';
import type { StockMovementRecord } from '../src/lib/shared/records.ts';
import {
  MAX_QUANTITY,
  MIN_QUANTITY,
  clampQuantity,
  compareMovementOrder,
  foldAllMovements,
  foldItemMovements
} from '../src/lib/shared/fold.ts';

const OATS_KEY = barcodeItemKey('4006381333931')!;
const CORN_KEY = barcodeItemKey('96385074')!;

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

test('clamp helper clamps to the pantry quantity range', () => {
  assert.equal(MIN_QUANTITY, 0);
  assert.equal(MAX_QUANTITY, 9999);
  assert.equal(clampQuantity(-5), 0);
  assert.equal(clampQuantity(0), 0);
  assert.equal(clampQuantity(42), 42);
  assert.equal(clampQuantity(9999), 9999);
  assert.equal(clampQuantity(10050), 9999);
  assert.equal(clampQuantity(Number.NaN), 0);
});

test('two authors concurrent positive and negative movements converge independent of input order', () => {
  const aliceAdds = movement('did:plc:alice', 'a1', { delta: 3, timestamp: 2000 });
  const bobUses = movement('did:plc:bob', 'b1', { delta: -1, timestamp: 2000, source: 'manual' });
  const bobAlsoUses = movement('did:plc:bob', 'b2', { delta: -3, timestamp: 2010 });

  const first = foldItemMovements([aliceAdds, bobUses, bobAlsoUses]);
  const second = foldItemMovements([bobAlsoUses, aliceAdds, bobUses]);

  assert.equal(first.quantity, 0);
  assert.equal(second.quantity, 0);
  assert.deepEqual(
    first.movements.map((entry) => [entry.movement.recordKey, entry.effectiveDelta]),
    [
      ['a1', 3],
      ['b1', -1],
      ['b2', -2]
    ]
  );
  assert.deepEqual(
    second.movements.map((entry) => [entry.movement.recordKey, entry.effectiveDelta]),
    first.movements.map((entry) => [entry.movement.recordKey, entry.effectiveDelta])
  );

  const independent = foldItemMovements([
    movement('did:plc:alice', 'a2', { delta: 4, timestamp: 1000 }),
    movement('did:plc:bob', 'b3', { delta: 5, timestamp: 1000 })
  ]);
  assert.equal(independent.quantity, 9, 'concurrent positive changes from both authors both apply');
});

test('fold clamps at zero and at 9999 while tracking effective deltas', () => {
  const floor = foldItemMovements([
    movement('did:plc:alice', 'm1', { delta: 2, timestamp: 1000 }),
    movement('did:plc:bob', 'm2', { delta: -5, timestamp: 2000 })
  ]);
  assert.equal(floor.quantity, 0);
  assert.deepEqual(
    floor.movements.map((entry) => entry.effectiveDelta),
    [2, -2]
  );

  const ceiling = foldItemMovements([
    movement('did:plc:alice', 'm1', { delta: 10_000, timestamp: 1000 }),
    movement('did:plc:bob', 'm2', { delta: -1, timestamp: 2000 })
  ]);
  assert.equal(ceiling.quantity, 9998);
  assert.deepEqual(
    ceiling.movements.map((entry) => entry.effectiveDelta),
    [9999, -1]
  );
  assert.deepEqual(
    ceiling.movements.map((entry) => entry.quantityAfter),
    [9999, 9998]
  );
});

test('exact undo reverses the effective partial delta, not the requested delta', () => {
  const add = movement('did:plc:alice', 'add', { delta: 2, timestamp: 1000 });
  const use = movement('did:plc:alice', 'use', { delta: -5, timestamp: 2000 });
  const undo = movement('did:plc:bob', 'undo', {
    delta: 5,
    timestamp: 3000,
    source: 'undo',
    undoOf: { authorDid: 'did:plc:alice', recordKey: 'use' }
  });

  const folded = foldItemMovements([add, use, undo]);
  assert.equal(folded.quantity, 2, 'undo restores stock to where the clamped use left it');
  assert.deepEqual(
    folded.movements.map((entry) => entry.effectiveDelta),
    [2, -2, 2]
  );
});

test('undoing a no-effect decrement stays a no-op and cannot create stock', () => {
  const use = movement('did:plc:alice', 'use', { delta: -3, timestamp: 1000 });
  const undo = movement('did:plc:alice', 'undo', {
    delta: 3,
    timestamp: 2000,
    source: 'undo',
    undoOf: { authorDid: 'did:plc:alice', recordKey: 'use' }
  });

  const folded = foldItemMovements([use, undo]);
  assert.equal(folded.quantity, 0);
  assert.deepEqual(
    folded.movements.map((entry) => entry.effectiveDelta),
    [0, 0]
  );
});

test('missing, later, and duplicate undo targets are deterministic no-ops', () => {
  const add = movement('did:plc:alice', 'add', { delta: 4, timestamp: 1000 });
  const use = movement('did:plc:bob', 'use', { delta: -1, timestamp: 2000 });

  const missing = foldItemMovements([
    add,
    movement('did:plc:alice', 'undo-missing', {
      delta: 1,
      timestamp: 3000,
      source: 'undo',
      undoOf: { authorDid: 'did:plc:alice', recordKey: 'nope' }
    })
  ]);
  assert.equal(missing.quantity, 4);

  const later = foldItemMovements([
    movement('did:plc:alice', 'undo-early', {
      delta: 1,
      timestamp: 500,
      source: 'undo',
      undoOf: { authorDid: 'did:plc:bob', recordKey: 'use' }
    }),
    add,
    use
  ]);
  assert.equal(later.quantity, 3, 'undo before its target sorts first and does nothing');
  assert.equal(later.movements[0].effectiveDelta, 0);
  assert.equal(later.movements[2].effectiveDelta, -1);

  const duplicateUndo = foldItemMovements([
    add,
    use,
    movement('did:plc:bob', 'undo-1', {
      delta: 1,
      timestamp: 3000,
      source: 'undo',
      undoOf: { authorDid: 'did:plc:bob', recordKey: 'use' }
    }),
    movement('did:plc:alice', 'undo-2', {
      delta: 1,
      timestamp: 4000,
      source: 'undo',
      undoOf: { authorDid: 'did:plc:bob', recordKey: 'use' }
    })
  ]);
  assert.equal(duplicateUndo.quantity, 4);
  assert.deepEqual(
    duplicateUndo.movements.map((entry) => entry.effectiveDelta),
    [4, -1, 1, 0]
  );
});

test('batch duplicates cannot change folded quantity; distinct items and authors survive', () => {
  const original = movement('did:plc:alice', 'batch-a1', {
    delta: 3,
    timestamp: 1000,
    batchId: 'batch-1'
  });
  const replay = movement('did:plc:alice', 'batch-a2', {
    delta: 3,
    timestamp: 1100,
    batchId: 'batch-1'
  });
  const otherItem = movement('did:plc:alice', 'batch-corn', {
    itemKey: CORN_KEY,
    itemName: 'Corn',
    delta: 2,
    timestamp: 1050,
    batchId: 'batch-1'
  });
  const otherAuthorSameBatch = movement('did:plc:bob', 'batch-b1', {
    delta: 4,
    timestamp: 1200,
    batchId: 'batch-1'
  });

  const folded = foldItemMovements([original, replay, otherAuthorSameBatch]);
  assert.equal(folded.quantity, 7, 'only one movement per author/batch/item applies');
  assert.deepEqual(
    folded.movements.map((entry) => [entry.movement.recordKey, entry.effectiveDelta]),
    [
      ['batch-a1', 3],
      ['batch-a2', 0],
      ['batch-b1', 4]
    ]
  );

  const all = foldAllMovements([original, replay, otherItem, otherAuthorSameBatch]);
  assert.equal(all.get(OATS_KEY)?.quantity, 7);
  assert.equal(all.get(CORN_KEY)?.quantity, 2, 'same batch on another item key is not suppressed');
  assert.deepEqual([...all.keys()].sort(), [OATS_KEY, CORN_KEY].sort());
});

test('duplicate movement identities are folded once', () => {
  const add = movement('did:plc:alice', 'same-key', { delta: 3, timestamp: 1000 });
  const folded = foldItemMovements([add, { ...add }, { ...add }]);
  assert.equal(folded.quantity, 3);
  assert.equal(folded.movements.length, 1);
});

test('fold order tie-breaks by timestamp, then author DID, then record key', () => {
  const a = movement('did:plc:alice', 'a', { delta: 5, timestamp: 1000 });
  const b = movement('did:plc:alice', 'b', { delta: -10, timestamp: 1000 });
  assert.ok(compareMovementOrder(a, b) < 0, 'record key breaks author tie');

  const sameTime = foldItemMovements([b, a]);
  assert.equal(sameTime.quantity, 0);
  assert.deepEqual(
    sameTime.movements.map((entry) => [entry.movement.recordKey, entry.effectiveDelta]),
    [
      ['a', 5],
      ['b', -5]
    ]
  );

  const alice = movement('did:plc:alice', 'z', { delta: -3, timestamp: 1000 });
  const bob = movement('did:plc:bob', 'a', { delta: 10, timestamp: 1000 });
  assert.ok(compareMovementOrder(alice, bob) < 0, 'author DID breaks timestamp tie');
  const authorTie = foldItemMovements([bob, alice]);
  assert.equal(authorTie.quantity, 10, 'alice -3 clamps at zero before bob +10 applies');
  assert.deepEqual(
    authorTie.movements.map((entry) => [entry.movement.authorDid, entry.effectiveDelta]),
    [
      ['did:plc:alice', 0],
      ['did:plc:bob', 10]
    ]
  );

  const earlier = movement('did:plc:zoe', 'a', { delta: 6, timestamp: 900 });
  const later = movement('did:plc:alice', 'z', { delta: -6, timestamp: 1000 });
  assert.ok(compareMovementOrder(earlier, later) < 0, 'timestamp outranks author');
  const timeOrder = foldItemMovements([later, earlier]);
  assert.equal(timeOrder.quantity, 0);
});

test('fold is independent of input permutation across many records', () => {
  const records = [
    movement('did:plc:alice', 'm1', { delta: 5, timestamp: 1000 }),
    movement('did:plc:bob', 'm2', { delta: -2, timestamp: 1000, source: 'manual' }),
    movement('did:plc:bob', 'm3', { delta: 1, timestamp: 1000, batchId: 'batch-9' }),
    movement('did:plc:bob', 'm4', { delta: 1, timestamp: 1500, batchId: 'batch-9' }),
    movement('did:plc:alice', 'm5', {
      delta: 2,
      timestamp: 2000,
      source: 'undo',
      undoOf: { authorDid: 'did:plc:bob', recordKey: 'm2' }
    })
  ];
  const expected = foldItemMovements(records);
  const reversed = foldItemMovements([...records].reverse());
  const shuffled = foldItemMovements([records[3], records[0], records[4], records[1], records[2]]);
  assert.deepEqual(reversed, expected);
  assert.deepEqual(shuffled, expected);
  assert.equal(expected.quantity, 6);
});

test('foldItemMovements rejects mixed item keys and empty input yields zero', () => {
  assert.deepEqual(foldItemMovements([]), { quantity: 0, movements: [] });
  assert.throws(
    () =>
      foldItemMovements([
        movement('did:plc:alice', 'a', { delta: 1 }),
        movement('did:plc:alice', 'b', { itemKey: CORN_KEY, delta: 1 })
      ]),
    /different item keys/
  );
});
