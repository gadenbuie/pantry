import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LOCAL_ONLY_HOUSEHOLD_SYNC,
  countFailedOutboxEntries,
  countPendingOutboxEntries,
  describeHouseholdSyncStatus,
  failedOutboxLabel,
  formatLastSync,
  isHouseholdSyncSnapshot,
  pendingOutboxLabel,
  resolveHouseholdSyncRefresh,
  type HouseholdSyncSnapshot
} from '../src/lib/sync/status.ts';
import { describeSettingsCopy } from '../src/lib/settingsCopy.ts';

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

type EntryShape = Parameters<typeof countPendingOutboxEntries>[0][number];

function entry(overrides: Partial<EntryShape> = {}): EntryShape {
  return {
    status: 'pending',
    attempts: 0,
    inFlightUntil: undefined,
    exhausted: false,
    recoverable: false,
    ...overrides
  };
}

test('local-only is the inert default and needs no account', () => {
  const view = describeHouseholdSyncStatus({ ...LOCAL_ONLY_HOUSEHOLD_SYNC }, NOW);
  assert.equal(view.mode, 'local-only');
  assert.equal(view.badge, 'Local-only');
  assert.equal(view.tone, 'local');
  assert.equal(view.showRefresh, false);
  assert.equal(view.canRefresh, false);
  assert.equal(view.needsSignIn, false);
  assert.equal(view.signedInNoSpace, false);
  assert.equal(view.accountDid, null);
  assert.equal(view.spaceUri, null);
  assert.equal(view.lastSyncLabel, 'Not synced yet');
  assert.equal(view.pendingLabel, '0 changes');
  assert.match(view.detail, /No account is needed/);
});

test('signed-in local-only status confirms the account and guides to Space setup instead of sign-in', () => {
  const view = describeHouseholdSyncStatus(
    { ...LOCAL_ONLY_HOUSEHOLD_SYNC, accountDid: 'did:plc:alice' },
    NOW
  );
  assert.equal(view.mode, 'local-only');
  assert.equal(view.badge, 'Signed in');
  assert.equal(view.tone, 'ok');
  assert.equal(view.signedInNoSpace, true);
  assert.match(view.headline, /Signed in to AT Protocol/);
  assert.match(view.detail, /did:plc:alice/);
  assert.match(view.detail, /Create a private household Space or join one/i);
  assert.equal(view.needsSignIn, false);
  assert.equal(view.showRefresh, false);

  const failed = describeHouseholdSyncStatus(
    { mode: 'local-only', accountDid: 'did:plc:alice', errorKind: 'config' },
    NOW
  );
  assert.equal(failed.signedInNoSpace, false);
  assert.equal(failed.badge, 'Setup issue');

  const shared = describeHouseholdSyncStatus(
    { mode: 'shared', accountDid: 'did:plc:alice' },
    NOW
  );
  assert.equal(shared.signedInNoSpace, false);
});

test('local-only initial load failure surfaces a status issue while local pantry stays usable', () => {
  const view = describeHouseholdSyncStatus(
    { ...LOCAL_ONLY_HOUSEHOLD_SYNC, errorKind: 'unknown', error: 'Storage unavailable' },
    NOW
  );
  assert.equal(view.mode, 'local-only');
  assert.equal(view.badge, 'Sync issue');
  assert.equal(view.tone, 'error');
  assert.match(view.headline, /Couldn’t read household sync status/);
  assert.match(view.detail, /pantry still works locally/i);
  assert.equal(view.showRefresh, false);
  assert.equal(view.canRefresh, false);
  assert.equal(view.needsSignIn, false);
});

test('signed-out falls back to local-only without a refresh action', () => {
  const view = describeHouseholdSyncStatus(
    { mode: 'signed-out', accountDid: null, spaceUri: null, pendingOutboxCount: 2 },
    NOW
  );
  assert.equal(view.mode, 'signed-out');
  assert.equal(view.badge, 'Local-only');
  assert.equal(view.showRefresh, false);
  assert.equal(view.canRefresh, false);
  assert.equal(view.needsSignIn, true);
  assert.match(view.headline, /Signed out/);
  assert.match(view.detail, /stay on this device/);
});

test('paused launch restore and config failures surface as setup/sync issues instead of signed-out', () => {
  const config = describeHouseholdSyncStatus(
    { mode: 'local-only', errorKind: 'config', errorSource: 'restore' },
    NOW
  );
  assert.equal(config.badge, 'Setup issue');
  assert.equal(config.tone, 'error');
  assert.match(config.headline, /not ready/i);
  assert.equal(config.needsSignIn, false);

  const transient = describeHouseholdSyncStatus(
    { mode: 'local-only', errorKind: 'transient', errorSource: 'restore', accountDid: 'did:plc:alice' },
    NOW
  );
  assert.equal(transient.badge, 'Sync issue');
  assert.equal(transient.tone, 'error');
  assert.match(transient.headline, /restore household sync/i);
  assert.equal(transient.needsSignIn, false);
  assert.equal(transient.showRefresh, false);

  const signedOutConfig = describeHouseholdSyncStatus(
    { mode: 'signed-out', errorKind: 'config' },
    NOW
  );
  assert.equal(signedOutConfig.badge, 'Setup issue');
  assert.equal(signedOutConfig.needsSignIn, false);

  const signedOutOffline = describeHouseholdSyncStatus(
    { mode: 'signed-out', errorKind: 'transient', online: false },
    NOW
  );
  assert.equal(signedOutOffline.badge, 'Offline');
  assert.equal(signedOutOffline.needsSignIn, false);
});

test('connected shared status exposes account, Space, last sync, pending count, and refresh', () => {
  const view = describeHouseholdSyncStatus(
    {
      mode: 'shared',
      online: true,
      accountDid: 'did:plc:alice',
      spaceUri: 'at:space/did:plc:alice/xyz.grrrck.pantry.space/3j2k4l5m6n7o8',
      lastSyncAt: NOW - 120_000,
      pendingOutboxCount: 3
    },
    NOW
  );
  assert.equal(view.mode, 'shared');
  assert.equal(view.badge, 'Connected');
  assert.equal(view.tone, 'ok');
  assert.equal(view.showRefresh, true);
  assert.equal(view.canRefresh, true);
  assert.equal(view.needsSignIn, false);
  assert.equal(view.accountDid, 'did:plc:alice');
  assert.equal(view.spaceUri, 'at:space/did:plc:alice/xyz.grrrck.pantry.space/3j2k4l5m6n7o8');
  assert.equal(view.lastSyncLabel, '2 min ago');
  assert.equal(view.pendingLabel, '3 changes');
});

test('offline shared status keeps queued changes but disables refresh', () => {
  for (const snapshot of [
    { mode: 'shared', online: false, pendingOutboxCount: 2 } as HouseholdSyncSnapshot,
    { mode: 'shared', online: true, errorKind: 'offline' } as HouseholdSyncSnapshot
  ]) {
    const view = describeHouseholdSyncStatus(snapshot, NOW);
    assert.equal(view.badge, 'Offline');
    assert.equal(view.tone, 'warn');
    assert.equal(view.showRefresh, true);
    assert.equal(view.canRefresh, false);
    assert.match(view.detail, /queued on this device/);
  }
});

test('in-flight refresh shows syncing state and disables the manual button', () => {
  const view = describeHouseholdSyncStatus(
    { mode: 'shared', online: true, busy: true, pendingOutboxCount: 1 },
    NOW
  );
  assert.equal(view.badge, 'Syncing');
  assert.equal(view.tone, 'busy');
  assert.equal(view.showRefresh, true);
  assert.equal(view.canRefresh, false);
  assert.equal(view.pendingLabel, '1 change');
});

test('error kinds map to distinct non-color-only states that keep local data safe', () => {
  const cases: Array<[HouseholdSyncSnapshot['errorKind'], string, RegExp]> = [
    ['auth', 'Sign-in needed', /sign in again/i],
    ['access', 'Access changed', /no longer be a member/i],
    ['config', 'Setup issue', /local-only use is unaffected/i],
    ['transient', 'Sync issue', /Couldn’t sync right now/i],
    [undefined, 'Sync issue', /Couldn’t refresh household sync/i]
  ];
  for (const [errorKind, badge, copyPattern] of cases) {
    const view = describeHouseholdSyncStatus(
      {
        mode: 'shared',
        online: true,
        errorKind,
        error: errorKind === undefined ? 'Unexpected failure' : null
      },
      NOW
    );
    assert.equal(view.badge, badge);
    assert.equal(view.tone, 'error');
    assert.match(`${view.headline} ${view.detail}`, copyPattern);
    assert.equal(view.showRefresh, true);
    assert.equal(view.canRefresh, true);
    assert.equal(view.needsSignIn, errorKind === 'auth');
  }
});

test('void refresh reloads status without synthesizing success over failed or unchanged sync', () => {
  const current: HouseholdSyncSnapshot = {
    mode: 'shared',
    online: true,
    accountDid: 'did:plc:alice',
    spaceUri: 'at:space/did:plc:alice/xyz.grrrck.pantry.space/3j2k4l5m6n7o8',
    lastSyncAt: NOW - 600_000,
    pendingOutboxCount: 2,
    errorKind: null,
    error: null
  };
  const failedLoaded: HouseholdSyncSnapshot = {
    ...current,
    errorKind: 'transient',
    error: 'Network down'
  };
  const afterFailed = resolveHouseholdSyncRefresh(current, undefined, failedLoaded);
  assert.deepEqual(afterFailed, failedLoaded);
  assert.equal(afterFailed.lastSyncAt, NOW - 600_000);
  assert.equal(afterFailed.errorKind, 'transient');
  assert.equal(afterFailed.error, 'Network down');

  const unchangedLoaded: HouseholdSyncSnapshot = { ...current };
  for (const refreshed of [undefined, null, false, true, 'ok', { ok: true }]) {
    const afterUnchanged = resolveHouseholdSyncRefresh(current, refreshed, unchangedLoaded);
    assert.deepEqual(afterUnchanged, unchangedLoaded);
    assert.equal(afterUnchanged.lastSyncAt, NOW - 600_000);
    assert.equal(afterUnchanged.errorKind, null);
  }

  const refreshedSnapshot: HouseholdSyncSnapshot = { ...current, lastSyncAt: NOW };
  assert.deepEqual(
    resolveHouseholdSyncRefresh(current, refreshedSnapshot, failedLoaded),
    refreshedSnapshot
  );

  const failedCurrent: HouseholdSyncSnapshot = {
    ...current,
    lastSyncAt: null,
    errorKind: 'unknown',
    error: 'Could not load status'
  };
  const afterLoadFailure = resolveHouseholdSyncRefresh(failedCurrent, undefined, null);
  assert.equal(afterLoadFailure.lastSyncAt, null);
  assert.equal(afterLoadFailure.errorKind, 'unknown');
  assert.equal(afterLoadFailure.error, 'Could not load status');
  assert.equal(afterLoadFailure.busy, false);
});

test('snapshot guard rejects non-snapshot refresh values', () => {
  assert.equal(isHouseholdSyncSnapshot({ mode: 'shared' }), true);
  assert.equal(isHouseholdSyncSnapshot({ mode: 'local-only' }), true);
  assert.equal(isHouseholdSyncSnapshot({ mode: 'signed-out' }), true);
  assert.equal(isHouseholdSyncSnapshot(null), false);
  assert.equal(isHouseholdSyncSnapshot(true), false);
  assert.equal(isHouseholdSyncSnapshot({ mode: 'other' }), false);
});

test('household sync UI keeps the refresh visible label accessible and shows sign-in on auth error', () => {
  const source = readFileSync(
    new URL('../src/components/HouseholdSyncSection.svelte', import.meta.url),
    'utf8'
  );
  const refreshButton =
    source.match(/<button[^>]*class="secondary-btn full refresh-btn"[\s\S]*?<\/button>/)?.[0] ?? '';
  const refreshTag = refreshButton.match(/<button[^>]*>/s)?.[0] ?? '';
  assert.match(refreshButton, /Refresh now/);
  assert.doesNotMatch(refreshTag, /aria-label=/);
  assert.match(source, /\(view\.mode !== 'shared' && !view\.signedInNoSpace\) \|\| view\.needsSignIn/);
  assert.match(source, /view\.needsSignIn\s*\?\s*'Sign in again for household sync'/);
  assert.match(source, /view\.signedInNoSpace/);
});

test('HouseholdSyncSection resubscribes and reloads when the service prop changes', () => {
  const source = readFileSync(
    new URL('../src/components/HouseholdSyncSection.svelte', import.meta.url),
    'utf8'
  );
  assert.match(source, /let activeService: HouseholdSyncService \| null = null;/);
  assert.match(
    source,
    /function attachService\(next: HouseholdSyncService \| null\): void \{[\s\S]*?if \(next === activeService\) return;[\s\S]*?detachService\(\);[\s\S]*?activeService = next;[\s\S]*?next\.subscribe\(/,
    'service changes detach the old subscription before subscribing to the new service'
  );
  assert.match(
    source,
    /next\.subscribe\(\(\) => \{\s*if \(!destroyed && activeService === next\) void reload\(next\);\s*\}\)/,
    'subscription callbacks are scoped to the active service'
  );
  assert.match(
    source,
    /onMount\(\(\) => \{\s*mounted = true;\s*attachService\(service\);[\s\S]*?destroyed = true;[\s\S]*?detachService\(\);/,
    'unmount cleans up the active service subscription'
  );
  assert.match(
    source,
    /\$: if \(mounted && !destroyed && service !== activeService\) \{\s*attachService\(service\);\s*\}/,
    'a service prop change after mount resubscribes and reloads'
  );
  assert.match(
    source,
    /if \(!destroyed && activeService === target && loaded\) current = loaded;/,
    'late results from a replaced service do not overwrite current state'
  );
});

test('countPendingOutboxEntries counts sendable entries only', () => {
  const entries: EntryShape[] = [
    entry({ status: 'pending' }),
    entry({ status: 'in_flight', attempts: 1, inFlightUntil: NOW + 5_000 }),
    entry({ status: 'failed', attempts: 2, recoverable: true, exhausted: true }),
    entry({ status: 'failed', attempts: 2, exhausted: false }),
    entry({ status: 'failed', attempts: 5, exhausted: true }),
    entry({ status: 'in_flight', attempts: 5, inFlightUntil: NOW - 1 })
  ];
  assert.equal(countPendingOutboxEntries(entries, NOW), 4);
  assert.equal(countPendingOutboxEntries([], NOW), 0);
});

test('countFailedOutboxEntries separates permanent failures from sendable pending entries', () => {
  const entries: EntryShape[] = [
    entry({ status: 'pending' }),
    entry({ status: 'in_flight', attempts: 1, inFlightUntil: NOW + 5_000 }),
    entry({ status: 'failed', attempts: 2, recoverable: true }),
    entry({ status: 'failed', attempts: 2 }),
    entry({ status: 'failed', attempts: 5, exhausted: true }),
    entry({ status: 'in_flight', attempts: 5, inFlightUntil: NOW - 1 }),
    entry({ status: 'in_flight', attempts: 5, inFlightUntil: NOW + 5_000 })
  ];
  assert.equal(countPendingOutboxEntries(entries, NOW), 5);
  assert.equal(countFailedOutboxEntries(entries, NOW), 3);
  assert.equal(countFailedOutboxEntries([], NOW), 0);
});

test('shared status surfaces failed outbox count separately and as an error even without an errorKind', () => {
  const view = describeHouseholdSyncStatus(
    {
      mode: 'shared',
      online: true,
      accountDid: 'did:plc:alice',
      pendingOutboxCount: 0,
      failedOutboxCount: 2
    },
    NOW
  );
  assert.equal(view.badge, 'Sync issue');
  assert.equal(view.tone, 'error');
  assert.match(view.headline, /Some changes didn’t sync/);
  assert.match(view.detail, /need attention/i);
  assert.equal(view.pendingLabel, '0 changes');
  assert.equal(view.failedOutboxCount, 2);
  assert.equal(view.hasFailedOutbox, true);
  assert.equal(view.failedLabel, '2 changes need attention');
  assert.equal(view.needsSignIn, false);
  assert.equal(view.canRefresh, true);

  const pendingView = describeHouseholdSyncStatus(
    { mode: 'shared', online: true, pendingOutboxCount: 1, failedOutboxCount: 0 },
    NOW
  );
  assert.equal(pendingView.badge, 'Connected');
  assert.equal(pendingView.hasFailedOutbox, false);
  assert.equal(pendingView.failedLabel, '0 changes');
});

test('pendingOutboxLabel pluralizes and clamps invalid input', () => {
  assert.equal(pendingOutboxLabel(0), '0 changes');
  assert.equal(pendingOutboxLabel(1), '1 change');
  assert.equal(pendingOutboxLabel(4), '4 changes');
  assert.equal(pendingOutboxLabel(-3), '0 changes');
  assert.equal(pendingOutboxLabel(Number.NaN), '0 changes');
  assert.equal(pendingOutboxLabel(2.9), '2 changes');
  assert.equal(failedOutboxLabel(0), '0 changes');
  assert.equal(failedOutboxLabel(1), '1 change needs attention');
  assert.equal(failedOutboxLabel(3), '3 changes need attention');
});

test('Settings copy distinguishes shared household storage/privacy from local-only', () => {
  const local = describeSettingsCopy({ sharedMode: false, dataProfile: 'prod' });
  assert.match(local.subtitle, /lives on this device/i);
  assert.equal(local.storedIn, 'This browser, on this device');
  assert.equal(local.storageKeyValue, 'pantry-prod-data-v1');
  assert.match(local.privacyTitle, /Private by default/);
  assert.match(local.privacyNote, /stay in this browser's local storage/);
  assert.doesNotMatch(local.privacyNote, /PDS/i);
  assert.match(local.backupNote, /move your pantry/i);
  assert.equal(local.importLabel, 'Import backup');
  assert.match(local.importDetail, /Replaces/);

  const devLocal = describeSettingsCopy({ sharedMode: false, dataProfile: 'dev' });
  assert.equal(devLocal.storageKeyValue, 'pantry-dev-data-v1');

  const shared = describeSettingsCopy({
    sharedMode: true,
    dataProfile: 'prod',
    origin: 'https://pantry.grrrck.xyz',
    spaceUri: 'at:space/did:plc:alice/xyz.grrrck.pantry.space/home'
  });
  assert.match(shared.subtitle, /synced to your household Space/i);
  assert.match(shared.storedIn, /shared cache/i);
  assert.match(shared.storedIn, /PDS/);
  assert.equal(shared.storageKeyLabel, 'Shared cache');
  assert.match(shared.storageKeyValue, /pantry-sync-v1/);
  assert.match(shared.storageNote, /not changed while household sync is on/i);
  assert.match(shared.storageNote, /pantry-prod-data-v1/);
  assert.match(shared.storageNote, /PDS host can read/i);
  assert.doesNotMatch(shared.subtitle, /lives on this device and works offline/i);
  assert.match(shared.privacyTitle, /Shared with your household/);
  assert.match(shared.privacyNote, /PDS provider|PDS host|PDS \(personal data server\)/i);
  assert.match(shared.privacyNote, /can read/);
  assert.match(shared.privacyNote, /no end-to-end encryption/i);
  assert.match(shared.privacyNote, /local-only mode keeps everything in this browser/i);
  assert.doesNotMatch(shared.privacyNote, /stay in this browser's local storage/i);
  assert.match(shared.backupNote, /folded household pantry/i);
  assert.match(shared.backupNote, /never deletes or rewrites another member/i);
  assert.match(shared.backupNote, /local-only mode/i);
  assert.equal(shared.importLabel, 'Import and merge backup');
  assert.match(shared.importDetail, /Merge/i);
  assert.match(shared.importSuccessTitle(2), /Merged 2 backup items/);
  assert.match(shared.importSuccessDetail, /never deletes or rewrites another member/i);
});

test('SettingsSheet binds shared copy and keeps reset actions local-only', () => {
  const settings = readFileSync(
    new URL('../src/components/SettingsSheet.svelte', import.meta.url),
    'utf8'
  );
  const app = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8');
  assert.match(settings, /import type \{[\s\S]*?HouseholdSyncMode/);
  assert.match(settings, /export let syncMode: HouseholdSyncMode = 'local-only'/);
  assert.match(settings, /\$: sharedMode = syncMode === 'shared'/);
  assert.match(settings, /describeSettingsCopy/);
  assert.match(settings, /subtitle=\{copy\.subtitle\}/);
  assert.match(settings, /copy\.storedIn/);
  assert.match(settings, /copy\.storageKeyLabel/);
  assert.match(settings, /copy\.privacyTitle/);
  assert.match(settings, /copy\.privacyNote/);
  assert.match(settings, /\{#if !sharedMode\}\s*<h3 class="spaced">Try or reset<\/h3>/);
  assert.match(settings, /copy\.backupNote/);
  assert.match(settings, /copy\.importLabel/);
  assert.match(settings, /copy\.importDetail/);
  assert.match(settings, /on:click=\{\(\) => importInput\.click\(\)\}/);
  assert.match(settings, /\(event\) => importData|on:change=\{importData\}/);
  assert.match(settings, /copy\.importSuccessTitle/);
  assert.doesNotMatch(
    settings,
    /\{#if !sharedMode\}\s*<button[^>]*on:click=\{\(\) => importInput\.click\(\)\}/,
    'shared-mode backup import is wired instead of hidden'
  );
  assert.match(app, /<SettingsSheet[\s\S]*?syncMode=\{syncStatus\.mode\}/);
});

test('formatLastSync handles missing, recent, and older timestamps deterministically', () => {
  assert.equal(formatLastSync(null, NOW), 'Not synced yet');
  assert.equal(formatLastSync(undefined, NOW), 'Not synced yet');
  assert.equal(formatLastSync(0, NOW), 'Not synced yet');
  assert.equal(formatLastSync(NOW + 5_000, NOW), 'Just now');
  assert.equal(formatLastSync(NOW - 10_000, NOW), 'Just now');
  assert.equal(formatLastSync(NOW - 60_000, NOW), '1 min ago');
  assert.equal(formatLastSync(NOW - 59 * 60_000, NOW), '59 min ago');
  assert.equal(formatLastSync(NOW - 60 * 60_000, NOW), '1 hr ago');
  assert.equal(formatLastSync(NOW - 23 * 60 * 60_000, NOW), '23 hr ago');
  assert.equal(formatLastSync(NOW - 24 * 60 * 60_000, NOW), 'Yesterday');
  assert.equal(formatLastSync(NOW - 3 * 24 * 60 * 60_000, NOW), '3 days ago');
});
