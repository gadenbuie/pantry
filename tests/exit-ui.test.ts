import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { InMemoryKeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import type { SyncScope } from '../src/lib/sync/namespaces.ts';
import { createSharedPantryRepository } from '../src/lib/repository/sharedPantryRepository.ts';
import type { SharedBackup } from '../src/lib/sync/backup.ts';
import type { OwnRecordsBackup } from '../src/lib/sync/exit.ts';
import {
  createLeaveSyncService,
  createReSeedOperationId,
  describeLeaveSync,
  describeLeaveSyncError,
  describeReSeedSuccess,
  downloadJsonFile,
  leaveSyncActionState,
  prepareFoldedBackupDownload,
  prepareOwnRecordsDownload,
  type DownloadEnvironment
} from '../src/lib/sync/exitUi.ts';

const ALICE = 'did:plc:alice';
const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
const SPACE_NEW = 'at:space/did:plc:alice/xyz.grrrck.pantry.space/newhome';

function fixedRandom(byte = 3) {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

function foldedBackup(patch: Partial<SharedBackup> = {}): SharedBackup {
  return {
    version: 1,
    items: [
      {
        id: 'bc-4006381333931',
        name: 'Oats',
        brand: 'Acme',
        size: '500g',
        image: '',
        barcode: '4006381333931',
        quantity: 2,
        lowThreshold: 0,
        createdAt: 1000,
        updatedAt: 1000
      }
    ],
    movements: [
      {
        id: 'did:plc:alice/3jzfcijpj2z2a',
        itemId: 'bc-4006381333931',
        itemName: 'Oats',
        delta: 2,
        quantityAfter: 2,
        timestamp: 1000,
        source: 'manual'
      }
    ],
    exportedAt: '2026-12-30T06:00:00.000Z',
    profile: 'prod',
    ...patch
  };
}

function ownRecordsBackup(patch: Partial<OwnRecordsBackup> = {}): OwnRecordsBackup {
  return {
    version: 1,
    kind: 'pantry-own-records',
    exportedAt: '2026-12-30T06:00:00.000Z',
    profile: 'prod',
    accountDid: ALICE,
    spaceUri: SPACE_A,
    schema: {
      space: 'xyz.grrrck.pantry.space',
      item: 'xyz.grrrck.pantry.item',
      movement: 'xyz.grrrck.pantry.movement',
      shoppingPick: 'xyz.grrrck.pantry.shoppingPick'
    },
    partial: false,
    warnings: [],
    records: [
      {
        authorDid: ALICE,
        collection: 'xyz.grrrck.pantry.item',
        recordKey: 'bc-4006381333931',
        uri: `at://${ALICE}/xyz.grrrck.pantry.item/bc-4006381333931`,
        record: {
          $type: 'xyz.grrrck.pantry.item',
          itemKey: 'bc-4006381333931',
          name: 'Oats',
          brand: 'Acme',
          size: '500g',
          image: '',
          barcode: '4006381333931',
          lowThreshold: 0,
          nameEdited: false,
          updatedAt: 1000
        }
      }
    ],
    ...patch
  };
}

test('describeLeaveSync explains local-only continuation, PDS host, authority recovery, and confirmation', () => {
  const shared = describeLeaveSync({
    mode: 'shared',
    accountDid: ALICE,
    spaceUri: SPACE_A,
    pdsHost: 'pds.example.test',
    hasSignOut: true
  });
  assert.equal(shared.title, 'Leave household sync');
  assert.equal(shared.signedIn, true);
  assert.equal(shared.canSignOut, true);
  assert.match(shared.localNote, /local-only/i);
  assert.match(shared.localNote, /stay on this device/i);
  assert.match(shared.localNote, /offline/i);
  assert.match(shared.localNote, /No local data is deleted/i);
  assert.match(shared.pdsNote, /pds\.example\.test/);
  assert.match(shared.pdsNote, /PDS host can read them/i);
  assert.match(shared.pdsNote, /no end-to-end encryption/i);
  assert.match(shared.recoveryNote, /authority account leaves or deactivates/i);
  assert.match(shared.recoveryNote, /export your own authored records/i);
  assert.match(shared.recoveryNote, /re-seed a new Space/i);
  assert.match(shared.backupNote, /offline/i);
  assert.match(shared.ownRecordsNote, /authored by your account/i);
  assert.match(shared.ownRecordsNote, /partial/i);
  assert.match(shared.signOutNote, /does not delete records/i);
  assert.match(shared.confirmTitle, /Sign out and leave this Space\?/);
  assert.match(shared.confirmDetail, /local pantry stays on this device/i);
  assert.match(shared.confirmDetail, /not deleted/i);
  assert.equal(shared.confirmLabel, 'Sign out and leave');
  assert.equal(shared.cancelLabel, 'Cancel');
  assert.match(shared.leftHeadline, /local-only storage/i);
  assert.match(shared.leftDetail, /still on this device/i);

  const generic = describeLeaveSync({ mode: 'shared', accountDid: ALICE, hasSignOut: true });
  assert.match(generic.pdsNote, /each member’s own PDS/i);
  assert.equal(generic.pdsHost, null);

  const local = describeLeaveSync({ mode: 'local-only' });
  assert.equal(local.mode, 'local-only');
  assert.equal(local.signedIn, false);
  assert.equal(local.canSignOut, false);
  assert.equal(local.signOutLabel, 'Using local-only storage');

  const signedOut = describeLeaveSync({ mode: 'signed-out', hasSignOut: true });
  assert.equal(signedOut.mode, 'signed-out');
  assert.equal(signedOut.canSignOut, false);
});

test('leaveSyncActionState gates actions without trapping local use', () => {
  const sharedReady = leaveSyncActionState({
    hasService: true,
    hasSignOut: true,
    signedIn: true,
    mode: 'shared',
    busy: false
  });
  assert.deepEqual(sharedReady, {
    canExportBackup: true,
    canExportOwnRecords: true,
    canReSeed: true,
    canRequestLeave: true,
    leaveNote: null
  });

  const busy = leaveSyncActionState({
    hasService: true,
    hasSignOut: true,
    signedIn: true,
    mode: 'shared',
    busy: true
  });
  assert.equal(busy.canExportBackup, false);
  assert.equal(busy.canExportOwnRecords, false);
  assert.equal(busy.canReSeed, false);
  assert.equal(busy.canRequestLeave, false);
  assert.equal(busy.leaveNote, null);

  const noSignOut = leaveSyncActionState({
    hasService: true,
    hasSignOut: false,
    signedIn: true,
    mode: 'shared',
    busy: false
  });
  assert.equal(noSignOut.canExportBackup, true);
  assert.equal(noSignOut.canRequestLeave, false);
  assert.match(noSignOut.leaveNote ?? '', /Sign-out isn’t connected/i);
  assert.match(noSignOut.leaveNote ?? '', /local-only mode is unchanged/i);

  const noSignIn = leaveSyncActionState({
    hasService: false,
    hasSignOut: true,
    signedIn: false,
    mode: 'shared',
    busy: false
  });
  assert.equal(noSignIn.canExportBackup, false);
  assert.equal(noSignIn.canRequestLeave, false);
  assert.match(noSignIn.leaveNote ?? '', /No signed-in account/i);

  const local = leaveSyncActionState({
    hasService: false,
    hasSignOut: false,
    signedIn: false,
    mode: 'local-only',
    busy: false
  });
  assert.equal(local.canExportBackup, false);
  assert.equal(local.canRequestLeave, false);
  assert.match(local.leaveNote ?? '', /already using local-only storage/i);
});

test('describeLeaveSyncError keeps local data safe and maps offline/auth/storage failures', () => {
  const backupStorage = describeLeaveSyncError('backup', { code: 'storage' });
  assert.equal(backupStorage.kind, 'storage');
  assert.equal(backupStorage.retryable, true);
  assert.match(backupStorage.message, /Nothing was deleted/i);
  assert.match(backupStorage.message, /local pantry still works/i);

  const backupUnknown = describeLeaveSyncError('backup', new Error('boom'));
  assert.equal(backupUnknown.kind, 'unknown');
  assert.match(backupUnknown.message, /Nothing was deleted/i);

  const ownInvalid = describeLeaveSyncError('own-records', { code: 'invalid-input' });
  assert.equal(ownInvalid.kind, 'storage');
  assert.equal(ownInvalid.retryable, true);
  assert.match(ownInvalid.message, /Nothing was deleted/i);
  assert.match(ownInvalid.message, /local pantry still works/i);

  const ownAuth = describeLeaveSyncError('own-records', { kind: 'session' });
  assert.equal(ownAuth.kind, 'auth');
  assert.match(ownAuth.message, /Nothing was deleted/i);

  const leaveOffline = describeLeaveSyncError('leave', new Error('offline'), { online: false });
  assert.equal(leaveOffline.kind, 'offline');
  assert.equal(leaveOffline.retryable, true);
  assert.match(leaveOffline.message, /local pantry still works offline/i);

  const leaveAuth = describeLeaveSyncError('leave', { code: 'session' });
  assert.equal(leaveAuth.kind, 'auth');
  assert.equal(leaveAuth.retryable, true);
  assert.match(leaveAuth.message, /local pantry is still saved/i);
  assert.match(leaveAuth.message, /keep using the app/i);

  const leaveUnknown = describeLeaveSyncError('leave', null);
  assert.equal(leaveUnknown.kind, 'unknown');
  assert.match(leaveUnknown.message, /local pantry is still saved/i);

  const reseedOffline = describeLeaveSyncError('reseed', { code: 'transient' }, { online: false });
  assert.equal(reseedOffline.kind, 'offline');
  assert.match(reseedOffline.message, /local pantry is unchanged/i);
  assert.match(reseedOffline.message, /local-only mode/i);

  const reseedUnavailable = describeLeaveSyncError('reseed', { code: 'unavailable' });
  assert.equal(reseedUnavailable.kind, 'unavailable');
  assert.equal(reseedUnavailable.retryable, false);
  assert.match(reseedUnavailable.message, /local pantry is unchanged/i);

  const reseedAuth = describeLeaveSyncError('reseed', { code: 'auth' });
  assert.equal(reseedAuth.kind, 'auth');
  assert.match(reseedAuth.message, /local pantry is unchanged/i);

  const reseedInvalid = describeLeaveSyncError('reseed', { code: 'invalid-input' });
  assert.equal(reseedInvalid.kind, 'invalid');
  assert.equal(reseedInvalid.retryable, false);

  const reseedStorage = describeLeaveSyncError('reseed', { code: 'storage' });
  assert.equal(reseedStorage.kind, 'storage');
  assert.match(reseedStorage.message, /Nothing in your local pantry was deleted/i);

  const reseedUnknown = describeLeaveSyncError('reseed', new Error('x'));
  assert.equal(reseedUnknown.kind, 'unknown');
  assert.equal(reseedUnknown.retryable, true);
  assert.match(reseedUnknown.message, /local-only mode still works/i);
});

test('prepare downloads validate backups, serialize JSON, and surface partial own-record exports', () => {
  const folded = prepareFoldedBackupDownload(foldedBackup());
  assert.ok(folded);
  assert.equal(folded.filename, 'pantry-prod-backup-2026-12-30.json');
  assert.equal(folded.summary, 'Household backup downloaded: 1 item and 1 stock change.');
  assert.equal(folded.warning, null);
  const parsedFolded = JSON.parse(folded.json);
  assert.equal(parsedFolded.items.length, 1);
  assert.equal(parsedFolded.movements.length, 1);
  assert.equal(parsedFolded.profile, 'prod');
  assert.equal(parsedFolded.exportedAt, '2026-12-30T06:00:00.000Z');

  assert.equal(prepareFoldedBackupDownload(null), null);
  assert.equal(prepareFoldedBackupDownload({ ...foldedBackup(), profile: 'other' as never }), null);
  assert.equal(prepareFoldedBackupDownload({ ...foldedBackup(), exportedAt: 'not-a-date' }), null);
  assert.equal(prepareFoldedBackupDownload({ ...foldedBackup(), items: 'nope' as never }), null);

  const own = prepareOwnRecordsDownload(ownRecordsBackup());
  assert.ok(own);
  assert.equal(own.filename, 'pantry-prod-own-records-2026-12-30.json');
  assert.equal(own.summary, 'Own records downloaded: 1 record authored by this account.');
  assert.equal(own.warning, null);
  assert.equal(JSON.parse(own.json).records.length, 1);
  assert.equal(JSON.parse(own.json).kind, 'pantry-own-records');

  // Accepts already-serialized JSON text as well as objects.
  assert.ok(prepareOwnRecordsDownload(JSON.stringify(ownRecordsBackup())));

  const partial = prepareOwnRecordsDownload(
    ownRecordsBackup({ partial: true, warnings: ['list failed', 'skipped record'], records: [] })
  );
  assert.ok(partial);
  assert.equal(partial.summary, 'Own records downloaded: 0 records authored by this account.');
  assert.match(partial.warning ?? '', /Partial export: 2 warnings/i);
  assert.match(partial.warning ?? '', /cached records that were available/i);

  assert.equal(prepareOwnRecordsDownload(null), null);
  assert.equal(prepareOwnRecordsDownload('{bad json'), null);
  assert.equal(prepareOwnRecordsDownload({ ...ownRecordsBackup(), kind: 'other' }), null);
  assert.equal(
    prepareOwnRecordsDownload({
      ...ownRecordsBackup(),
      records: [{ ...ownRecordsBackup().records[0], authorDid: 'did:plc:bob' }]
    }),
    null,
    'foreign-author records are rejected by the parser'
  );
});

test('describeReSeedSuccess and createReSeedOperationId produce safe deterministic UI copy/ids', () => {
  assert.deepEqual(describeReSeedSuccess(null).stats, []);
  assert.match(describeReSeedSuccess(null).detail, /local pantry is still saved/i);

  const seeded = describeReSeedSuccess({
    items: 3,
    createdItems: 2,
    mergedItems: 1,
    movements: 3,
    unitsAdded: 7,
    zeroQuantityItems: 0,
    applied: true,
    alreadyApplied: false
  });
  assert.equal(seeded.headline, 'New Space re-seeded');
  assert.match(seeded.detail, /2 new items and 1 matched existing, 3 stock movements, 7 units added/i);
  assert.match(seeded.detail, /local pantry is still saved/i);
  assert.deepEqual(seeded.stats, [
    '3 items processed',
    '2 new',
    '3 stock movements',
    '7 units added'
  ]);

  const already = describeReSeedSuccess({
    items: 3,
    createdItems: 2,
    mergedItems: 0,
    movements: 2,
    unitsAdded: 4,
    zeroQuantityItems: 0,
    applied: false,
    alreadyApplied: true
  });
  assert.equal(already.headline, 'New Space already seeded');
  assert.match(already.detail, /already completed/i);

  const empty = describeReSeedSuccess({
    items: 0,
    createdItems: 0,
    mergedItems: 0,
    movements: 0,
    unitsAdded: 0,
    zeroQuantityItems: 0,
    applied: true,
    alreadyApplied: false
  });
  assert.equal(empty.headline, 'Nothing to re-seed');
  assert.match(empty.detail, /local pantry is still saved/i);

  const id = createReSeedOperationId(1_000, () => 0.5);
  assert.match(id, /^reseed-/);
  assert.ok(id.length <= 80);
  assert.equal(id, createReSeedOperationId(1_000, () => 0.5));
});

test('downloadJsonFile uses the browser download APIs and cleans up object URLs', () => {
  const calls: string[] = [];
  const blobs: Array<{ parts: readonly string[]; type?: string }> = [];
  const anchors: Array<{ href: string; download: string; rel?: string; clicked: boolean }> = [];
  const env: DownloadEnvironment = {
    Blob: class {
      parts: readonly string[];
      type?: string;
      constructor(parts: readonly string[], options?: { type?: string }) {
        this.parts = parts;
        this.type = options?.type;
        blobs.push({ parts, type: options?.type });
      }
    },
    URL: {
      createObjectURL(blob: unknown) {
        calls.push('createObjectURL');
        assert.ok(blob);
        return 'blob:test-url';
      },
      revokeObjectURL(url: string) {
        calls.push(`revoke:${url}`);
      }
    },
    document: {
      createElement(tag: string) {
        calls.push(`create:${tag}`);
        const anchor = { href: '', download: '', rel: '', clicked: false, click() { this.clicked = true; anchors.push(anchor); } };
        return anchor;
      }
    }
  };

  assert.equal(downloadJsonFile('pantry-prod-backup.json', '{"ok":true}', env), true);
  assert.deepEqual(calls, ['createObjectURL', 'create:a', 'revoke:blob:test-url']);
  assert.equal(blobs.length, 1);
  assert.deepEqual(blobs[0].parts, ['{"ok":true}']);
  assert.equal(blobs[0].type, 'application/json');
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].href, 'blob:test-url');
  assert.equal(anchors[0].download, 'pantry-prod-backup.json');
  assert.equal(anchors[0].rel, 'noopener');
  assert.equal(anchors[0].clicked, true);

  // Invalid inputs return false rather than throwing.
  assert.equal(downloadJsonFile('', '{}', env), false);
  assert.equal(downloadJsonFile('x.json', undefined as never, env), false);

  // Missing browser APIs in pure Node are handled safely.
  assert.equal(downloadJsonFile('x.json', '{}', null), false);

  // A click failure still revokes the object URL and returns false.
  const failingCalls: string[] = [];
  const failingEnv: DownloadEnvironment = {
    Blob: class {
      constructor(_parts: readonly string[], _options?: { type?: string }) {}
    },
    URL: {
      createObjectURL() {
        failingCalls.push('create');
        return 'blob:fail';
      },
      revokeObjectURL(url: string) {
        failingCalls.push(`revoke:${url}`);
      }
    },
    document: {
      createElement() {
        return {
          href: '',
          download: '',
          click() {
            throw new Error('blocked');
          }
        };
      }
    }
  };
  assert.equal(downloadJsonFile('x.json', '{}', failingEnv), false);
  assert.deepEqual(failingCalls, ['create', 'revoke:blob:fail']);
});

test('createLeaveSyncService exports offline from cache and re-seeds a new Space', async () => {
  const store = new InMemoryKeyValueStore();
  const scope: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_A };
  let clock = 1_000;
  const repository = createSharedPantryRepository({
    store,
    scope,
    now: () => clock,
    random: fixedRandom()
  });
  const created = await repository.createItem(
    { name: 'Oats', brand: 'Acme', size: '500g', barcode: '4006381333931', lowThreshold: 0 },
    2
  );
  assert.equal(created.ok, true, created.ok ? '' : created.error.message);

  const newStore = new InMemoryKeyValueStore();
  const newScope: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_NEW };
  const newRepository = createSharedPantryRepository({
    store: newStore,
    scope: newScope,
    now: () => clock,
    random: fixedRandom()
  });

  const service = createLeaveSyncService({
    profile: 'prod',
    repository,
    ownRecords: { store, scope },
    foldedViewSource: repository,
    newSpaceRepository: newRepository,
    now: () => '2026-12-30T07:00:00.000Z'
  });

  // Folded backup works offline from cache.
  const backup = await service.exportFoldedBackup();
  assert.equal(backup.profile, 'prod');
  assert.equal(backup.exportedAt, '2026-12-30T07:00:00.000Z');
  assert.equal(backup.items.length, 1);
  assert.equal(backup.items[0].name, 'Oats');
  assert.equal(backup.items[0].quantity, 2);
  const folded = prepareFoldedBackupDownload(backup);
  assert.ok(folded);
  assert.equal(folded.filename, 'pantry-prod-backup-2026-12-30.json');

  // Own records export works offline from cache and contains only own author records.
  const own = await service.exportOwnRecords();
  assert.equal(own.accountDid, ALICE);
  assert.equal(own.spaceUri, SPACE_A);
  assert.equal(own.partial, false);
  assert.ok(own.records.length >= 1);
  assert.ok(own.records.every((record) => record.authorDid === ALICE));
  const ownDownload = prepareOwnRecordsDownload(own);
  assert.ok(ownDownload);
  assert.ok(JSON.parse(ownDownload.json).records.every((r: { authorDid: string }) => r.authorDid === ALICE));

  // Re-seed writes only to the new Space and leaves old scope/cache untouched.
  const beforeOld = await store.listKeys('');
  const reseed = await service.reSeedNewSpace({ operationId: 'reseed-op-1' });
  assert.equal(reseed.ok, true, reseed.ok ? '' : reseed.error.message);
  if (reseed.ok) {
    assert.equal(reseed.value.createdItems, 1);
    assert.equal(reseed.value.applied, true);
    const success = describeReSeedSuccess(reseed.value);
    assert.equal(success.headline, 'New Space re-seeded');
  }
  const newView = await newRepository.loadViewStrict();
  assert.equal(newView.data.items.length, 1);
  assert.equal(newView.data.items[0].name, 'Oats');
  assert.equal(newView.data.items[0].quantity, 2);
  assert.deepEqual(await store.listKeys(''), beforeOld, 'old Space cache is unchanged');

  // Repeat is idempotent through the seed converter.
  const repeat = await service.reSeedNewSpace({ operationId: 'reseed-op-1' });
  assert.equal(repeat.ok, true);
  if (repeat.ok) assert.equal(repeat.value.alreadyApplied, true);

  // Without a new Space repository, re-seed reports unavailable and changes nothing.
  const beforeNew = await newStore.listKeys('');
  const noSpace = createLeaveSyncService({
    profile: 'prod',
    repository,
    ownRecords: { store, scope }
  });
  const unavailable = await noSpace.reSeedNewSpace({ operationId: 'reseed-op-2' });
  assert.equal(unavailable.ok, false);
  if (!unavailable.ok) assert.equal(unavailable.error.code, 'unavailable');
  assert.deepEqual(await newStore.listKeys(''), beforeNew);
});

test('LeaveSyncSheet is unwired-safe, confirms sign-out, exports with guarded downloads, and stays borderless', () => {
  const source = readFileSync(
    new URL('../src/components/LeaveSyncSheet.svelte', import.meta.url),
    'utf8'
  );
  assert.match(source, /import type \{ AuthSessionService \}/);
  assert.match(source, /export let service: LeaveSyncService \| null = null/);
  assert.match(source, /export let authService: AuthSessionService \| null = null/);
  assert.match(source, /export let onSignOut: \(\(\) => void \| Promise<void>\) \| null = null/);
  assert.match(source, /export let download: JsonDownloader \| null = null/);
  assert.match(source, /\$: wired = Boolean\(service \|\| authService \|\| onSignOut\)/);
  assert.match(source, /\{#if !wired\}/);
  assert.match(source, /isn’t connected on this device yet/);
  assert.match(source, /local pantry is unchanged and local-only mode still works/);
  assert.match(source, /view\.localNote/);
  assert.match(source, /view\.pdsNote/);
  assert.match(source, /view\.recoveryNote/);
  assert.match(source, /view\.confirmTitle/);
  assert.match(source, /view\.confirmDetail/);
  assert.match(source, /prepareFoldedBackupDownload/);
  assert.match(source, /prepareOwnRecordsDownload/);
  assert.match(source, /downloadJsonFile/);
  assert.match(source, /service\.exportFoldedBackup\(\)/);
  assert.match(source, /service\.exportOwnRecords\(\)/);
  assert.match(
    source,
    /const backup = await service\.exportFoldedBackup\(\);\s*if \(destroyed\) return;\s*const prepared = prepareFoldedBackupDownload/,
    'unmounted leave sheet must not start a household backup download'
  );
  assert.match(
    source,
    /const backup = await service\.exportOwnRecords\(\);\s*if \(destroyed\) return;\s*const prepared = prepareOwnRecordsDownload/,
    'unmounted leave sheet must not start an own-records download'
  );
  assert.match(source, /service\.reSeedNewSpace\(\{ operationId: runOperationId \}\)/);
  assert.match(source, /onSignOut \?\? \(authService \? \(\) => authService\.signOut\(\) : null\)/);
  assert.match(source, /if \(!actions\.canRequestLeave \|\| busyAction\) return;[\s\S]*?confirmLeave = true;/);
  assert.match(source, /confirmLeave === false\) return;/);
  assert.match(source, /await run\(\);/);
  assert.match(source, /left = true;/);
  assert.match(source, /describeLeaveSyncError/);
  assert.match(source, /phase === 'submitting'|busyAction === 'leave'/);
  assert.match(source, /role="alert"/);
  assert.match(source, /role="status"/);
  assert.match(source, /aria-busy=/);
  assert.match(source, /aria-label="Close leave household sync"/);
  assert.match(source, /\.flow-close \{[\s\S]*?width: 44px;[\s\S]*?height: 44px;/);
  assert.match(source, /\.exit-action \{ min-height: 48px; width: 100%; \}/);
  assert.match(source, /\.flow-actions > button \{ flex: 1 1 140px; min-height: 48px; \}/);
  assert.doesNotMatch(source, /border:\s*1px/, 'borderless design: no fingernail borders');
  assert.doesNotMatch(source, /fetch\(|XMLHttpRequest|localStorage|sessionStorage|WebSocket/);
  assert.doesNotMatch(source, /\.signIn\(|\.initialize\(/);
});

test('HouseholdSyncSection and SettingsSheet mount LeaveSyncSheet behind injectable props', () => {
  const section = readFileSync(
    new URL('../src/components/HouseholdSyncSection.svelte', import.meta.url),
    'utf8'
  );
  const settings = readFileSync(
    new URL('../src/components/SettingsSheet.svelte', import.meta.url),
    'utf8'
  );
  assert.match(section, /import LeaveSyncSheet from '\.\/LeaveSyncSheet\.svelte'/);
  assert.match(section, /import type \{ JsonDownloader, LeaveSyncService \}/);
  assert.match(section, /export let leaveService: LeaveSyncService \| null = null/);
  assert.match(section, /export let onSignOut: \(\(\) => void \| Promise<void>\) \| null = null/);
  assert.match(section, /export let leavePdsHost: string \| null = null/);
  assert.match(section, /export let leaveDownload: JsonDownloader \| null = null/);
  assert.match(section, /export let reseedOperationId: string \| null = null/);
  assert.match(section, /export let leaveOpen = false/);
  assert.match(section, /canLeave = Boolean\(leaveService \|\| authService \|\| onSignOut\)/);
  assert.match(section, /disabled=\{!canLeave\}/);
  assert.match(section, /aria-controls=\{canLeave && leaveOpen \? 'household-leave-flow' : undefined\}/);
  assert.match(section, /Leaving household sync isn’t connected on this device yet/);
  assert.match(section, /\{#if leaveOpen\}[\s\S]*?<div id="household-leave-flow">/);
  assert.match(
    section,
    /<LeaveSyncSheet[\s\S]*?service=\{leaveService\}[\s\S]*?\{authService\}[\s\S]*?\{onSignOut\}[\s\S]*?onLeft=\{handleLeft\}[\s\S]*?onClose=\{\(\) => \(leaveOpen = false\)\}[\s\S]*?mode=\{view\.mode\}[\s\S]*?accountDid=\{view\.accountDid\}[\s\S]*?pdsHost=\{leavePdsHost\}[\s\S]*?download=\{leaveDownload\}[\s\S]*?\{reseedOperationId\}/
  );
  assert.match(section, /async function handleLeft\(\): Promise<void> \{[\s\S]*?await reload\(\);[\s\S]*?\}/);
  assert.match(section, /\.leave-btn \{ min-height: 48px; width: 100%; \}/);

  assert.match(settings, /import type \{ JsonDownloader, LeaveSyncService \}/);
  assert.match(settings, /export let leaveService: LeaveSyncService \| null = null/);
  assert.match(settings, /export let onSignOut: \(\(\) => void \| Promise<void>\) \| null = null/);
  assert.match(settings, /export let leavePdsHost: string \| null = null/);
  assert.match(settings, /export let leaveDownload: JsonDownloader \| null = null/);
  assert.match(settings, /export let reseedOperationId: string \| null = null/);
  assert.match(settings, /export let leaveOpen = false/);
  assert.match(
    settings,
    /\{leaveService\}[\s\S]*?\{onSignOut\}[\s\S]*?\{leavePdsHost\}[\s\S]*?\{leaveDownload\}[\s\S]*?\{reseedOperationId\}[\s\S]*?bind:leaveOpen/
  );
});
