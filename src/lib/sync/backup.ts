import type { DataProfile } from '../profile.ts';
import type { PantryData } from '../types.ts';
import { sanitizeData } from '../repository/localPantryRepository.ts';
import { fail, ok, type RepositoryResult } from '../repository/pantryRepository.ts';
import type { SharedPantryReadRepository } from '../repository/sharedPantryRepository.ts';
import { seedSharedPantry, type SeedApplyResult } from './seed.ts';

/**
 * Copy for the shared-mode backup UI explaining what a shared backup contains
 * and what restoring it does to the household pantry.
 */
export const SHARED_BACKUP_GUIDANCE =
  'A shared pantry backup is a snapshot of the folded household pantry at export time. Restoring it merges your items and quantities into the shared pantry and never deletes or rewrites another member’s records.';

/**
 * Shared-mode JSON backup: the existing `PantryData` shape plus the same
 * `exportedAt` timestamp and profile used by the local Settings export.
 */
export type SharedBackup = PantryData & {
  exportedAt: string;
  profile: DataProfile;
};

export type SharedBackupExportOptions = {
  profile: DataProfile;
  /** Injectable clock for deterministic exports. */
  now?: Date | number | string;
};

export type SharedBackupRestoreOptions = {
  /** Stable caller operation id forwarded to the idempotent seed/merge converter. */
  operationId: string;
  /** Injectable clock in milliseconds (number or function). */
  now?: number | (() => number);
  /** Injectable 10-byte random source for deterministic manual item keys in tests. */
  random?: (length: number) => Uint8Array;
};

export type SharedBackupRestoreResult = {
  /** Sanitized backup data parsed from the file (not yet applied elsewhere). */
  data: PantryData;
  /** Idempotent merge result from the shared seed/merge converter. */
  seed: SeedApplyResult;
};

function assertProfile(profile: unknown): asserts profile is DataProfile {
  if (profile !== 'dev' && profile !== 'prod') {
    throw new Error(`Invalid backup profile: ${String(profile)}`);
  }
}

function toDate(now: Date | number | string | undefined): Date {
  if (now === undefined) return new Date();
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new Error('Invalid backup timestamp');
  return date;
}

/**
 * Pure export of a folded pantry view as backup JSON metadata. The source data
 * is copied, never mutated.
 */
export function createSharedBackup(
  data: PantryData,
  options: SharedBackupExportOptions
): SharedBackup {
  if (!data || !Array.isArray(data.items) || !Array.isArray(data.movements)) {
    throw new Error('Invalid pantry view for backup');
  }
  assertProfile(options?.profile);
  const date = toDate(options.now);
  return {
    version: 1,
    items: data.items.map((item) => ({ ...item })),
    movements: data.movements.map((movement) => ({ ...movement })),
    exportedAt: date.toISOString(),
    profile: options.profile
  };
}

/** Filename matching the local Settings backup naming (`pantry-{profile}-backup-{date}.json`). */
export function sharedBackupFilename(
  profile: DataProfile,
  now?: Date | number | string
): string {
  assertProfile(profile);
  const date = toDate(now).toISOString().slice(0, 10);
  return `pantry-${profile}-backup-${date}.json`;
}

/** Pretty-print backup JSON the way the existing Settings export does. */
export function serializeSharedBackup(backup: SharedBackup): string {
  return JSON.stringify(backup, null, 2);
}

/**
 * Export the currently cached folded shared pantry view, no network required.
 * Uses the repository's strict read so a storage failure rejects instead of
 * exporting an empty or partial backup.
 */
export async function exportSharedPantryBackup(
  repository: Pick<SharedPantryReadRepository, 'loadViewStrict'>,
  options: SharedBackupExportOptions
): Promise<SharedBackup> {
  const view = await repository.loadViewStrict();
  return createSharedBackup(view.data, options);
}

/**
 * Parse backup JSON (text or an already-parsed object) with the existing local
 * backup sanitizer. Returns null for malformed JSON or data without items.
 */
export function parseSharedBackup(input: unknown): PantryData | null {
  let raw = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch {
      return null;
    }
  }
  try {
    return sanitizeData(raw);
  } catch {
    return null;
  }
}

/**
 * Restore a JSON backup into a shared pantry by merging the sanitized items
 * through the local-to-shared seed/merge converter.
 *
 * Restore only adds records authored by the current account: existing shared
 * items receive a quantity movement while keeping their existing metadata,
 * new items create metadata plus an opening movement, and no cached or
 * outbox record from another member is ever deleted or rewritten. Movement
 * history in the exported folded view is not replayed; current item
 * quantities are merged instead.
 */
export async function restoreSharedBackup(
  repository: Parameters<typeof seedSharedPantry>[0],
  input: unknown,
  options: SharedBackupRestoreOptions
): Promise<RepositoryResult<SharedBackupRestoreResult>> {
  const data = parseSharedBackup(input);
  if (!data) {
    return fail<SharedBackupRestoreResult>('invalid-input', 'Invalid pantry backup JSON');
  }
  const result = await seedSharedPantry(repository, data, {
    mode: 'merge',
    operationId: options?.operationId ?? '',
    ...(options?.now !== undefined ? { now: options.now } : {}),
    ...(options?.random ? { random: options.random } : {})
  });
  if (!result.ok) {
    return result.error.cause !== undefined
      ? fail<SharedBackupRestoreResult>(result.error.code, result.error.message, result.error.cause)
      : fail<SharedBackupRestoreResult>(result.error.code, result.error.message);
  }
  return ok<SharedBackupRestoreResult>({ data, seed: result.value });
}
