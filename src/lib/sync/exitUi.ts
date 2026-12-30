import type { DataProfile } from '../profile.ts';
import type { RepositoryResult } from '../repository/pantryRepository.ts';
import type { SharedPantryRepository } from '../repository/sharedPantryRepository.ts';
import {
  SHARED_BACKUP_GUIDANCE,
  exportSharedPantryBackup,
  parseSharedBackup,
  serializeSharedBackup,
  sharedBackupFilename,
  type SharedBackup
} from './backup.ts';
import {
  exportOwnRecords,
  ownRecordsFilename,
  parseOwnRecordsBackup,
  reSeedNewSpace,
  serializeOwnRecordsBackup,
  type ExportOwnRecordsOptions,
  type FoldedViewSource,
  type OwnRecordsBackup
} from './exit.ts';
import { createSeedOperationId } from './seedChoice.ts';
import type { SeedApplyResult } from './seed.ts';

/**
 * Pure UI model, copy, download helpers, and injectable service boundary for
 * leaving household sync. It never opens storage or network connections on its
 * own and never deletes local pantry data.
 */
export type LeaveSyncMode = 'local-only' | 'signed-out' | 'shared';

export type LeaveSyncAction = 'backup' | 'own-records' | 'leave' | 'reseed';

/**
 * Injectable exit boundary. The default adapter created by
 * `createLeaveSyncService` forwards to the landed backup/exit helpers; callers
 * may also supply their own implementation (for previews, tests, or a
 * different repository wiring).
 */
export interface LeaveSyncService {
  /** Export the folded household view offline from cache as a shared backup. */
  exportFoldedBackup(): Promise<SharedBackup>;
  /** Export only records authored by the signed-in account. */
  exportOwnRecords(): Promise<OwnRecordsBackup>;
  /** Re-seed a new Space repository from the current folded view. */
  reSeedNewSpace(options: { operationId: string }): Promise<RepositoryResult<SeedApplyResult>>;
}

export interface LeaveSyncServiceOptions {
  profile: DataProfile;
  /** Shared read repository for the folded backup and re-seed view source. */
  repository: Pick<SharedPantryRepository, 'loadViewStrict'>;
  /** Store/scope (+ optional transport/agent) used by the own-records export. */
  ownRecords: Omit<ExportOwnRecordsOptions, 'profile' | 'now'>;
  /**
   * Repository for a newly created Space. When absent, re-seed returns an
   * `unavailable` result and the UI explains that a new Space is needed first.
   */
  newSpaceRepository?: SharedPantryRepository | null;
  /** Folded view source for re-seed; defaults to `repository`. */
  foldedViewSource?: FoldedViewSource;
  /** Injectable clock so both export filenames/timestamps are deterministic. */
  now?: () => Date | number | string;
}

/** Build the default exit service over the landed backup/exit helpers. */
export function createLeaveSyncService(options: LeaveSyncServiceOptions): LeaveSyncService {
  const { profile, repository, ownRecords, newSpaceRepository } = options;
  const now = options.now ?? (() => new Date());
  return {
    exportFoldedBackup() {
      return exportSharedPantryBackup(repository, { profile, now: now() });
    },
    exportOwnRecords() {
      return exportOwnRecords({ ...ownRecords, profile, now: now() });
    },
    async reSeedNewSpace({ operationId }) {
      if (!newSpaceRepository) {
        return {
          ok: false,
          error: {
            code: 'unavailable',
            message: 'A new household Space is needed before it can be seeded.'
          }
        };
      }
      const source = options.foldedViewSource ?? repository;
      return reSeedNewSpace(newSpaceRepository, source, { operationId, now: Date.now() });
    }
  };
}

export interface LeaveSyncViewInput {
  mode?: LeaveSyncMode | null;
  accountDid?: string | null;
  spaceUri?: string | null;
  pdsHost?: string | null;
  signedIn?: boolean;
  hasSignOut?: boolean;
}

export interface LeaveSyncView {
  mode: LeaveSyncMode;
  title: string;
  subtitle: string;
  localNote: string;
  pdsNote: string;
  recoveryNote: string;
  backupNote: string;
  ownRecordsNote: string;
  signOutNote: string;
  signedIn: boolean;
  accountDid: string | null;
  spaceUri: string | null;
  pdsHost: string | null;
  canSignOut: boolean;
  signOutLabel: string;
  confirmTitle: string;
  confirmDetail: string;
  confirmLabel: string;
  cancelLabel: string;
  leftHeadline: string;
  leftDetail: string;
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Copy and state for the leave/sign-out sheet. No browser or network access. */
export function describeLeaveSync(input: LeaveSyncViewInput = {}): LeaveSyncView {
  const mode: LeaveSyncMode =
    input.mode === 'shared' || input.mode === 'signed-out' ? input.mode : 'local-only';
  const accountDid = nonEmpty(input.accountDid);
  const spaceUri = nonEmpty(input.spaceUri);
  const pdsHost = nonEmpty(input.pdsHost);
  const signedIn = input.signedIn ?? (mode === 'shared' && accountDid !== null);
  const canSignOut =
    mode === 'shared' && signedIn && (input.hasSignOut === true || input.hasSignOut === undefined);
  const pdsNote = pdsHost
    ? `Household records in this Space are stored on your PDS host (${pdsHost}). The PDS host can read them; there is no end-to-end encryption in v1.`
    : 'Household records in this Space are stored on each member’s own PDS (personal data server). The PDS host can read them; there is no end-to-end encryption in v1.';

  return {
    mode,
    title: 'Leave household sync',
    subtitle: 'Take a copy of your records and return this device to local-only storage.',
    localNote:
      'Leaving returns this device to local-only. Your pantry, pending Put away scans, and shopping list stay on this device and keep working offline. No local data is deleted.',
    pdsNote,
    recoveryNote:
      'If the authority account leaves or deactivates, this Space may stop working. You can still export your own authored records and re-seed a new Space from your current pantry view. Records authored only by an unavailable member may no longer be readable.',
    backupNote: `${SHARED_BACKUP_GUIDANCE} Downloading works offline from this device’s cached household records.`,
    ownRecordsNote:
      'Downloads only records authored by your account, with raw record data plus schema and URI metadata. Works offline from cached records; a partial export is marked when cached records could not be read or a network fetch failed.',
    signOutNote:
      'Signing out clears this device’s session only. It does not delete records already stored in the Space or your local pantry.',
    signedIn,
    accountDid,
    spaceUri,
    pdsHost,
    canSignOut,
    signOutLabel: mode === 'shared' ? 'Sign out and leave Space' : 'Using local-only storage',
    confirmTitle: 'Sign out and leave this Space?',
    confirmDetail:
      'Your local pantry stays on this device and continues to work offline. Signing out clears this device’s session; records already in the Space are not deleted.',
    confirmLabel: 'Sign out and leave',
    cancelLabel: 'Cancel',
    leftHeadline: 'Signed out — using local-only storage',
    leftDetail:
      'Your pantry, pending Put away scans, and shopping list are still on this device and keep working offline.'
  };
}

export interface LeaveSyncActionStateInput {
  hasService: boolean;
  hasSignOut: boolean;
  signedIn: boolean;
  mode: LeaveSyncMode;
  busy: boolean;
}

export interface LeaveSyncActionState {
  canExportBackup: boolean;
  canExportOwnRecords: boolean;
  canReSeed: boolean;
  canRequestLeave: boolean;
  leaveNote: string | null;
}

/** Enablement rules for each action; errors and unwired states never trap local use. */
export function leaveSyncActionState(input: LeaveSyncActionStateInput): LeaveSyncActionState {
  const canExportBackup = input.hasService && !input.busy;
  const canExportOwnRecords = input.hasService && !input.busy;
  const canReSeed = input.hasService && !input.busy;
  const canRequestLeave =
    input.mode === 'shared' && input.signedIn && input.hasSignOut && !input.busy;
  let leaveNote: string | null = null;
  if (input.mode !== 'shared') {
    leaveNote = 'This device is already using local-only storage. No account is connected.';
  } else if (!input.signedIn) {
    leaveNote = 'No signed-in account on this device. Local-only mode is unchanged.';
  } else if (!input.hasSignOut) {
    leaveNote = 'Sign-out isn’t connected on this device yet. Local-only mode is unchanged.';
  }
  return { canExportBackup, canExportOwnRecords, canReSeed, canRequestLeave, leaveNote };
}

export interface LeaveSyncErrorView {
  kind: 'offline' | 'storage' | 'auth' | 'invalid' | 'unavailable' | 'unknown';
  message: string;
  retryable: boolean;
}

function errorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const record = error as { code?: unknown; kind?: unknown };
  if (typeof record.code === 'string') return record.code;
  if (typeof record.kind === 'string') return record.kind;
  return null;
}

/**
 * Safe error copy for an export, sign-out, or re-seed failure. Every message
 * keeps the local pantry usable and never claims that local data was deleted.
 */
export function describeLeaveSyncError(
  action: LeaveSyncAction,
  error: unknown,
  options: { online?: boolean | null } = {}
): LeaveSyncErrorView {
  const code = errorCode(error);
  const offline = options.online === false;

  if (action === 'backup') {
    if (code === 'storage' || code === 'invalid-input') {
      return {
        kind: 'storage',
        message:
          'Couldn’t read the cached household pantry for a backup. Nothing was deleted; your local pantry still works. Try the download again.',
        retryable: true
      };
    }
    return {
      kind: 'unknown',
      message:
        'Couldn’t prepare the household backup download. Nothing was deleted; your local pantry still works. Try again, or keep using local-only mode.',
      retryable: true
    };
  }

  if (action === 'own-records') {
    if (code === 'storage' || code === 'invalid-input' || code === 'session' || code === 'config') {
      return {
        kind: code === 'session' || code === 'config' ? 'auth' : 'storage',
        message:
          'Couldn’t prepare your own-records export from this device. Nothing was deleted; your local pantry still works. Try again or stay in local-only mode.',
        retryable: true
      };
    }
    return {
      kind: 'unknown',
      message:
        'Couldn’t prepare the own-records download. Nothing was deleted; your local pantry still works. Try again or stay in local-only mode.',
      retryable: true
    };
  }

  if (action === 'leave') {
    if (offline || code === 'transient') {
      return {
        kind: 'offline',
        message:
          'You appear to be offline, so sign-out did not complete. Your local pantry still works offline; try again when connected.',
        retryable: true
      };
    }
    if (code === 'session' || code === 'auth' || code === 'config') {
      return {
        kind: 'auth',
        message:
          'Couldn’t sign out on this device. Your local pantry is still saved and works locally. Try again, or close this and keep using the app.',
        retryable: true
      };
    }
    return {
      kind: 'unknown',
      message:
        'Couldn’t sign out on this device. Your local pantry is still saved and works locally. Try again, or close this and keep using the app.',
      retryable: true
    };
  }

  if (offline || code === 'transient') {
    return {
      kind: 'offline',
      message:
        'Re-seeding the new Space couldn’t reach the network yet. Your local pantry is unchanged; reconnect and try again, or keep using local-only mode.',
      retryable: true
    };
  }
  if (code === 'unavailable') {
    return {
      kind: 'unavailable',
      message:
        'Re-seeding a new Space isn’t available until a new Space exists. Your local pantry is unchanged and local-only mode still works.',
      retryable: false
    };
  }
  if (code === 'storage') {
    return {
      kind: 'storage',
      message:
        'Couldn’t save the re-seed plan on this device. Nothing in your local pantry was deleted; try again or keep using local-only mode.',
      retryable: true
    };
  }
  if (code === 'auth' || code === 'session' || code === 'access') {
    return {
      kind: 'auth',
      message:
        'Couldn’t authenticate to seed the new Space. Your local pantry is unchanged; export your own records and try again while signed in.',
      retryable: true
    };
  }
  if (code === 'invalid-input') {
    return {
      kind: 'invalid',
      message:
        'The current pantry view couldn’t be converted for the new Space. Your local pantry is unchanged.',
      retryable: false
    };
  }
  return {
    kind: 'unknown',
    message:
      'Couldn’t re-seed the new Space. Your local pantry is unchanged and local-only mode still works; try again or export a backup.',
    retryable: true
  };
}

export interface PreparedDownload {
  filename: string;
  json: string;
  summary: string;
  warning: string | null;
}

function plural(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}

/** Validate and serialize a folded shared backup for download. */
export function prepareFoldedBackupDownload(backup: SharedBackup | null | undefined): PreparedDownload | null {
  if (!backup || typeof backup !== 'object') return null;
  if (backup.profile !== 'dev' && backup.profile !== 'prod') return null;
  if (typeof backup.exportedAt !== 'string' || Number.isNaN(Date.parse(backup.exportedAt))) {
    return null;
  }
  const parsed = parseSharedBackup(backup);
  if (!parsed) return null;
  const filename = sharedBackupFilename(backup.profile, backup.exportedAt);
  const json = serializeSharedBackup(backup);
  return {
    filename,
    json,
    summary: `Household backup downloaded: ${parsed.items.length} ${plural(parsed.items.length, 'item')} and ${parsed.movements.length} stock ${plural(parsed.movements.length, 'change')}.`,
    warning: null
  };
}

/** Validate (via parseOwnRecordsBackup) and serialize own records for download. */
export function prepareOwnRecordsDownload(input: unknown): PreparedDownload | null {
  const backup = parseOwnRecordsBackup(input);
  if (!backup) return null;
  const filename = ownRecordsFilename(backup.profile, backup.exportedAt);
  const json = serializeOwnRecordsBackup(backup);
  const count = backup.records.length;
  const warning = backup.partial
    ? `Partial export: ${backup.warnings.length} ${plural(backup.warnings.length, 'warning')} — some own records could not be read or fetched. The download contains the cached records that were available.`
    : null;
  return {
    filename,
    json,
    summary: `Own records downloaded: ${count} ${plural(count, 'record')} authored by this account.`,
    warning
  };
}

export interface ReSeedSuccessView {
  headline: string;
  detail: string;
  stats: string[];
}

/** Success copy for re-seeding a new Space from the folded pantry view. */
export function describeReSeedSuccess(result: SeedApplyResult | null): ReSeedSuccessView {
  const localNote = 'Your local pantry is still saved on this device.';
  if (!result) {
    return {
      headline: 'New Space re-seeded',
      detail: `The current pantry view was sent to the new Space. ${localNote}`,
      stats: []
    };
  }
  if (!result.applied && result.alreadyApplied) {
    return {
      headline: 'New Space already seeded',
      detail: `Nothing new was added because this re-seed already completed. ${localNote}`,
      stats: []
    };
  }
  if (result.items === 0) {
    return {
      headline: 'Nothing to re-seed',
      detail: `There were no visible items in the folded pantry view. ${localNote}`,
      stats: []
    };
  }
  return {
    headline: 'New Space re-seeded',
    detail: `${result.createdItems} new ${plural(result.createdItems, 'item')} and ${result.mergedItems} matched existing, ${result.movements} stock ${plural(result.movements, 'movement')}, ${result.unitsAdded} ${plural(result.unitsAdded, 'unit')} added. ${localNote}`,
    stats: [
      `${result.items} items processed`,
      `${result.createdItems} new`,
      `${result.movements} stock movements`,
      `${result.unitsAdded} units added`
    ]
  };
}

/** Reuse the seed-choice operation id generator with a re-seed prefix. */
export function createReSeedOperationId(
  now: number = Date.now(),
  random: () => number = Math.random
): string {
  return createSeedOperationId(now, random).replace(/^seed-/, 'reseed-').slice(0, 80);
}

// --- Browser-safe JSON download -------------------------------------------------

export interface DownloadAnchorLike {
  href: string;
  download: string;
  rel?: string;
  click(): void;
}

export interface DownloadDocumentLike {
  createElement(tag: string): DownloadAnchorLike;
}

export interface DownloadUrlLike {
  createObjectURL(blob: unknown): string;
  revokeObjectURL(url: string): void;
}

export interface DownloadBlobConstructor {
  new (parts: readonly string[], options?: { type?: string }): unknown;
}

/** Injectable browser objects so download behavior can be tested in pure Node. */
export interface DownloadEnvironment {
  Blob: DownloadBlobConstructor;
  URL: DownloadUrlLike;
  document: DownloadDocumentLike;
}

export type JsonDownloader = (filename: string, json: string) => boolean;

function resolveDownloadEnvironment(env?: DownloadEnvironment | null): DownloadEnvironment | null {
  if (env) return env;
  if (typeof globalThis === 'undefined') return null;
  const scope = globalThis as unknown as Partial<DownloadEnvironment>;
  if (
    typeof scope.Blob !== 'function' ||
    !scope.URL ||
    typeof scope.URL.createObjectURL !== 'function' ||
    typeof scope.URL.revokeObjectURL !== 'function' ||
    !scope.document ||
    typeof scope.document.createElement !== 'function'
  ) {
    return null;
  }
  return scope as DownloadEnvironment;
}

/**
 * Trigger a JSON file download in a guarded, browser-safe way. Returns false
 * (never throws) when browser download APIs are unavailable or the filename is
 * empty, so callers can surface a safe error without trapping the local view.
 */
export function downloadJsonFile(
  filename: string,
  json: string,
  env?: DownloadEnvironment | null
): boolean {
  if (!filename || typeof json !== 'string') return false;
  const scope = resolveDownloadEnvironment(env);
  if (!scope) return false;
  let url: string | null = null;
  try {
    const blob = new scope.Blob([json], { type: 'application/json' });
    url = scope.URL.createObjectURL(blob);
    if (!url) return false;
    const anchor = scope.document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    if (url) {
      try {
        scope.URL.revokeObjectURL(url);
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}
