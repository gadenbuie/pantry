import type { RepositoryResult } from '../repository/pantryRepository.ts';
import type { PantryData, PantryItem } from '../types.ts';
import {
  SEED_MAX_QUANTITY,
  type SeedApplyResult,
  type SeedMode,
  type SeedSource,
  type SeedSourceItem
} from './seed.ts';

/**
 * Pure UI model and injectable boundary for the seed/merge choice shown after
 * a Space is created (authority) or a join is approved (member). It never
 * touches storage, browser globals, repositories, or the network.
 */
export type SeedChoiceRole = 'authority' | 'member';

export type SeedChoiceId = 'seed' | 'leave-empty' | 'merge' | 'start-from-shared';

export interface SeedSourceStats {
  /** Local item rows offered to the converter. */
  items: number;
  /** Sum of clamped local quantities across those rows. */
  units: number;
  /** Items whose local quantity is zero (metadata only on seed). */
  zeroQuantity: number;
}

export interface SeedChoiceRequest {
  role: SeedChoiceRole;
  choice: SeedChoiceId;
  mode: SeedMode;
  /** Read-only local pantry snapshot; the service must not mutate it. */
  source: SeedSource;
  /** Stable operation id, reused on retry for idempotency. */
  operationId: string;
}

/**
 * Injectable seed/merge boundary. An adapter forwards the request to the
 * landed `seedSharedPantry(repository, source, { mode, operationId })` for the
 * appropriate shared pantry repository; the UI itself never opens storage or
 * network connections.
 */
export interface SeedChoiceService {
  apply(request: SeedChoiceRequest): Promise<RepositoryResult<SeedApplyResult>>;
}

export interface SeedChoiceOutcome {
  role: SeedChoiceRole;
  choice: SeedChoiceId;
  mode: SeedMode | null;
  result: SeedApplyResult | null;
}

export interface SeedChoiceOptionView {
  id: SeedChoiceId;
  title: string;
  description: string;
  confirmLabel: string;
  workingLabel: string;
  mode: SeedMode | null;
  writes: boolean;
}

export interface SeedChoiceView {
  role: SeedChoiceRole;
  title: string;
  subtitle: string;
  countLabel: string;
  countsDetail: string;
  localSafetyNote: string;
  options: readonly SeedChoiceOptionView[];
}

export type SeedChoiceBlockReason =
  | 'no-service'
  | 'no-local-items'
  | 'no-choice'
  | 'invalid-choice'
  | 'busy'
  | 'offline';

export interface SeedChoiceBlockInput {
  wired: boolean;
  localCount: number;
  role: SeedChoiceRole;
  choice: SeedChoiceId | null;
  online?: boolean | null;
  busy?: boolean;
}

export type SeedChoiceErrorKind = 'offline' | 'storage' | 'invalid' | 'unavailable' | 'unknown';

export interface SeedChoiceErrorView {
  kind: SeedChoiceErrorKind;
  message: string;
  retryable: boolean;
}

export interface SeedChoiceSuccessView {
  headline: string;
  detail: string;
  stats: string[];
}

const ROLE_CHOICES: Record<SeedChoiceRole, readonly SeedChoiceId[]> = {
  authority: ['seed', 'leave-empty'],
  member: ['merge', 'start-from-shared']
};

function sourceItems(source: SeedSource | null | undefined): readonly (PantryItem | SeedSourceItem)[] {
  if (!source) return [];
  if (Array.isArray(source)) return source as readonly (PantryItem | SeedSourceItem)[];
  const items = (source as PantryData).items;
  return Array.isArray(items) ? (items as readonly (PantryItem | SeedSourceItem)[]) : [];
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

/** Count local item rows, clamped quantities, and zero-quantity rows. */
export function countSeedSource(source: SeedSource | null | undefined): SeedSourceStats {
  let items = 0;
  let units = 0;
  let zeroQuantity = 0;
  for (const item of sourceItems(source)) {
    if (!item || typeof item !== 'object') continue;
    items += 1;
    const raw = Number((item as { quantity?: unknown }).quantity);
    const quantity = Number.isFinite(raw)
      ? Math.min(SEED_MAX_QUANTITY, Math.max(0, Math.round(raw)))
      : 0;
    if (quantity === 0) zeroQuantity += 1;
    units += quantity;
  }
  return { items, units, zeroQuantity };
}

/** Choices available for a role, in display order. */
export function seedChoiceIds(role: SeedChoiceRole): readonly SeedChoiceId[] {
  return ROLE_CHOICES[role] ?? [];
}

export function isSeedChoiceForRole(role: SeedChoiceRole, choice: SeedChoiceId | null): boolean {
  return choice !== null && seedChoiceIds(role).includes(choice);
}

/** Converter mode for a choice, or null when the choice writes nothing. */
export function seedChoiceMode(choice: SeedChoiceId): SeedMode | null {
  if (choice === 'seed') return 'seed';
  if (choice === 'merge') return 'merge';
  return null;
}

export function seedChoiceWrites(choice: SeedChoiceId): boolean {
  return seedChoiceMode(choice) !== null;
}

export function seedChoiceCountLabel(stats: SeedSourceStats): string {
  return `${stats.items} local ${plural(stats.items, 'item')} · ${stats.units} ${plural(stats.units, 'unit')}`;
}

/** Complete, serializable copy and options for the choice screen. */
export function describeSeedChoice(
  role: SeedChoiceRole,
  source: SeedSource | null | undefined
): SeedChoiceView {
  const stats = countSeedSource(source);
  const items = stats.items;
  const summary = seedChoiceCountLabel(stats);
  const localSafetyNote =
    'Your local-only pantry is kept in this browser on this device and is never silently discarded. Export a backup from Settings anytime.';
  if (role === 'authority') {
    return {
      role,
      title: 'Set up the household pantry',
      subtitle:
        'Choose what goes into your new household Space. You can keep using your local pantry either way.',
      countLabel: summary,
      countsDetail: `${items} ${plural(items, 'item')} found in this browser’s local pantry.`,
      localSafetyNote,
      options: [
        {
          id: 'seed',
          title: 'Seed the household pantry',
          description: `Copy your ${summary} into the new household Space as the starting stock. Local-only data is not changed.`,
          confirmLabel: 'Seed household pantry',
          workingLabel: 'Seeding household pantry…',
          mode: 'seed',
          writes: true
        },
        {
          id: 'leave-empty',
          title: 'Leave the household pantry empty',
          description:
            'Start the shared pantry with no items. Your local pantry stays on this device and is not changed.',
          confirmLabel: 'Leave shared pantry empty',
          workingLabel: 'Leaving shared pantry empty…',
          mode: null,
          writes: false
        }
      ]
    };
  }
  return {
    role,
    title: 'Choose how to use the shared pantry',
    subtitle:
      'You joined the household Space. Choose how your local pantry and the shared pantry meet.',
    countLabel: summary,
    countsDetail: `${items} ${plural(items, 'item')} found in this browser’s local pantry.`,
    localSafetyNote,
    options: [
      {
        id: 'merge',
        title: 'Merge your local items',
        description: `Add your ${summary} to the shared pantry. Existing shared items keep their details and gain your quantities. Local-only data is not changed.`,
        confirmLabel: 'Merge local items',
        workingLabel: 'Merging local items…',
        mode: 'merge',
        writes: true
      },
      {
        id: 'start-from-shared',
        title: 'Start from the shared pantry',
        description:
          'Use the shared pantry as it is now. Your local items are not imported and are not deleted from this device.',
        confirmLabel: 'Start from shared pantry',
        workingLabel: 'Starting from shared pantry…',
        mode: null,
        writes: false
      }
    ]
  };
}

/**
 * Why confirm is unavailable, or null when the current choice can proceed.
 * An explicit valid choice is always required before anything runs.
 */
export function seedChoiceBlockReason(input: SeedChoiceBlockInput): SeedChoiceBlockReason | null {
  if (!input.wired) return 'no-service';
  if (input.localCount <= 0) return 'no-local-items';
  if (!input.choice) return 'no-choice';
  if (!isSeedChoiceForRole(input.role, input.choice)) return 'invalid-choice';
  if (input.busy) return 'busy';
  if (input.online === false && seedChoiceWrites(input.choice)) return 'offline';
  return null;
}

export function seedChoiceBlockMessage(reason: SeedChoiceBlockReason | null): string | null {
  switch (reason) {
    case 'no-service':
      return 'Seed and merge choice isn’t connected on this device yet. Your local pantry is unchanged.';
    case 'no-local-items':
      return 'There are no local items to add to the household pantry.';
    case 'no-choice':
      return 'Choose one option before confirming.';
    case 'invalid-choice':
      return 'That option isn’t available for this household role.';
    case 'busy':
      return 'Adding items to the household pantry…';
    case 'offline':
      return 'You’re offline. Reconnect to add local items to the household pantry; your local pantry is unchanged.';
    default:
      return null;
  }
}

/** Generate a stable-enough operation id (bounded for movement batchId limits). */
export function createSeedOperationId(
  now: number = Date.now(),
  random: () => number = Math.random
): string {
  const stamp = Math.max(0, Math.floor(now)).toString(36);
  const noise = Math.floor(Math.max(0, Math.min(0.999999999, random())) * 0xffffffff)
    .toString(36)
    .padStart(6, '0');
  return `seed-${stamp}-${noise}`.slice(0, 80);
}

/** Safe error copy for a failed service result or thrown error. */
export function describeSeedChoiceError(
  error: unknown,
  options: { online?: boolean | null } = {}
): SeedChoiceErrorView {
  if (options.online === false) {
    return {
      kind: 'offline',
      message:
        'You’re offline. Reconnect to add local items to the household pantry; your local pantry is unchanged.',
      retryable: true
    };
  }
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : null;
  switch (code) {
    case 'storage':
      return {
        kind: 'storage',
        message:
          'Couldn’t save the household pantry change on this device. Your local pantry is unchanged; try again.',
        retryable: true
      };
    case 'invalid-input':
      return {
        kind: 'invalid',
        message:
          'These local items couldn’t be converted for the household pantry. Your local pantry is unchanged.',
        retryable: false
      };
    case 'conflict':
      return {
        kind: 'unknown',
        message:
          'The household pantry changed while adding items. Try again; your local pantry is unchanged.',
        retryable: true
      };
    case 'unavailable':
      return {
        kind: 'unavailable',
        message:
          'Household sync isn’t connected on this device yet. Your local pantry is unchanged and local-only mode still works.',
        retryable: false
      };
    case 'unsupported':
      return {
        kind: 'unavailable',
        message:
          'This device can’t save the shared pantry change. Your local pantry is unchanged.',
        retryable: false
      };
    default:
      return {
        kind: 'unknown',
        message:
          'Couldn’t add items to the household pantry. Your local pantry is unchanged; try again.',
        retryable: true
      };
  }
}

/** Success copy and count chips for a completed choice. */
export function describeSeedChoiceSuccess(
  choice: SeedChoiceId,
  result: SeedApplyResult | null = null
): SeedChoiceSuccessView {
  const localNote = 'Your local pantry is still saved on this device.';
  if (choice === 'leave-empty') {
    return {
      headline: 'Household pantry left empty',
      detail: `No local items were added to the shared pantry. ${localNote}`,
      stats: []
    };
  }
  if (choice === 'start-from-shared') {
    return {
      headline: 'Starting from the shared pantry',
      detail: `Your local items were not imported or deleted. ${localNote}`,
      stats: []
    };
  }
  const seeded = choice === 'seed';
  if (!result) {
    return {
      headline: seeded ? 'Household pantry seeded' : 'Local items merged',
      detail: `Your choice was applied to the household pantry. ${localNote}`,
      stats: []
    };
  }
  const stats = [
    `${result.items} ${plural(result.items, 'item')} processed`,
    `${result.createdItems} new`,
    `${result.mergedItems} matched existing`,
    `${result.movements} stock ${plural(result.movements, 'movement')}`,
    `${result.unitsAdded} ${plural(result.unitsAdded, 'unit')} added`
  ];
  if (result.alreadyApplied || result.applied === false) {
    return {
      headline: seeded ? 'Local pantry already seeded' : 'Local items already merged',
      detail: `This choice was already completed earlier, so nothing new was added. ${localNote}`,
      stats
    };
  }
  if (result.items === 0) {
    return {
      headline: 'Nothing to add',
      detail: `There were no local items to add to the household pantry. ${localNote}`,
      stats
    };
  }
  if (seeded) {
    return {
      headline: 'Household pantry seeded',
      detail: `${result.createdItems} new and ${result.mergedItems} matched ${plural(result.items, 'item')} are now in the household pantry. ${localNote}`,
      stats
    };
  }
  return {
    headline: 'Local items merged',
    detail: `Added ${result.createdItems} new ${plural(result.createdItems, 'item')} and matched ${result.mergedItems} existing ${plural(result.mergedItems, 'item')}, adding ${result.unitsAdded} ${plural(result.unitsAdded, 'unit')}. ${localNote}`,
    stats
  };
}

export function seedChoiceRoleLabel(role: SeedChoiceRole): string {
  return role === 'authority' ? 'Space authority' : 'Household member';
}
