import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  countSeedSource,
  createSeedOperationId,
  describeSeedChoice,
  describeSeedChoiceError,
  describeSeedChoiceSuccess,
  isSeedChoiceForRole,
  seedChoiceBlockMessage,
  seedChoiceBlockReason,
  seedChoiceCountLabel,
  seedChoiceIds,
  seedChoiceMode,
  seedChoiceRoleLabel,
  seedChoiceWrites
} from '../src/lib/sync/seedChoice.ts';
import type { SeedApplyResult } from '../src/lib/sync/seed.ts';
import type { PantryData, PantryItem } from '../src/lib/types.ts';

function item(patch: Partial<PantryItem> & { name: string; quantity: number }): PantryItem {
  return {
    id: patch.id ?? `local-${patch.name}`,
    name: patch.name,
    brand: patch.brand ?? '',
    size: patch.size ?? '',
    image: patch.image ?? '',
    ...(patch.barcode ? { barcode: patch.barcode } : {}),
    quantity: patch.quantity,
    lowThreshold: patch.lowThreshold ?? 0,
    createdAt: patch.createdAt ?? 100,
    updatedAt: patch.updatedAt ?? 200
  };
}

function applyResult(patch: Partial<SeedApplyResult> = {}): SeedApplyResult {
  return {
    items: 3,
    createdItems: 2,
    mergedItems: 1,
    movements: 3,
    unitsAdded: 7,
    zeroQuantityItems: 0,
    applied: true,
    alreadyApplied: false,
    ...patch
  };
}

test('countSeedSource accepts PantryData and item arrays without mutating them', () => {
  const items = [
    item({ name: 'Oats', quantity: 3 }),
    item({ name: 'Empty jar', quantity: 0 }),
    item({ name: 'Rounded', quantity: 2.6 as number }),
    item({ name: 'Too many', quantity: 50_000 }),
    item({ name: 'Invalid', quantity: Number.NaN })
  ];
  const data: PantryData = { version: 1, items, movements: [] };
  const before = JSON.stringify(data);

  assert.deepEqual(countSeedSource(data), {
    items: 5,
    units: 3 + 0 + 3 + 9999 + 0,
    zeroQuantity: 2
  });
  assert.deepEqual(countSeedSource(items), countSeedSource(data));
  assert.deepEqual(countSeedSource([]), { items: 0, units: 0, zeroQuantity: 0 });
  assert.deepEqual(countSeedSource(null), { items: 0, units: 0, zeroQuantity: 0 });
  assert.equal(JSON.stringify(data), before, 'source snapshot is read-only');
  assert.equal(seedChoiceCountLabel({ items: 1, units: 1, zeroQuantity: 0 }), '1 local item · 1 unit');
  assert.equal(seedChoiceCountLabel({ items: 3, units: 5, zeroQuantity: 1 }), '3 local items · 5 units');
});

test('authority and member choices map to the seed/merge modes and preserve local data in copy', () => {
  const data: PantryData = {
    version: 1,
    items: [item({ name: 'Oats', quantity: 2 }), item({ name: 'Rice', quantity: 1 })],
    movements: []
  };

  assert.deepEqual(seedChoiceIds('authority'), ['seed', 'leave-empty']);
  assert.deepEqual(seedChoiceIds('member'), ['merge', 'start-from-shared']);
  assert.equal(seedChoiceMode('seed'), 'seed');
  assert.equal(seedChoiceMode('merge'), 'merge');
  assert.equal(seedChoiceMode('leave-empty'), null);
  assert.equal(seedChoiceMode('start-from-shared'), null);
  assert.equal(seedChoiceWrites('seed'), true);
  assert.equal(seedChoiceWrites('merge'), true);
  assert.equal(seedChoiceWrites('leave-empty'), false);
  assert.equal(seedChoiceWrites('start-from-shared'), false);

  const authority = describeSeedChoice('authority', data);
  assert.equal(authority.role, 'authority');
  assert.equal(authority.options.length, 2);
  assert.deepEqual(authority.options.map((option) => option.id), ['seed', 'leave-empty']);
  assert.equal(authority.options[0].mode, 'seed');
  assert.equal(authority.options[1].mode, null);
  assert.match(authority.countLabel, /2 local items · 3 units/);
  assert.match(authority.localSafetyNote, /kept in this browser/);
  assert.match(authority.localSafetyNote, /never silently discarded/);
  assert.match(authority.localSafetyNote, /backup/);
  for (const option of authority.options) {
    assert.match(option.description, /Local|local/);
    assert.ok(option.confirmLabel.length > 0);
    assert.ok(option.workingLabel.length > 0);
  }

  const member = describeSeedChoice('member', data);
  assert.equal(member.role, 'member');
  assert.deepEqual(member.options.map((option) => option.id), ['merge', 'start-from-shared']);
  assert.equal(member.options[0].mode, 'merge');
  assert.equal(member.options[1].mode, null);
  assert.match(member.options[1].description, /not imported and are not deleted/);
  assert.match(member.localSafetyNote, /never silently discarded/);
  assert.equal(seedChoiceRoleLabel('authority'), 'Space authority');
  assert.equal(seedChoiceRoleLabel('member'), 'Household member');
});

test('explicit valid choice is required and offline blocks only writing choices', () => {
  const base = {
    wired: true,
    localCount: 2,
    role: 'authority' as const,
    choice: 'seed' as const,
    online: true,
    busy: false
  };

  assert.equal(seedChoiceBlockReason({ ...base, wired: false }), 'no-service');
  assert.equal(seedChoiceBlockReason({ ...base, localCount: 0 }), 'no-local-items');
  assert.equal(seedChoiceBlockReason({ ...base, choice: null }), 'no-choice');
  assert.equal(seedChoiceBlockReason({ ...base, choice: 'merge' }), 'invalid-choice');
  assert.equal(seedChoiceBlockReason({ ...base, role: 'member' as const }), 'invalid-choice');
  assert.equal(seedChoiceBlockReason({ ...base, busy: true }), 'busy');
  assert.equal(seedChoiceBlockReason({ ...base, online: false }), 'offline');
  assert.equal(
    seedChoiceBlockReason({ ...base, choice: 'leave-empty', online: false }),
    null,
    'leaving the shared pantry empty needs no network'
  );
  assert.equal(
    seedChoiceBlockReason({
      ...base,
      role: 'member',
      choice: 'merge',
      online: false
    }),
    'offline'
  );
  assert.equal(
    seedChoiceBlockReason({
      ...base,
      role: 'member',
      choice: 'start-from-shared',
      online: false
    }),
    null,
    'starting from shared needs no network'
  );
  assert.equal(seedChoiceBlockReason(base), null);
  assert.equal(seedChoiceBlockReason({ ...base, role: 'member', choice: 'merge' }), null);

  assert.equal(isSeedChoiceForRole('member', 'merge'), true);
  assert.equal(isSeedChoiceForRole('member', 'seed'), false);
  assert.equal(isSeedChoiceForRole('authority', null), false);
  assert.match(seedChoiceBlockMessage('no-choice') ?? '', /Choose one option/);
  assert.match(seedChoiceBlockMessage('offline') ?? '', /local pantry is unchanged/);
  assert.equal(seedChoiceBlockMessage(null), null);
});

test('createSeedOperationId is deterministic, bounded, and retry-safe input', () => {
  const a = createSeedOperationId(1_700_000_000_000, () => 0.5);
  const b = createSeedOperationId(1_700_000_000_000, () => 0.5);
  const c = createSeedOperationId(1_700_000_000_001, () => 0.5);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^seed-[a-z0-9]+-[a-z0-9]+$/);
  assert.ok(a.length <= 80);
  assert.ok(createSeedOperationId(Number.MAX_SAFE_INTEGER, () => 0.999999999).length <= 80);
  assert.equal(createSeedOperationId(0, () => 0), 'seed-0-000000');
});

test('describeSeedChoiceError gives safe offline and repository error copy', () => {
  const offline = describeSeedChoiceError(new Error('boom'), { online: false });
  assert.equal(offline.kind, 'offline');
  assert.equal(offline.retryable, true);
  assert.match(offline.message, /local pantry is unchanged/);

  for (const code of ['storage', 'invalid-input', 'unavailable', 'conflict', 'unsupported', 'weird']) {
    const view = describeSeedChoiceError({ code, message: 'internal detail' });
    assert.equal(view.message.includes('internal detail'), false, `${code} does not leak raw detail`);
    assert.match(view.message, /local pantry is unchanged|local-only mode still works/i);
  }
  assert.equal(describeSeedChoiceError({ code: 'storage', message: 'x' }).kind, 'storage');
  assert.equal(describeSeedChoiceError({ code: 'invalid-input', message: 'x' }).retryable, false);
  assert.equal(describeSeedChoiceError({ code: 'unavailable', message: 'x' }).kind, 'unavailable');
  assert.equal(describeSeedChoiceError(new Error('network down')).kind, 'unknown');
  assert.equal(describeSeedChoiceError(null).retryable, true);
});

test('describeSeedChoiceSuccess reports counts and keeps local data copy for every choice', () => {
  const seeded = describeSeedChoiceSuccess('seed', applyResult());
  assert.equal(seeded.headline, 'Household pantry seeded');
  assert.match(seeded.detail, /7 units|1 new and|2 new and 1 matched/);
  assert.match(seeded.detail, /local pantry is still saved/);
  assert.deepEqual(seeded.stats, [
    '3 items processed',
    '2 new',
    '1 matched existing',
    '3 stock movements',
    '7 units added'
  ]);

  const merged = describeSeedChoiceSuccess('merge', applyResult({ unitsAdded: 1, createdItems: 0 }));
  assert.equal(merged.headline, 'Local items merged');
  assert.match(merged.detail, /0 new items/);
  assert.match(merged.detail, /1 unit/);

  const already = describeSeedChoiceSuccess('seed', applyResult({ applied: false, alreadyApplied: true }));
  assert.equal(already.headline, 'Local pantry already seeded');
  assert.match(already.detail, /nothing new was added/);
  assert.match(already.detail, /local pantry is still saved/);

  const alreadyMerged = describeSeedChoiceSuccess('merge', applyResult({ applied: false, alreadyApplied: true }));
  assert.equal(alreadyMerged.headline, 'Local items already merged');

  const empty = describeSeedChoiceSuccess('seed', applyResult({ items: 0, createdItems: 0, mergedItems: 0, movements: 0, unitsAdded: 0 }));
  assert.equal(empty.headline, 'Nothing to add');
  assert.match(empty.detail, /local pantry is still saved/);

  const leaveEmpty = describeSeedChoiceSuccess('leave-empty');
  assert.equal(leaveEmpty.headline, 'Household pantry left empty');
  assert.match(leaveEmpty.detail, /local pantry is still saved/);
  assert.deepEqual(leaveEmpty.stats, []);

  const startShared = describeSeedChoiceSuccess('start-from-shared');
  assert.equal(startShared.headline, 'Starting from the shared pantry');
  assert.match(startShared.detail, /not imported or deleted/);
  assert.match(startShared.detail, /local pantry is still saved/);
  assert.deepEqual(startShared.stats, []);
});

test('SeedChoiceDialog stays unwired-safe, explicit-choice, and borderless', () => {
  const source = readFileSync(
    new URL('../src/components/SeedChoiceDialog.svelte', import.meta.url),
    'utf8'
  );
  assert.match(source, /type SeedChoiceService/);
  assert.match(source, /export let service: SeedChoiceService \| null = null/);
  assert.match(source, /\{#if !wired\}/);
  assert.match(source, /isn’t connected on this device yet/);
  assert.match(source, /local pantry is unchanged/);
  assert.match(source, /stats\.items <= 0/);
  assert.match(source, /seedChoiceBlockReason/);
  assert.match(source, /disabled=\{blockReason !== null\}/);
  assert.match(source, /type="radio"/);
  assert.match(source, /on:change=\{\(\) => selectChoice\(option\.id\)\}/);
  assert.match(source, /if \(!selected \|\| phase === 'submitting'\) return;/);
  assert.match(source, /if \(blockReason !== null\) return;/);
  assert.match(source, /const mode = seedChoiceMode\(choice\);/);
  assert.match(source, /if \(!mode\) \{[\s\S]*?phase = 'done';[\s\S]*?return;\s*\}/);
  assert.match(source, /await service\.apply\(\{/);
  assert.match(source, /operationId: runOperationId/);
  assert.match(source, /phase === 'submitting'/);
  assert.match(source, /phase === 'done' && successView/);
  assert.match(source, /phase === 'error' && errorView/);
  assert.match(source, /\{#if !effectiveOnline\}/);
  assert.match(source, /Try again/);
  assert.match(source, /Cancel/);
  assert.match(source, /Done/);
  assert.match(source, /role="status"/);
  assert.match(source, /role="alert"/);
  assert.match(source, /aria-busy=/);
  assert.match(source, /view\.localSafetyNote/);
  assert.match(source, /view\.countLabel/);
  assert.match(source, /\.choice-close \{[\s\S]*?width: 44px;[\s\S]*?height: 44px;/);
  assert.match(source, /\.choice-actions > button \{ flex: 1 1 140px; min-height: 48px; \}/);
  assert.doesNotMatch(source, /border:\s*1px/, 'borderless design: no fingernail borders');
  assert.doesNotMatch(
    source,
    /seedSharedPantry|localStorage|sessionStorage|fetch\(|SharedPantryRepository|XMLHttpRequest/,
    'dialog never touches storage, repositories, or network directly'
  );
});

test('Settings Household sync mounts SeedChoiceDialog after create/approval via injectable props', () => {
  const section = readFileSync(
    new URL('../src/components/HouseholdSyncSection.svelte', import.meta.url),
    'utf8'
  );
  const settings = readFileSync(
    new URL('../src/components/SettingsSheet.svelte', import.meta.url),
    'utf8'
  );
  assert.match(section, /import SeedChoiceDialog/);
  assert.match(section, /import \{ countSeedSource \}/);
  assert.match(section, /export let seedService: SeedChoiceService \| null = null/);
  assert.match(section, /export let seedLocalItems: SeedSource = \[\]/);
  assert.match(section, /export let seedOnline: boolean \| null = null/);
  assert.match(section, /async function handleSpaceCreated\(space: CreatedSpace\)[\s\S]*?if \(onSpaceCreated\) await onSpaceCreated\(space\);[\s\S]*?offerSeedChoice\('authority'/);
  assert.match(section, /async function handleJoinApproved\(context: JoinApprovalContext\)[\s\S]*?if \(onJoinApproved\) await onJoinApproved\(context\);[\s\S]*?offerSeedChoice\('member'/);
  assert.match(section, /const authorityReconnect = context\?\.did === context\?\.invite\?\.authority;/);
  assert.match(section, /if \(!authorityReconnect\) \{\s*offerSeedChoice\('member'/);
  assert.match(section, /onSpaceCreated=\{handleSpaceCreated\}/);
  assert.match(section, /onApproved=\{handleJoinApproved\}/);
  assert.match(section, /<SeedChoiceDialog[\s\S]*?role=\{seedDialogRole\}[\s\S]*?localItems=\{seedLocalItems\}[\s\S]*?service=\{seedService\}[\s\S]*?online=\{seedOnline\}[\s\S]*?onClose=\{closeSeedChoice\}/);
  assert.match(section, /if \(countSeedSource\(seedLocalItems\)\.items <= 0\) return;/);
  assert.match(section, /if \(key && seedOfferedKey === key\) return;/);
  assert.match(section, /export let seedOpen = false/);
  assert.match(section, /canSeed = Boolean\(seedService\)/);
  assert.match(section, /seedLabel = seedOpen \? 'Hide seed\/merge choice' : 'Seed\/merge local items'/);
  assert.match(section, /disabled=\{!canSeed\}/);
  assert.match(section, /on:click=\{\(\) => \(seedOpen = !seedOpen\)\}/);
  assert.match(section, /aria-controls=\{canSeed && seedOpen \? 'household-seed-choice' : undefined\}/);
  assert.match(section, /function inferSeedRole\(\): SeedChoiceRole/);
  assert.match(section, /function closeSeedChoice\(\): void \{\s*seedOpen = false;\s*seedRole = null;\s*\}/);
  assert.match(
    section,
    /function offerSeedChoice\(role: SeedChoiceRole, key: string\): void \{[\s\S]*?if \(key && seedOfferedKey === key\) return;[\s\S]*?seedRole = role;\s*seedOpen = true;/,
    'auto-offer still suppresses repeats by context key but opens the bindable dialog'
  );
  assert.match(settings, /import type \{ SeedChoiceService \}/);
  assert.match(settings, /export let seedService: SeedChoiceService \| null = null/);
  assert.match(settings, /export let seedLocalItems: SeedSource \| null = null/);
  assert.match(settings, /export let seedOpen = false/);
  assert.match(settings, /\{seedService\}[\s\S]*?seedLocalItems=\{seedLocalItems \?\? \$pantry\}[\s\S]*?\{seedOnline\}[\s\S]*?\{seedOperationId\}[\s\S]*?bind:seedOpen/);
});

test('seed/merge choice can reopen from Settings without repeating the automatic offer', () => {
  const section = readFileSync(
    new URL('../src/components/HouseholdSyncSection.svelte', import.meta.url),
    'utf8'
  );
  assert.match(section, /Seed\/merge local items/);
  assert.match(section, /Seed\/merge choice isn’t connected on this device yet/);
  assert.match(section, /\{#if seedOpen\}/);
  assert.match(
    section,
    /<SeedChoiceDialog[\s\S]*?role=\{seedDialogRole\}[\s\S]*?onClose=\{closeSeedChoice\}/,
    'manual and automatic openings share the reopenable dialog state'
  );
  assert.match(section, /seedDialogRole = seedRole \?\? inferSeedRole\(\)/);
  assert.match(section, /if \(!seedOpen && seedRole !== null\) seedRole = null;/);
  assert.match(section, /SeedChoiceDialog[\s\S]*?onClose=\{closeSeedChoice\}/);
});
