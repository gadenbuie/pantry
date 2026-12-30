import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { InMemoryKeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import { outboxKey, outboxPrefix, type SyncScope } from '../src/lib/sync/namespaces.ts';
import {
  DEFAULT_OUTBOX_BASE_DELAY_MS,
  DEFAULT_OUTBOX_MAX_DELAY_MS,
  Outbox,
  SingleFlight,
  compareOutboxEntries,
  computeRetryDelay,
  createSingleFlight,
  isOutboxEntryReady,
  isOutboxEntrySendable,
  isPantryCollection,
  type OutboxEntry
} from '../src/lib/sync/outbox.ts';
import { barcodeItemKey, isValidRecordKey } from '../src/lib/shared/keys.ts';
import { PANTRY_COLLECTIONS, PANTRY_SPACE_NSID } from '../src/lib/shared/records.ts';
import { isValidTid } from '../src/lib/atproto/records.ts';

const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
const SPACE_B = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/cabin';
const ALICE_DID = 'did:plc:alice';
const BOB_DID = 'did:plc:bob';

const aliceProd: SyncScope = { profile: 'prod', accountDid: ALICE_DID, spaceUri: SPACE_A };
const bobProd: SyncScope = { profile: 'prod', accountDid: BOB_DID, spaceUri: SPACE_A };
const aliceCabin: SyncScope = { profile: 'prod', accountDid: ALICE_DID, spaceUri: SPACE_B };
const OATS_KEY = barcodeItemKey('4006381333931')!;
const TID_A = '3jzfcijpj2z2a';
const TID_B = '3jzfcijpj2z2b';
const TID_C = '3jzfcijpj2z2c';
const TID_D = '3jzfcijpj2z2d';
const TID_E = '3jzfcijpj2z2e';
const TID_F = '3jzfcijpj2z2f';
const TID_G = '3jzfcijpj2z2g';

function movementRecord(timestamp = 1_700_000_000_000) {
  return {
    itemKey: OATS_KEY,
    itemName: 'Oats',
    delta: 2,
    timestamp,
    source: 'scan' as const
  };
}

function fixedRandom(byte = 1) {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

function requirePut(entry: OutboxEntry | undefined) {
  assert.ok(entry, 'expected entry');
  assert.equal(entry.operation, 'put');
  if (entry.operation !== 'put') assert.fail('expected put entry');
  return entry;
}

test('enqueue stores stable generated keys and payloads across reload and serialization', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 1_700_000_000_000;
  const outbox = new Outbox({ store, now: () => now, random: fixedRandom(7) });

  const record = movementRecord(now);
  const movement = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      record
    })
  );

  assert.equal(movement.status, 'pending');
  assert.equal(movement.attempts, 0);
  assert.equal(movement.enqueuedAt, now);
  assert.equal(movement.nextAttemptAt, now);
  assert.equal(movement.record.recordKey, undefined, 'generated key is stored on the entry coordinates');
  assert.equal(isValidRecordKey(movement.recordKey), true);
  assert.equal(isValidTid(movement.recordKey), true, 'movement keys are atproto TIDs');
  assert.match(movement.recordKey, /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/);
  assert.equal(movement.recordKey.length, 13);
  assert.equal(isValidRecordKey(movement.id), true);
  assert.equal(isValidTid(movement.id), true);
  assert.notEqual(movement.id, movement.recordKey, 'entry id and record key are distinct stable identifiers');

  const itemRecord = {
    itemKey: OATS_KEY,
    name: 'Oats',
    brand: 'Acme',
    size: '500g',
    image: '',
    barcode: '4006381333931',
    lowThreshold: 1,
    nameEdited: false,
    updatedAt: now,
    authorDid: ALICE_DID,
    recordKey: OATS_KEY
  };
  const item = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.item,
      record: itemRecord
    })
  );
  assert.equal(item.recordKey, OATS_KEY, 'metadata uses its stable logical record key');

  const explicit = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.shoppingPick,
      recordKey: OATS_KEY,
      record: { itemKey: OATS_KEY, selected: true, timestamp: now }
    })
  );
  assert.equal(explicit.recordKey, OATS_KEY);

  const deletion = await outbox.enqueue(aliceProd, {
    operation: 'delete',
    collection: PANTRY_COLLECTIONS.item,
    recordKey: OATS_KEY
  });
  assert.equal(deletion.operation, 'delete');
  assert.equal('record' in deletion, false);

  // Stored JSON is the durable source; mutating the caller's object or returned entry cannot drift it.
  record.delta = 999;
  (movement.record as { delta?: number }).delta = 998;
  const raw = JSON.parse((await store.get(outboxKey(aliceProd, movement.id)))!) as OutboxEntry;
  assert.equal(raw.operation, 'put');
  assert.equal(raw.recordKey, movement.recordKey);
  if (raw.operation === 'put') assert.equal((raw.record as { delta?: number }).delta, 2);
  assert.equal(raw.recordKey, movement.recordKey);

  const reloaded = new Outbox({ store, now: () => now + 5_000, random: fixedRandom(9) });
  const persisted = requirePut(await reloaded.get(aliceProd, movement.id));
  assert.equal(persisted.id, movement.id);
  assert.equal(persisted.recordKey, movement.recordKey);
  assert.deepEqual(persisted.record, raw.operation === 'put' ? raw.record : undefined);

  const all = await reloaded.list(aliceProd);
  assert.deepEqual(
    all.map((entry) => entry.id),
    [movement.id, item.id, explicit.id, deletion.id],
    'same-timestamp enqueues keep deterministic FIFO order'
  );
  assert.equal(all.find((entry) => entry.id === item.id)?.recordKey, OATS_KEY);
  assert.equal(all.find((entry) => entry.id === deletion.id)?.operation, 'delete');

  const ready = await reloaded.listReady(aliceProd, now + 5_000);
  assert.deepEqual(ready.map((entry) => entry.id), all.map((entry) => entry.id));
});

test('movement TIDs stay valid, monotonic, and unique across reloads and concurrent enqueues', async () => {
  const store = new InMemoryKeyValueStore();
  const now = 1_700_000_000_000;
  const options = { store, now: () => now, random: fixedRandom(7) };
  const outbox = new Outbox(options);
  const first = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      record: movementRecord(now)
    })
  );
  assert.equal(isValidTid(first.recordKey), true);
  assert.equal(isValidTid(first.id), true);
  assert.notEqual(first.id, first.recordKey);
  assert.ok(first.recordKey < first.id, 'issued TIDs increase in order');

  const reloaded = new Outbox({ ...options, random: fixedRandom(9) });
  const second = requirePut(
    await reloaded.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      record: movementRecord(now)
    })
  );
  assert.equal(isValidTid(second.recordKey), true);
  assert.ok(second.recordKey > first.id, 'reload with a fixed clock still issues a greater TID');
  assert.ok(second.id > second.recordKey);

  const concurrent = await Promise.all([
    reloaded.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      record: movementRecord(now)
    }),
    reloaded.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      record: movementRecord(now)
    })
  ]).then((entries) => entries.map(requirePut));
  const keys = [first.recordKey, second.recordKey, ...concurrent.map((entry) => entry.recordKey)];
  assert.equal(new Set(keys).size, keys.length, 'generated movement keys never repeat');
  for (const entry of concurrent) {
    assert.equal(isValidTid(entry.recordKey), true);
    assert.equal(isValidTid(entry.id), true);
    assert.ok(entry.recordKey > second.id);
  }
  assert.ok(concurrent[0].id < concurrent[1].id, 'concurrent enqueues serialize TID issuance');
});

test('outbox enforces collection-specific keys and derives item/pick keys', async () => {
  const store = new InMemoryKeyValueStore();
  const outbox = new Outbox({ store, now: () => 70_000, random: fixedRandom(4) });

  const pick = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.shoppingPick,
      record: { itemKey: OATS_KEY, selected: true, timestamp: 70_000 }
    })
  );
  assert.equal(pick.recordKey, OATS_KEY, 'shopping picks derive their record key from itemKey');
  const item = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.item,
      record: { itemKey: OATS_KEY, name: 'Oats', updatedAt: 70_000 }
    })
  );
  assert.equal(item.recordKey, OATS_KEY, 'item metadata derives its record key from itemKey');
  await assert.rejects(
    () =>
      outbox.enqueue(aliceProd, {
        operation: 'put',
        collection: PANTRY_COLLECTIONS.item,
        record: { name: 'Missing item key', updatedAt: 70_000 }
      }),
    /record key or itemKey/
  );

  for (const badKey of ['mov-1', '01ARZ3NDEKTSV4RRFFQ69G5FAV']) {
    await assert.rejects(
      () =>
        outbox.enqueue(aliceProd, {
          operation: 'put',
          collection: PANTRY_COLLECTIONS.movement,
          recordKey: badKey,
          record: movementRecord(70_000)
        }),
      /TID/
    );
    await assert.rejects(
      () =>
        outbox.enqueue(aliceProd, {
          operation: 'put',
          collection: PANTRY_COLLECTIONS.movement,
          record: { ...movementRecord(70_000), authorDid: ALICE_DID, recordKey: badKey }
        }),
      /TID/
    );
    await assert.rejects(
      () =>
        outbox.enqueue(aliceProd, {
          operation: 'delete',
          collection: PANTRY_COLLECTIONS.movement,
          recordKey: badKey
        }),
      /TID/
    );
  }

  const movement = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      recordKey: TID_A,
      record: movementRecord(70_000)
    })
  );
  assert.equal(movement.recordKey, TID_A);
  assert.equal(isValidTid(movement.recordKey), true);
  const deleted = await outbox.enqueue(aliceProd, {
    operation: 'delete',
    collection: PANTRY_COLLECTIONS.movement,
    recordKey: TID_B
  });
  assert.equal(deleted.recordKey, TID_B);

  await store.put(
    outboxKey(aliceProd, 'legacy-movement'),
    JSON.stringify({
      version: 1,
      id: 'legacy-movement',
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      recordKey: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      record: movementRecord(70_000),
      enqueuedAt: 70_000,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: 70_000
    })
  );
  const storedIds = (await outbox.list(aliceProd)).map((entry) => entry.id);
  assert.equal(storedIds.includes('legacy-movement'), false, 'stored movement entries need TID keys');
});

test('retrying a failed put reuses the same entry identity, record key, and record', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 5_000;
  const config = {
    store,
    now: () => now,
    random: fixedRandom(3),
    baseDelayMs: 100,
    maxDelayMs: 1_000,
    inFlightLeaseMs: 1_000,
    maxAttempts: 4
  };
  const outbox = new Outbox(config);
  const original = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      record: movementRecord(now)
    })
  );

  const inFlight = await outbox.markInFlight(aliceProd, original.id, now);
  assert.equal(inFlight.status, 'in_flight');
  assert.equal(inFlight.attempts, 1);
  assert.equal(inFlight.lastAttemptAt, now);
  assert.equal(inFlight.inFlightUntil, now + 1_000);
  assert.equal(inFlight.nextAttemptAt, undefined);
  assert.equal(inFlight.recordKey, original.recordKey);
  assert.equal((await outbox.listReady(aliceProd, now + 999)).length, 0, 'in-flight entry is not ready');

  const failed = await outbox.markFailed(aliceProd, original.id, new Error('network offline'), now + 10);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.lastError, 'network offline');
  assert.equal(failed.nextAttemptAt, now + 110);
  assert.equal(failed.inFlightUntil, undefined);
  assert.equal(failed.id, original.id);
  assert.equal(failed.recordKey, original.recordKey);
  assert.deepEqual(await outbox.list(aliceProd), [failed], 'failure leaves the item queued');

  assert.deepEqual(await outbox.listReady(aliceProd, failed.nextAttemptAt! - 1), []);
  const ready = await outbox.listReady(aliceProd, failed.nextAttemptAt!);
  assert.equal(ready.length, 1);
  assert.equal(ready[0].id, original.id);
  assert.equal(ready[0].recordKey, original.recordKey);
  assert.deepEqual(ready[0].operation === 'put' ? ready[0].record : undefined, original.record);

  // Reload between retry attempts, as if the app restarted.
  const reloaded = new Outbox({ ...config, now: () => failed.nextAttemptAt! });
  const retry = await reloaded.markInFlight(aliceProd, original.id, failed.nextAttemptAt!);
  assert.equal(retry.id, original.id);
  assert.equal(retry.recordKey, original.recordKey);
  assert.equal(retry.attempts, 2);
  assert.deepEqual(retry.operation === 'put' ? retry.record : undefined, original.record);
  assert.equal((await reloaded.list(aliceProd)).length, 1, 'retrying never duplicates the entry');

  await reloaded.markFailed(aliceProd, retry.id, 'offline again', failed.nextAttemptAt!);
  const readyAgain = await reloaded.listReady(aliceProd, failed.nextAttemptAt! + 200);
  assert.equal(readyAgain.length, 1);
  assert.equal(readyAgain[0].id, original.id);
  assert.equal(readyAgain[0].recordKey, original.recordKey);

  await reloaded.ack(aliceProd, original.id);
  assert.equal(await reloaded.get(aliceProd, original.id), undefined);
  assert.deepEqual(await reloaded.list(aliceProd), []);
});

test('listReady orders deterministically and isolates spaces, accounts, and profiles', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 1_000;
  const outbox = new Outbox({ store, now: () => now, random: fixedRandom(5) });

  const aliceFirst = await outbox.enqueue(aliceProd, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.movement,
    recordKey: TID_A,
    record: movementRecord(1)
  });

  now = 900;
  const aliceEarlier = await outbox.enqueue(aliceProd, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.movement,
    recordKey: TID_B,
    record: movementRecord(2)
  });
  const bobEntry = await outbox.enqueue(bobProd, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.movement,
    recordKey: TID_A,
    record: movementRecord(3)
  });
  const cabinEntry = await outbox.enqueue(aliceCabin, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.movement,
    recordKey: TID_A,
    record: movementRecord(4)
  });

  now = 1_000;
  const aliceSecond = await outbox.enqueue(aliceProd, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.movement,
    recordKey: TID_C,
    record: movementRecord(5)
  });

  assert.deepEqual(
    (await outbox.listReady(aliceProd, 2_000)).map((entry) => entry.id),
    [aliceEarlier.id, aliceFirst.id, aliceSecond.id],
    'ready order is enqueue time then stable id, independent of store key order or insertion clock jitter'
  );
  assert.deepEqual(
    (await outbox.listReady(bobProd, 2_000)).map((entry) => entry.id),
    [bobEntry.id],
    'alice and bob have independent outboxes even with the same record key'
  );
  assert.deepEqual(
    (await outbox.listReady(aliceCabin, 2_000)).map((entry) => entry.id),
    [cabinEntry.id],
    'different Spaces do not share outbox entries'
  );
  assert.equal((await outbox.list(aliceProd)).length, 3);
  assert.equal((await outbox.list(bobProd)).length, 1);

  // Acking one scope's entry leaves identical record keys in other scopes intact.
  await outbox.ack(aliceProd, aliceFirst.id);
  assert.equal(await outbox.get(aliceProd, aliceFirst.id), undefined);
  assert.equal((await outbox.get(bobProd, bobEntry.id))?.recordKey, TID_A);
  assert.equal((await outbox.get(aliceCabin, cabinEntry.id))?.recordKey, TID_A);

  const prod = await outbox.listReady(aliceProd, 2_000);
  assert.ok(prod.every((entry) => entry.id !== bobEntry.id && entry.id !== cabinEntry.id));
});

test('SingleFlight coalesces concurrent triggers and clears after settle or failure', async () => {
  const guard = createSingleFlight();
  assert.ok(guard instanceof SingleFlight);
  assert.equal(guard.isActive, false);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const first = guard.run(async () => {
    calls += 1;
    await gate;
    return 'flushed';
  });
  const second = guard.run(async () => {
    calls += 1;
    return 'should not run';
  });
  const third = guard.run(() => {
    calls += 1;
    return 'should not run either';
  });

  assert.equal(guard.isActive, true);
  assert.equal(calls, 0, 'task starts after the guard is marked active');
  release();
  assert.deepEqual(await Promise.all([first, second, third]), ['flushed', 'flushed', 'flushed']);
  assert.equal(calls, 1, 'concurrent triggers share one flush');
  assert.equal(guard.isActive, false);

  assert.equal(await guard.run(() => 'next'), 'next');
  assert.equal(guard.isActive, false);

  const rejected = guard.run(async () => {
    throw new Error('flush failed');
  });
  await assert.rejects(() => rejected, /flush failed/);
  await Promise.resolve();
  assert.equal(guard.isActive, false, 'rejection clears the guard');

  const syncThrown = guard.run(() => {
    throw new Error('sync failure');
  });
  await assert.rejects(() => syncThrown, /sync failure/);
  assert.equal(guard.isActive, false, 'synchronous throw clears the guard');

  // A flusher-style trigger using the guard never starts a second drain.
  const store = new InMemoryKeyValueStore();
  const outbox = new Outbox({ store, now: () => 10_000, random: fixedRandom(2) });
  await outbox.enqueue(aliceProd, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.item,
    recordKey: OATS_KEY,
    record: { itemKey: OATS_KEY, name: 'Oats', updatedAt: 1, authorDid: ALICE_DID, recordKey: OATS_KEY }
  });
  let drains = 0;
  let finishDrain!: () => void;
  const drainGate = new Promise<void>((resolve) => {
    finishDrain = resolve;
  });
  const drain = () =>
    guard.run(async () => {
      drains += 1;
      const ready = await outbox.listReady(aliceProd);
      await drainGate;
      for (const entry of ready) {
        await outbox.markInFlight(aliceProd, entry.id, 10_000);
        await outbox.ack(aliceProd, entry.id);
      }
      return ready.length;
    });
  const triggerA = drain();
  const triggerB = drain();
  finishDrain();
  assert.deepEqual(await Promise.all([triggerA, triggerB]), [1, 1]);
  assert.equal(drains, 1);
  assert.deepEqual(await outbox.list(aliceProd), []);
});

test('retry metadata is bounded exponential backoff and stops after maxAttempts', async () => {
  assert.equal(computeRetryDelay(1, { baseDelayMs: 100, maxDelayMs: 250 }), 100);
  assert.equal(computeRetryDelay(2, { baseDelayMs: 100, maxDelayMs: 250 }), 200);
  assert.equal(computeRetryDelay(3, { baseDelayMs: 100, maxDelayMs: 250 }), 250);
  assert.equal(computeRetryDelay(12, { baseDelayMs: 100, maxDelayMs: 250 }), 250);
  assert.equal(computeRetryDelay(1), DEFAULT_OUTBOX_BASE_DELAY_MS);
  assert.equal(computeRetryDelay(50), DEFAULT_OUTBOX_MAX_DELAY_MS);

  const store = new InMemoryKeyValueStore();
  let now = 20_000;
  const outbox = new Outbox({
    store,
    now: () => now,
    random: fixedRandom(4),
    baseDelayMs: 100,
    maxDelayMs: 250,
    inFlightLeaseMs: 500,
    maxAttempts: 3
  });
  const entry = await outbox.enqueue(aliceProd, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.movement,
    recordKey: TID_D,
    record: movementRecord(now)
  });

  const failures: Array<OutboxEntry> = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    await outbox.markInFlight(aliceProd, entry.id, now);
    const failed = await outbox.markFailed(aliceProd, entry.id, `failure ${attempt}`, now);
    failures.push(failed);
    if (attempt < 3) now = failed.nextAttemptAt!;
  }

  assert.deepEqual(
    failures.map((failed) => failed.attempts),
    [1, 2, 3]
  );
  assert.deepEqual(
    failures.slice(0, 2).map((failed) => failed.nextAttemptAt! - (failed.lastAttemptAt ?? 0)),
    [100, 200],
    'backoff doubles until the cap and stays bounded'
  );
  const exhausted = failures[2];
  assert.equal(exhausted.status, 'failed');
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.nextAttemptAt, undefined);
  assert.equal(exhausted.lastError, 'failure 3');
  assert.equal(isOutboxEntryReady(exhausted, Number.MAX_SAFE_INTEGER), false);
  assert.deepEqual(await outbox.listReady(aliceProd, Number.MAX_SAFE_INTEGER), []);
  assert.equal((await outbox.list(aliceProd)).length, 1, 'exhausted entry stays stored for inspection');
  await assert.rejects(
    () => outbox.markInFlight(aliceProd, entry.id, Number.MAX_SAFE_INTEGER),
    /not ready/
  );

  // The retry bound is configurable; a larger bound keeps retrying.
  const patient = new Outbox({
    store: new InMemoryKeyValueStore(),
    now: () => 30_000,
    random: fixedRandom(4),
    maxAttempts: 5,
    baseDelayMs: 100,
    maxDelayMs: 1_000
  });
  const patientEntry = await patient.enqueue(aliceProd, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.movement,
    recordKey: TID_E,
    record: movementRecord(30_000)
  });
  await patient.markInFlight(aliceProd, patientEntry.id, 30_000);
  const firstFailure = await patient.markFailed(aliceProd, patientEntry.id, 'temporary', 30_000);
  assert.equal(firstFailure.exhausted, undefined);
  assert.equal(firstFailure.nextAttemptAt, 30_100);
  assert.equal((await patient.listReady(aliceProd, 30_100)).length, 1);
});

test('recoverable failures never exhaust and requeue resets only recoverable entries', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 70_000;
  const outbox = new Outbox({
    store,
    now: () => now,
    random: fixedRandom(4),
    maxAttempts: 2,
    baseDelayMs: 100,
    maxDelayMs: 250
  });
  const recoverableEntry = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      recordKey: TID_D,
      record: movementRecord(now)
    })
  );
  const permanentEntry = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      recordKey: TID_E,
      record: movementRecord(now)
    })
  );

  // Recoverable failures beyond maxAttempts keep bounded backoff and stay usable.
  for (let attempt = 1; attempt <= 4; attempt++) {
    await outbox.markInFlight(aliceProd, recoverableEntry.id, now);
    const failed = await outbox.markFailed(aliceProd, recoverableEntry.id, `transient ${attempt}`, now, {
      recoverable: true
    });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.exhausted, undefined);
    assert.equal(failed.recoverable, true);
    assert.equal(failed.attempts, attempt);
    assert.equal(failed.nextAttemptAt, now + Math.min(250, 100 * 2 ** (attempt - 1)));
    assert.equal(isOutboxEntryReady(failed, failed.nextAttemptAt!), true);
    assert.equal(isOutboxEntrySendable(failed), true);
    now = failed.nextAttemptAt!;
  }
  assert.equal(
    (await outbox.listReady(aliceProd, now)).some((entry) => entry.id === recoverableEntry.id),
    true,
    'recoverable entry is ready again after backoff despite exceeding maxAttempts'
  );

  // Permanent failures still exhaust after maxAttempts and are not sendable.
  await outbox.markInFlight(aliceProd, permanentEntry.id, now);
  let permanent = await outbox.markFailed(aliceProd, permanentEntry.id, 'rejected', now);
  assert.equal(permanent.exhausted, undefined);
  assert.equal(permanent.recoverable, undefined);
  now = permanent.nextAttemptAt!;
  await outbox.markInFlight(aliceProd, permanentEntry.id, now);
  permanent = await outbox.markFailed(aliceProd, permanentEntry.id, 'rejected again', now);
  assert.equal(permanent.exhausted, true);
  assert.equal(isOutboxEntryReady(permanent, Number.MAX_SAFE_INTEGER), false);
  assert.equal(isOutboxEntrySendable(permanent), false);

  // Requeue clears recoverable backoff/attempts but leaves permanent failures exhausted.
  now += 10_000;
  const requeued = await outbox.requeueRecoverable(aliceProd, now);
  assert.deepEqual(requeued.map((entry) => entry.id), [recoverableEntry.id]);
  assert.equal(requeued[0]!.status, 'pending');
  assert.equal(requeued[0]!.attempts, 0);
  assert.equal(requeued[0]!.nextAttemptAt, now);
  assert.equal(requeued[0]!.recoverable, undefined);
  assert.equal(isOutboxEntryReady(requeued[0]!, now), true);
  const storedPermanent = await outbox.get(aliceProd, permanentEntry.id);
  assert.equal(storedPermanent?.exhausted, true);
  assert.equal(storedPermanent?.status, 'failed');
});

test('failure stays pending for retry and an in-flight crash is recoverable with the same identity', async () => {
  const store = new InMemoryKeyValueStore();
  let now = 40_000;
  const options = {
    store,
    now: () => now,
    random: fixedRandom(6),
    maxAttempts: 3,
    baseDelayMs: 100,
    maxDelayMs: 500,
    inFlightLeaseMs: 1_000
  };
  const outbox = new Outbox(options);
  const entry = requirePut(
    await outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      record: movementRecord(now)
    })
  );

  await outbox.markInFlight(aliceProd, entry.id, now);
  // Simulate a crash while in flight: a fresh Outbox reads the persisted state.
  const restarted = new Outbox(options);
  assert.deepEqual(await restarted.listReady(aliceProd, now + 999), [], 'live lease blocks duplicate pickup');
  const afterCrash = await restarted.listReady(aliceProd, now + 1_000);
  assert.equal(afterCrash.length, 1);
  assert.equal(afterCrash[0].id, entry.id);
  assert.equal(afterCrash[0].recordKey, entry.recordKey);
  assert.equal(afterCrash[0].attempts, 1);

  const recovered = await restarted.recoverInFlight(aliceProd, now + 1_000);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].status, 'pending');
  assert.equal(recovered[0].attempts, 1);
  assert.equal(recovered[0].id, entry.id);
  assert.equal(recovered[0].recordKey, entry.recordKey);
  assert.equal(recovered[0].nextAttemptAt, now + 1_000);
  assert.deepEqual(recovered[0].operation === 'put' ? recovered[0].record : undefined, entry.record);

  const retry = await restarted.markInFlight(aliceProd, entry.id, now + 1_000);
  assert.equal(retry.attempts, 2);
  assert.equal(retry.recordKey, entry.recordKey);
  const failed = await restarted.markFailed(aliceProd, retry.id, 'still offline', now + 1_000);
  assert.equal(failed.status, 'failed');
  assert.equal((await restarted.list(aliceProd)).length, 1, 'failed entry is still pending in the durable outbox');
  assert.equal((await restarted.listReady(aliceProd, failed.nextAttemptAt!)).length, 1);

  // Crash on the final allowed attempt leaves an exhausted failed entry, not a hot retry loop.
  const maxOneStore = new InMemoryKeyValueStore();
  const maxOne = new Outbox({ ...options, store: maxOneStore, maxAttempts: 1 });
  const doomed = await maxOne.enqueue(aliceProd, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.movement,
    recordKey: TID_F,
    record: movementRecord(now)
  });
  await maxOne.markInFlight(aliceProd, doomed.id, now);
  const restartedMaxOne = new Outbox({ ...options, store: maxOneStore, maxAttempts: 1 });
  const recoveredDoomed = await restartedMaxOne.recoverInFlight(aliceProd, now + 1_000);
  assert.equal(recoveredDoomed.length, 1);
  assert.equal(recoveredDoomed[0].status, 'failed');
  assert.equal(recoveredDoomed[0].exhausted, true);
  assert.deepEqual(await restartedMaxOne.listReady(aliceProd, now + 1_000_000), []);
});

test('crash on the final allowed attempt is never listed ready or restarted in flight', async () => {
  const store = new InMemoryKeyValueStore();
  const now = 60_000;
  const options = {
    store,
    now: () => now,
    random: fixedRandom(6),
    maxAttempts: 1,
    inFlightLeaseMs: 100
  };
  const outbox = new Outbox(options);
  const entry = await outbox.enqueue(aliceProd, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.movement,
    recordKey: TID_G,
    record: movementRecord(now)
  });
  const inFlight = await outbox.markInFlight(aliceProd, entry.id, now);
  assert.equal(inFlight.attempts, 1);
  assert.equal(
    isOutboxEntrySendable(inFlight, now + 99, 1),
    true,
    'a live final-attempt lease is still in flight and sendable'
  );
  assert.equal(
    isOutboxEntrySendable(inFlight, now + 100, 1),
    false,
    'an expired final-attempt in-flight lease is dead and not sendable'
  );
  assert.equal(
    isOutboxEntrySendable({ ...inFlight, recoverable: true }, now + 100, 1),
    true,
    'recoverable entries stay sendable past maxAttempts'
  );

  const afterCrash = new Outbox(options);
  const ready = await afterCrash.listReady(aliceProd, now + 100);
  assert.deepEqual(ready, [], 'expired final-attempt in-flight entry is omitted from ready list');
  assert.equal(isOutboxEntryReady(inFlight, now + 100, 1), false);
  await assert.rejects(() => afterCrash.markInFlight(aliceProd, entry.id, now + 100), /not ready/);
  const stored = await afterCrash.get(aliceProd, entry.id);
  assert.equal(stored?.status, 'in_flight');
  assert.equal(stored?.attempts, 1, 'refused restart does not increment attempts past maxAttempts');

  const recovered = await afterCrash.recoverInFlight(aliceProd, now + 100);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].status, 'failed');
  assert.equal(recovered[0].exhausted, true);
  assert.equal(recovered[0].attempts, 1);
  assert.deepEqual(await afterCrash.listReady(aliceProd, now + 1_000_000), []);
});

test('outbox rejects invalid scopes, operations, keys, authors, and corrupt persisted values safely', async () => {
  const store = new InMemoryKeyValueStore();
  const outbox = new Outbox({ store, now: () => 50_000, random: fixedRandom(8) });
  const validRecord = { itemKey: OATS_KEY, itemName: 'Oats', delta: 1, timestamp: 50_000, source: 'scan' };

  await assert.rejects(
    () => outbox.enqueue({ ...aliceProd, profile: 'staging' as never }, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      record: validRecord
    }),
    /profile/i
  );
  await assert.rejects(
    () => outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: 'xyz.grrrck.pantry.unknown' as never,
      record: validRecord
    }),
    /collection/i
  );
  assert.equal(isPantryCollection(PANTRY_SPACE_NSID), false, 'space NSID is not a record collection');
  assert.equal(isPantryCollection(PANTRY_COLLECTIONS.item), true);
  await assert.rejects(
    () => outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_SPACE_NSID as never,
      record: validRecord
    }),
    /collection/i
  );
  await assert.rejects(
    () => outbox.enqueue(aliceProd, {
      operation: 'delete',
      collection: PANTRY_SPACE_NSID as never,
      recordKey: OATS_KEY
    }),
    /collection/i
  );
  // Persisted entries targeting the space NSID are ignored as invalid.
  await store.put(
    outboxKey(aliceProd, 'space-entry'),
    JSON.stringify({
      version: 1,
      id: 'space-entry',
      operation: 'put',
      collection: PANTRY_SPACE_NSID,
      recordKey: OATS_KEY,
      record: validRecord,
      enqueuedAt: 50_000,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: 50_000
    })
  );
  await assert.rejects(
    () => outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      recordKey: '../escape',
      record: validRecord
    }),
    /record key/i
  );
  await assert.rejects(
    () => outbox.enqueue(aliceProd, {
      operation: 'delete',
      collection: PANTRY_COLLECTIONS.movement,
      recordKey: '__proto__'
    }),
    /record key/i
  );
  await assert.rejects(
    () => outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.movement,
      record: [] as never
    }),
    /JSON object/i
  );
  await assert.rejects(
    () => outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.item,
      record: { itemKey: OATS_KEY, authorDid: BOB_DID, recordKey: OATS_KEY }
    }),
    /author DID/i
  );
  await assert.rejects(
    () => outbox.enqueue(aliceProd, {
      operation: 'put',
      collection: PANTRY_COLLECTIONS.item,
      recordKey: OATS_KEY,
      record: { itemKey: OATS_KEY, recordKey: 'other-key' }
    }),
    /does not match/i
  );
  await assert.rejects(
    () => outbox.markInFlight(aliceProd, 'missing'),
    /Unknown outbox entry/
  );
  await assert.rejects(
    () => outbox.markFailed(aliceProd, 'missing', 'no'),
    /Unknown outbox entry/
  );

  // Corrupt or schema-drifted stored entries are ignored rather than breaking the queue.
  await store.put(`${outboxPrefix(aliceProd)}corrupt`, '{not json');
  await store.put(`${outboxPrefix(aliceProd)}wrong`, JSON.stringify({ id: 'wrong', status: 'pending' }));
  await store.put(outboxKey(bobProd, 'bob-real'), await store.get(outboxKey(aliceProd, 'missing')) ?? 'null');
  assert.deepEqual(await outbox.list(aliceProd), []);
  const valid = await outbox.enqueue(aliceProd, {
    operation: 'put',
    collection: PANTRY_COLLECTIONS.movement,
    record: validRecord
  });
  assert.deepEqual((await outbox.list(aliceProd)).map((entry) => entry.id), [valid.id]);
  assert.deepEqual(await outbox.list(bobProd), []);
});

test('outbox module has no transport, auth, UI, browser, or atproto imports', () => {
  const source = readFileSync(new URL('../src/lib/sync/outbox.ts', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/(?:^|\n)\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/g)].map(
    (match) => match[1]
  );
  assert.ok(imports.length > 0);
  for (const specifier of imports) {
    assert.match(specifier, /^\.{1,2}\//, `outbox imports only relative modules, found ${specifier}`);
    assert.doesNotMatch(specifier, /svelte|atproto/i);
  }
  for (const pattern of [/\bwindow\b/, /\bdocument\b/, /\blocalStorage\b/, /\bindexedDB\b/, /\bfetch\s*\(/, /\bWebSocket\b/, /\bnavigator\b/]) {
    assert.doesNotMatch(source, pattern, `outbox avoids browser/transport global ${pattern}`);
  }
  assert.doesNotMatch(source, /@atproto|@atcute/);
  assert.ok(compareOutboxEntries({ enqueuedAt: 1, id: 'a' }, { enqueuedAt: 1, id: 'b' }) < 0);
});
