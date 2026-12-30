import test from 'node:test';
import assert from 'node:assert/strict';
import { OATS_BARCODE, CORN_BARCODE, RICE_BARCODE, OATS_KEY, CORN_KEY, RICE_KEY, ALICE, BOB } from './helpers/twoAuthorSync.ts';
import {
  fixedRandom,
  unwrap,
  byId,
  queued,
  cachedDomainRecords,
  assertConverged,
  createWorld,
  flushMember,
  pullMember,
  syncAll
} from './helpers/twoAuthorSync.ts';
import { createSharedPantryRepository } from '../src/lib/repository/sharedPantryRepository.ts';
import { Outbox } from '../src/lib/sync/outbox.ts';

test('two authors adding stock offline converge by folding every positive movement', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });

  // Both independently add the same barcode before either has synced.
  unwrap(
    await alice.repo.createItem(
      { name: 'Oats', barcode: OATS_BARCODE, brand: 'AliceCo' },
      2,
      'scan'
    )
  );
  unwrap(
    await bob.repo.createItem(
      { name: 'Oats', barcode: OATS_BARCODE, brand: 'BobCo' },
      3,
      'scan'
    )
  );
  assert.equal(byId((await alice.repo.load()).items, OATS_KEY).quantity, 2);
  assert.equal(byId((await bob.repo.load()).items, OATS_KEY).quantity, 3);

  alice.setNow(2_000);
  bob.setNow(2_000);
  unwrap(await alice.repo.adjustItem(OATS_KEY, 4, 'scan'));
  unwrap(await bob.repo.adjustItem(OATS_KEY, 1, 'scan'));

  await syncAll([alice, bob]);
  const view = await assertConverged(alice, bob);
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 10, '2 + 3 + 4 + 1 all folded');
  assert.equal(view.data.items.length, 1);
  assert.equal(
    view.data.movements.filter((movement) => movement.itemId === OATS_KEY).length,
    4
  );
});

test('concurrent negative uses both clamp at zero and never produce negative stock', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  unwrap(
    await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 3, 'scan')
  );
  await syncAll([alice, bob]);

  alice.setNow(2_000);
  bob.setNow(2_000);
  unwrap(await alice.repo.adjustItem(OATS_KEY, -5, 'scan'));
  unwrap(await bob.repo.adjustItem(OATS_KEY, -5, 'scan'));

  await syncAll([alice, bob]);
  const view = await assertConverged(alice, bob);
  const oats = byId(view.data.items, OATS_KEY);
  assert.equal(oats.quantity, 0);
  const movements = view.data.movements.filter((movement) => movement.itemId === OATS_KEY);
  assert.equal(movements.length, 3, 'create movement plus both uses');
  assert.ok(
    movements.every((movement) => movement.quantityAfter >= 0),
    'no folded quantity ever goes below zero'
  );
  assert.equal(
    movements.reduce((sum, movement) => sum + movement.delta, 0),
    0,
    'effective clamped deltas sum to the final quantity'
  );
  assert.deepEqual(
    movements
      .filter((movement) => movement.timestamp === 2_000)
      .map((movement) => movement.delta)
      .sort((a, b) => a - b),
    [-3, 0],
    'first use clamps 3 to 0; second use has zero effective delta'
  );
});

test('mixed operation and sync arrival orders converge to identical PantryData', async () => {
  async function runWorld(order: 'alice-first' | 'bob-first') {
    const { alice, bob } = await createWorld({
      now: 10_000,
      randomBytes: [3, 4]
    });
    unwrap(
      await alice.repo.createItem(
        { name: 'Oats', barcode: OATS_BARCODE, brand: 'BaseCo' },
        5,
        'scan'
      )
    );
    unwrap(await alice.repo.createItem({ name: 'Corn', barcode: CORN_BARCODE }, 1, 'scan'));
    await syncAll([alice, bob]);

    alice.setNow(20_000);
    bob.setNow(20_000);
    unwrap(await alice.repo.adjustItem(OATS_KEY, -3, 'scan'));
    unwrap(await bob.repo.adjustItem(OATS_KEY, 2, 'scan'));
    unwrap(await alice.repo.updateItem(OATS_KEY, { name: 'My Oats' }));
    unwrap(await bob.repo.updateItem(OATS_KEY, { brand: 'BobCo' }));
    unwrap(await alice.repo.setShoppingPick(OATS_KEY, true));
    unwrap(await bob.repo.setShoppingPick(CORN_KEY, true));

    if (order === 'alice-first') {
      await flushMember(alice);
      await pullMember(bob);
      await flushMember(bob);
      await pullMember(alice);
      await pullMember(bob);
    } else {
      await flushMember(bob);
      await pullMember(alice);
      await flushMember(alice);
      await pullMember(bob);
      await pullMember(alice);
    }

    // A final round in opposite pull order must be a convergent no-op.
    await pullMember(bob);
    await pullMember(alice);
    const aliceView = await assertConverged(alice, bob);
    return { aliceView, bobView: await bob.repo.loadView() };
  }

  const aliceFirst = await runWorld('alice-first');
  const bobFirst = await runWorld('bob-first');
  assert.deepEqual(
    aliceFirst.aliceView.data,
    aliceFirst.bobView.data,
    'alice-first world converges'
  );
  assert.deepEqual(
    bobFirst.aliceView.data,
    bobFirst.bobView.data,
    'bob-first world converges'
  );
  assert.deepEqual(
    aliceFirst.aliceView.data,
    bobFirst.aliceView.data,
    'final PantryData is independent of arrival order'
  );
  assert.deepEqual(
    aliceFirst.aliceView.selectedShoppingIds,
    bobFirst.aliceView.selectedShoppingIds
  );
  const oats = byId(aliceFirst.aliceView.data.items, OATS_KEY);
  assert.equal(oats.quantity, 4, '5 - 3 + 2 converges');
  assert.equal(oats.name, 'My Oats');
  assert.equal(oats.brand, 'BobCo');
});

test('exact undo reverses the referenced original movement across authors', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  const created = unwrap(
    await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 4, 'scan')
  );
  const original = created.movement;
  assert.ok(original);
  await syncAll([alice, bob]);

  bob.setNow(2_000);
  const use = unwrap(await bob.repo.adjustItem(OATS_KEY, -1, 'scan'));
  assert.ok(use);
  await syncAll([alice, bob]);
  assert.equal(byId((await alice.repo.load()).items, OATS_KEY).quantity, 3);

  // A different member undoes Alice's original movement by its authored id.
  bob.setNow(3_000);
  assert.equal(unwrap(await bob.repo.undoMovement(original!.id)), true);
  await syncAll([alice, bob]);

  const view = await assertConverged(alice, bob);
  assert.equal(
    byId(view.data.items, OATS_KEY).quantity,
    0,
    'reversing +4 after a -1 use clamps at zero instead of creating stock'
  );
  const originalView = view.data.movements.find((movement) => movement.id === original!.id);
  assert.equal(originalView?.undone, true);
  const undoView = view.data.movements.find(
    (movement) => movement.source === 'undo' && movement.undoOf === original!.id
  );
  assert.ok(undoView);
  assert.equal(undoView?.delta, -3, 'undo view reports its effective clamped reversal');

  const records = await cachedDomainRecords(bob);
  const undoWire = records.movements.find((movement) => movement.source === 'undo');
  assert.ok(undoWire);
  assert.equal(undoWire?.delta, 0, 'stored undo references the target rather than a blind opposite delta');
  assert.deepEqual(undoWire?.undoOf, {
    authorDid: ALICE,
    recordKey: original!.id.slice(ALICE.length + 1)
  });
  assert.equal(undoWire?.authorDid, BOB);
});

test('undo of a no-effect movement adds no stock after later additions', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  const created = unwrap(await alice.repo.createItem({ name: 'Empty jar' }, 0));
  const emptyId = created.item.id;
  assert.equal(byId((await alice.repo.load()).items, emptyId).quantity, 0);
  await syncAll([alice, bob]);

  bob.setNow(2_000);
  const noEffect = unwrap(await bob.repo.adjustItem(emptyId, -2, 'scan'));
  assert.ok(noEffect);
  assert.equal(noEffect?.delta, 0, 'clamped movement had no effect');
  assert.equal(byId((await bob.repo.load()).items, emptyId).quantity, 0);

  alice.setNow(3_000);
  unwrap(await alice.repo.adjustItem(emptyId, 2, 'scan'));
  await syncAll([alice, bob]);
  assert.equal(byId((await alice.repo.load()).items, emptyId).quantity, 2);

  bob.setNow(4_000);
  assert.equal(unwrap(await bob.repo.undoMovement(noEffect!.id)), true);
  await syncAll([alice, bob]);

  const view = await assertConverged(alice, bob);
  assert.equal(
    byId(view.data.items, emptyId).quantity,
    2,
    'undoing a zero-effect movement cannot create stock'
  );
  const undoView = view.data.movements.find(
    (movement) => movement.source === 'undo' && movement.undoOf === noEffect!.id
  );
  assert.ok(undoView);
  assert.equal(undoView?.delta, 0, 'no-effect undo has zero effective delta');
  const records = await cachedDomainRecords(bob);
  const rawUndo = records.movements.find((movement) => movement.source === 'undo');
  assert.equal(rawUndo?.delta, 0);
  assert.deepEqual(rawUndo?.undoOf, {
    authorDid: BOB,
    recordKey: noEffect!.id.slice(BOB.length + 1)
  });
});

test('Put away batch replay across sync and reload is idempotent for both authors', async () => {
  const { server, alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  const batchId = 'batch-convergence-1';
  const queue = [
    queued({ key: OATS_BARCODE, barcode: OATS_BARCODE, name: 'Oats', count: 3 }),
    queued({ key: CORN_BARCODE, barcode: CORN_BARCODE, name: 'Corn', count: 2 })
  ];
  const first = unwrap(await alice.repo.applyScanQueue(queue, batchId));
  assert.equal(first.applied, true);
  assert.deepEqual(first, { applied: true, unitsAdded: 5, createdItems: 2, updatedItems: 0 });

  await syncAll([alice, bob]);
  let view = await assertConverged(alice, bob);
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 3);
  assert.equal(byId(view.data.items, CORN_KEY).quantity, 2);
  assert.equal(
    view.data.movements.filter((movement) => movement.batchId === batchId).length,
    2
  );

  alice.setNow(2_000);
  const replay = unwrap(await alice.repo.applyScanQueue(queue, batchId));
  assert.deepEqual(replay, { applied: false, unitsAdded: 0, createdItems: 0, updatedItems: 0 });

  const reloaded = createSharedPantryRepository({
    store: alice.store,
    scope: alice.scope,
    now: alice.now,
    random: fixedRandom(1)
  });
  assert.equal(await reloaded.isBatchCommitted(batchId), true);
  const reloadReplay = unwrap(await reloaded.applyScanQueue(queue, batchId));
  assert.deepEqual(reloadReplay, { applied: false, unitsAdded: 0, createdItems: 0, updatedItems: 0 });

  // Flush/pull again, including repeated pulls, never duplicates the batch.
  await syncAll([alice, bob]);
  await pullMember(bob);
  await pullMember(alice);
  view = await assertConverged(alice, bob);
  assert.equal(byId(view.data.items, OATS_KEY).quantity, 3);
  assert.equal(byId(view.data.items, CORN_KEY).quantity, 2);
  for (const member of [alice, bob]) {
    const records = await cachedDomainRecords(member);
    assert.equal(
      records.movements.filter((movement) => movement.batchId === batchId).length,
      2,
      'one appended movement per item in the batch'
    );
  }
  assert.equal((await new Outbox({ store: alice.store, now: alice.now }).list(alice.scope)).length, 0);
  assert.ok(server.getTransport);
});

test('metadata ties break by author while a typed name survives later lookup enrichment', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  unwrap(
    await alice.repo.createItem(
      { name: 'Oats', barcode: OATS_BARCODE, brand: 'BaseCo', size: '500g' },
      1,
      'scan'
    )
  );
  await syncAll([alice, bob]);

  // Concurrent offline metadata edits at the exact same timestamp: Alice types
  // a name while Bob edits brand/size on his own per-author metadata record.
  alice.setNow(5_000);
  bob.setNow(5_000);
  unwrap(await alice.repo.updateItem(OATS_KEY, { name: 'My Oats' }));
  unwrap(await bob.repo.updateItem(OATS_KEY, { brand: 'BobBrand', size: '1kg' }));

  await syncAll([alice, bob]);
  let view = await assertConverged(alice, bob);
  let oats = byId(view.data.items, OATS_KEY);
  assert.equal(oats.name, 'My Oats', 'typed name survives the metadata tie');
  assert.equal(oats.brand, 'BobBrand', 'tie goes to lexicographically greater author DID');
  assert.equal(oats.size, '1kg');

  let records = await cachedDomainRecords(bob);
  const bobTieItem = records.metadata.find(
    (record) => record.authorDid === BOB && record.itemKey === OATS_KEY
  );
  const aliceTieItem = records.metadata.find(
    (record) => record.authorDid === ALICE && record.itemKey === OATS_KEY
  );
  assert.equal(bobTieItem?.updatedAt, 5_000);
  assert.equal(bobTieItem?.nameEdited, false);
  assert.equal(bobTieItem?.name, 'Oats');
  assert.equal(aliceTieItem?.updatedAt, 5_000);
  assert.equal(aliceTieItem?.nameEdited, true);
  assert.equal(aliceTieItem?.name, 'My Oats');

  // Bob later restocks with lookup-style name: typed name must still win.
  bob.setNow(6_000);
  unwrap(
    await bob.repo.applyScanQueue(
      [
        queued({
          key: OATS_BARCODE,
          barcode: OATS_BARCODE,
          name: 'Lookup Oats 2',
          count: 1
        })
      ],
      'batch-lookup-name'
    )
  );
  await syncAll([alice, bob]);
  view = await assertConverged(alice, bob);
  oats = byId(view.data.items, OATS_KEY);
  assert.equal(oats.name, 'My Oats', 'typed name is preserved over later non-edited metadata');
  assert.equal(oats.quantity, 2);

  records = await cachedDomainRecords(bob);
  const bobLatestItem = records.metadata.find(
    (record) => record.authorDid === BOB && record.itemKey === OATS_KEY
  );
  assert.equal(bobLatestItem?.updatedAt, 6_000);
  assert.equal(bobLatestItem?.nameEdited, true);
  assert.equal(bobLatestItem?.name, 'My Oats');
});

test('shopping picks merge explicit selections and resolve conflicts deterministically', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  unwrap(await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 0));
  unwrap(await alice.repo.createItem({ name: 'Corn', barcode: CORN_BARCODE }, 0));
  unwrap(await alice.repo.createItem({ name: 'Rice', barcode: RICE_BARCODE }, 0));
  await syncAll([alice, bob]);

  alice.setNow(2_000);
  bob.setNow(2_000);
  unwrap(await alice.repo.setShoppingPick(OATS_KEY, true));
  unwrap(await bob.repo.setShoppingPick(CORN_KEY, true));
  // Same timestamp conflict on Rice: Bob's higher DID wins with selected: false.
  unwrap(await alice.repo.setShoppingPick(RICE_KEY, true));
  unwrap(await bob.repo.setShoppingPick(RICE_KEY, false));

  await syncAll([alice, bob]);
  let view = await assertConverged(alice, bob);
  const expected = [CORN_KEY, OATS_KEY].sort();
  assert.deepEqual(view.selectedShoppingIds, expected);
  assert.deepEqual(await alice.shopping.load(), expected);
  assert.deepEqual(await bob.shopping.load(), expected);

  // A later selection from Alice beats Bob's earlier deselection.
  alice.setNow(3_000);
  unwrap(await alice.repo.setShoppingPick(RICE_KEY, true));
  await syncAll([alice, bob]);
  view = await assertConverged(alice, bob);
  assert.deepEqual(view.selectedShoppingIds, [CORN_KEY, OATS_KEY, RICE_KEY].sort());

  // Bob deselects Oats; merge removes only that selection.
  bob.setNow(4_000);
  unwrap(await bob.repo.setShoppingPick(OATS_KEY, false));
  await syncAll([alice, bob]);
  view = await assertConverged(alice, bob);
  assert.deepEqual(view.selectedShoppingIds, [CORN_KEY, RICE_KEY].sort());
});

test('delete tombstone hides the item for both authors while preserving movement history', async () => {
  const { alice, bob } = await createWorld({ now: 1_000, randomBytes: [1, 2] });
  unwrap(await alice.repo.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'scan'));
  unwrap(await alice.repo.createItem({ name: 'Corn', barcode: CORN_BARCODE }, 1, 'scan'));
  unwrap(await alice.repo.setShoppingPick(OATS_KEY, true));
  unwrap(await alice.repo.setShoppingPick(CORN_KEY, true));
  await syncAll([alice, bob]);

  alice.setNow(2_000);
  assert.equal(unwrap(await alice.repo.deleteItem(OATS_KEY)), true);
  await syncAll([alice, bob]);

  const view = await assertConverged(alice, bob);
  assert.deepEqual(view.data.items.map((item) => item.id), [CORN_KEY]);
  assert.equal(
    view.data.movements.filter((movement) => movement.itemId === OATS_KEY).length,
    1,
    'movement history remains after tombstone hides the item'
  );
  assert.deepEqual(view.selectedShoppingIds, [CORN_KEY]);
  assert.equal(await alice.repo.findByBarcode(OATS_BARCODE), undefined);
  assert.equal(await bob.repo.findByBarcode(OATS_BARCODE), undefined);
  assert.equal(unwrap(await bob.repo.updateItem(OATS_KEY, { name: 'Hidden edit' })), null);
  for (const member of [alice, bob]) {
    const records = await cachedDomainRecords(member);
    const tombstone = records.metadata.find(
      (record) => record.authorDid === ALICE && record.itemKey === OATS_KEY
    );
    assert.equal(tombstone?.deleted, true);
    assert.equal(tombstone?.updatedAt, 2_000);
  }
});
