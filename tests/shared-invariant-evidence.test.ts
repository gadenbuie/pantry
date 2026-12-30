import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  OATS_BARCODE,
  OATS_KEY,
  ALICE,
  queued,
  unwrap,
  byId,
  createWorld,
  syncAll,
  pullMember,
  assertConverged,
  cachedDomainRecords,
  assertViewQuantitiesDeriveFromMovements
} from './helpers/twoAuthorSync.ts';
import {
  PANTRY_MOVEMENT_NSID
} from '../src/lib/shared/records.ts';
import { foldItemMovements } from '../src/lib/shared/fold.ts';
import {
  parseCachedSpaceRecord
} from '../src/lib/repository/sharedPantryRepository.ts';
import { cachePrefix } from '../src/lib/sync/namespaces.ts';

test('shared-stock invariant: quantity folds per-author movements in deterministic timestamp, author DID, record key order', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  unwrap(await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'scan'));
  await syncAll([alice, bob]);

  bob.setNow(2_500);
  unwrap(await bob.repo.adjustItem(OATS_KEY, 1, 'scan'));
  alice.setNow(3_000);
  bob.setNow(3_000);
  // Same timestamp: Alice's -5 folds before Bob's +3 because did:plc:alice < did:plc:bob.
  unwrap(await alice.repo.adjustItem(OATS_KEY, -5, 'scan'));
  unwrap(await bob.repo.adjustItem(OATS_KEY, 3, 'scan'));

  await syncAll([alice, bob]);
  const view = await assertConverged(alice, bob);
  const oats = byId(view.data.items, OATS_KEY);
  // 2 (t=1000 Alice) + 1 (t=2500 Bob) = 3; -5 clamps to 0 at t=3000 Alice; +3 => 3.
  // Reversing the same-timestamp author order would instead yield 1.
  assert.equal(oats.quantity, 3);
  const movements = view.data.movements
    .filter((movement) => movement.itemId === OATS_KEY)
    .slice()
    .sort((a, b) => a.timestamp - b.timestamp || (a.id < b.id ? -1 : 1));
  assert.deepEqual(
    movements.map((movement) => ({
      timestamp: movement.timestamp,
      sourceAuthor: movement.id.slice(0, movement.id.indexOf('/')),
      delta: movement.delta,
      quantityAfter: movement.quantityAfter
    })),
    [
      { timestamp: 1_000, sourceAuthor: ALICE, delta: 2, quantityAfter: 2 },
      { timestamp: 2_500, sourceAuthor: bob.did, delta: 1, quantityAfter: 3 },
      { timestamp: 3_000, sourceAuthor: ALICE, delta: -3, quantityAfter: 0 },
      { timestamp: 3_000, sourceAuthor: bob.did, delta: 3, quantityAfter: 3 }
    ]
  );
});

test('shared-stock invariant: same-author same-timestamp movements fold by ascending record key', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  unwrap(await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 0));
  await syncAll([alice, bob]);

  // Same author, same injected clock: only the record key separates them.
  alice.setNow(2_000);
  const add = unwrap(await alice.repo.adjustItem(OATS_KEY, 4, 'scan'));
  const use = unwrap(await alice.repo.adjustItem(OATS_KEY, -2, 'scan'));
  assert.ok(add);
  assert.ok(use);
  const addKey = add.id.slice(ALICE.length + 1);
  const useKey = use.id.slice(ALICE.length + 1);
  assert.notEqual(addKey, useKey);
  assert.ok(addKey < useKey, 'second movement has the greater record key');

  await syncAll([alice, bob]);
  const view = await assertConverged(alice, bob);
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 2);

  const records = await cachedDomainRecords(alice);
  const movements = records.movements.filter((movement) => movement.itemKey === OATS_KEY);
  assert.deepEqual(
    movements.map((movement) => [movement.recordKey, movement.delta]).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    ),
    [
      [addKey, 4],
      [useKey, -2]
    ]
  );
  const expectedFold = [
    { recordKey: addKey, delta: 4, quantityAfter: 4 },
    { recordKey: useKey, delta: -2, quantityAfter: 2 }
  ];
  const viewOrder = view.data.movements
    .filter((movement) => movement.itemId === OATS_KEY)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((movement) => ({
      recordKey: movement.id.slice(ALICE.length + 1),
      delta: movement.delta,
      quantityAfter: movement.quantityAfter
    }));
  assert.deepEqual(viewOrder, expectedFold);

  // Reversing input order must not change the fold, so a missing or reversed
  // record-key tie-break cannot pass just because the cache listed keys sorted.
  const reversed = foldItemMovements(movements.slice().reverse());
  assert.equal(reversed.quantity, 2);
  assert.deepEqual(
    reversed.movements.map(({ movement, effectiveDelta, quantityAfter }) => ({
      recordKey: movement.recordKey,
      effectiveDelta,
      quantityAfter
    })),
    [
      { recordKey: addKey, effectiveDelta: 4, quantityAfter: 4 },
      { recordKey: useKey, effectiveDelta: -2, quantityAfter: 2 }
    ]
  );
});

test('shared-stock invariant: concurrent positive and negative offline changes converge instead of last-writer-wins overwrite', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  unwrap(await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 5, 'scan'));
  await syncAll([alice, bob]);

  // Both are offline: Alice adds 4 while Bob uses 2 at the same time.
  alice.setNow(2_000);
  bob.setNow(2_000);
  unwrap(await alice.repo.adjustItem(OATS_KEY, 4, 'scan'));
  unwrap(await bob.repo.adjustItem(OATS_KEY, -2, 'scan'));

  await syncAll([alice, bob]);
  const view = await assertConverged(alice, bob);
  assert.equal(
    byId(view.data.items, OATS_KEY).quantity,
    7,
    'both movements fold (5 + 4 - 2), not one author replacing the other quantity'
  );
  assert.notEqual(byId(view.data.items, OATS_KEY).quantity, 5 + 4, 'not last-writer-wins');
  assert.notEqual(byId(view.data.items, OATS_KEY).quantity, 5 - 2, 'not last-writer-wins');
});

test('shared-stock invariant: two-author concurrent uses clamp at zero deterministically', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  unwrap(await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'scan'));
  await syncAll([alice, bob]);

  alice.setNow(2_000);
  bob.setNow(2_000);
  unwrap(await alice.repo.adjustItem(OATS_KEY, -5, 'scan'));
  unwrap(await bob.repo.adjustItem(OATS_KEY, -5, 'scan'));

  await syncAll([alice, bob]);
  const view = await assertConverged(alice, bob);
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 0);
  const useMovements = view.data.movements.filter(
    (movement) => movement.itemId === OATS_KEY && movement.timestamp === 2_000
  );
  assert.deepEqual(
    useMovements.map((movement) => movement.delta).sort((a, b) => a - b),
    [-2, 0],
    'first use absorbs the full 2; the second use clamps at zero with zero effect'
  );
  assert.ok(view.data.movements.every((movement) => movement.quantityAfter >= 0));
});

test('shared-stock invariant: Put away batch idempotency prevents replay from changing folded quantity', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  unwrap(await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'scan'));
  await syncAll([alice, bob]);

  const batchId = 'invariant-batch-1';
  const queue = [queued({ key: OATS_BARCODE, barcode: OATS_BARCODE, name: 'Oats', count: 3 })];
  alice.setNow(2_000);
  bob.setNow(2_000);
  const first = unwrap(await alice.repo.applyScanQueue(queue, batchId));
  assert.equal(first.applied, true);
  unwrap(await bob.repo.adjustItem(OATS_KEY, -1, 'scan'));
  await syncAll([alice, bob]);
  assert.equal(byId((await alice.repo.load()).items, OATS_KEY).quantity, 4);

  alice.setNow(3_000);
  const replay = unwrap(await alice.repo.applyScanQueue(queue, batchId));
  assert.equal(replay.applied, false);
  assert.equal(replay.unitsAdded, 0);
  await syncAll([alice, bob]);
  await pullMember(alice);
  await pullMember(bob);

  const view = await assertConverged(alice, bob);
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 4, 'replaying the batch did not add stock again');
  const batchMovements = view.data.movements.filter((movement) => movement.batchId === batchId);
  assert.equal(batchMovements.length, 1, 'one movement record survives replay for both authors');
});

test('shared-stock invariant: exact undo reverses the specific movement it references', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  const created = unwrap(
    await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 4, 'scan')
  );
  const original = created.movement;
  assert.ok(original);
  await syncAll([alice, bob]);

  bob.setNow(2_000);
  const extra = unwrap(await bob.repo.adjustItem(OATS_KEY, 2, 'scan'));
  assert.ok(extra);
  await syncAll([alice, bob]);
  assert.equal(byId((await alice.repo.load()).items, OATS_KEY).quantity, 6);

  bob.setNow(3_000);
  assert.equal(unwrap(await bob.repo.undoMovement(original!.id)), true);
  await syncAll([alice, bob]);

  const view = await assertConverged(alice, bob);
  assert.equal(
    byId(view.data.items, OATS_KEY).quantity,
    2,
    'undo cancels the referenced +4 movement, leaving the unrelated +2'
  );
  assert.equal(
    view.data.movements.find((movement) => movement.id === original!.id)?.undone,
    true
  );
  assert.equal(
    view.data.movements.find((movement) => movement.id === extra!.id)?.undone,
    undefined,
    'the other movement is untouched'
  );
  const undoRecord = view.data.movements.find(
    (movement) => movement.source === 'undo' && movement.undoOf === original!.id
  );
  assert.ok(undoRecord);
  assert.equal(undoRecord?.delta, -4, 'undo effective delta reverses the original +4');

  const records = await cachedDomainRecords(bob);
  const rawUndo = records.movements.find((movement) => movement.source === 'undo');
  assert.equal(rawUndo?.delta, 0, 'raw undo stores undoOf and delta 0, not a blind opposite');
  assert.deepEqual(rawUndo?.undoOf, {
    authorDid: ALICE,
    recordKey: original!.id.slice(ALICE.length + 1)
  });
});

test('shared-stock invariant: undoing a movement with no effect cannot create stock', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  const created = unwrap(await alice.repo.createItem({ name: 'Empty jar' }, 0));
  const emptyId = created.item.id;
  await syncAll([alice, bob]);

  bob.setNow(2_000);
  const noEffect = unwrap(await bob.repo.adjustItem(emptyId, -3, 'scan'));
  assert.ok(noEffect);
  assert.equal(noEffect?.delta, 0, 'use at zero had no effective delta');
  alice.setNow(3_000);
  unwrap(await alice.repo.adjustItem(emptyId, 4, 'scan'));
  await syncAll([alice, bob]);
  assert.equal(byId((await alice.repo.load()).items, emptyId).quantity, 4);

  bob.setNow(4_000);
  assert.equal(unwrap(await bob.repo.undoMovement(noEffect!.id)), true);
  await syncAll([alice, bob]);

  const view = await assertConverged(alice, bob);
  assert.equal(
    byId(view.data.items, emptyId).quantity,
    4,
    'undoing the no-effect movement leaves later stock untouched and creates none'
  );
  const undoView = view.data.movements.find(
    (movement) => movement.source === 'undo' && movement.undoOf === noEffect!.id
  );
  assert.equal(undoView?.delta, 0);
});

test('shipped sync path check: shared repository derives quantity from movement records, never from cached quantity or metadata', async () => {
  const viewSource = readFileSync(
    new URL('../src/lib/shared/view.ts', import.meta.url),
    'utf8'
  );
  assert.match(viewSource, /foldAllMovements\(movementList\)/, 'shared view folds movement records');
  const repositorySource = readFileSync(
    new URL('../src/lib/repository/sharedPantryRepository.ts', import.meta.url),
    'utf8'
  );
  assert.match(repositorySource, /buildSharedPantryView/, 'shared repository builds the fold view');
  assert.doesNotMatch(
    repositorySource,
    /localPantryRepository\.ts/,
    'shared repository does not use the local mutable-quantity repository'
  );

  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  const created = unwrap(
    await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 3, 'scan')
  );
  assert.ok(created.movement);
  await syncAll([alice, bob]);
  bob.setNow(2_000);
  unwrap(await bob.repo.adjustItem(OATS_KEY, -1, 'scan'));
  await syncAll([alice, bob]);

  const view = await assertConverged(alice, bob);
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 2);
  for (const member of [alice, bob]) {
    const records = await cachedDomainRecords(member);
    assertViewQuantitiesDeriveFromMovements(view, records, member.did);
    assert.equal(
      records.metadata.some((record) => 'quantity' in (record as unknown as Record<string, unknown>)),
      false,
      'metadata records carry no quantity'
    );
  }

  // Remove movement cache entries on one device; the item metadata remains,
  // yet the shipped repository fold now reports quantity 0 until pull restores
  // the movement records. That proves quantity is derived, not stored.
  const movementKeys: string[] = [];
  for (const key of await alice.store.listKeys(cachePrefix(alice.scope))) {
    const raw = await alice.store.get(key);
    if (!raw) continue;
    const parsed = parseCachedSpaceRecord(JSON.parse(raw));
    if (parsed?.collection === PANTRY_MOVEMENT_NSID) movementKeys.push(key);
  }
  assert.equal(movementKeys.length, 2);
  for (const key of movementKeys) await alice.store.delete(key);

  const withoutMovements = await alice.repo.refresh();
  assert.deepEqual(
    withoutMovements.data.items.map((item) => item.id),
    [OATS_KEY],
    'metadata still defines the visible item'
  );
  assert.equal(
    byId(withoutMovements.data.items, OATS_KEY).quantity,
    0,
    'without movement records the fold derives quantity 0'
  );
  assert.equal(withoutMovements.data.movements.length, 0);

  await pullMember(alice);
  const restored = await assertConverged(alice, bob);
  assert.equal(byId(restored.data.items, OATS_KEY).quantity, 2, 'pull restores movement history and derived quantity');
});
