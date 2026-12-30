import {
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  isOutboxEntryFailed,
  isOutboxEntrySendable,
  type OutboxEntry
} from './outbox.ts';
import type { TriggerSyncMode } from './triggers.ts';

/**
 * Pure UI status model for the Settings Household sync section. It derives
 * human-readable status from an injected snapshot and outbox entries without
 * importing browser, Svelte, or network code. The live wiring layer owns
 * producing snapshots and refreshing; local-only is the safe default.
 */
export type HouseholdSyncMode = TriggerSyncMode;

export type HouseholdSyncErrorKind =
  | 'offline'
  | 'auth'
  | 'access'
  | 'transient'
  | 'config'
  | 'unknown';

export interface HouseholdSyncSnapshot {
  mode: HouseholdSyncMode;
  online?: boolean;
  busy?: boolean;
  accountDid?: string | null;
  spaceUri?: string | null;
  /** Epoch milliseconds of the last successful sync, if any. */
  lastSyncAt?: number | null;
  pendingOutboxCount?: number;
  /** Permanently failed/exhausted entries still holding unacknowledged local data. */
  failedOutboxCount?: number;
  errorKind?: HouseholdSyncErrorKind | null;
  error?: string | null;
  /** Launch-auth source behind the current error (`callback` or `restore`), if any. */
  errorSource?: string | null;
}

/**
 * Injectable UI service boundary for the Household sync section. The
 * component never constructs a live OAuth/Space client itself; callers can
 * pass a service that reads status from the repository/outbox/triggers and
 * exposes the opt-in connect action and manual refresh.
 */
export interface HouseholdSyncService {
  load(): HouseholdSyncSnapshot | Promise<HouseholdSyncSnapshot>;
  /**
   * Run a manual refresh. Return an updated snapshot when refresh produced one;
   * return void (or any non-snapshot) to reload status via load() without
   * synthesizing success or clearing a loaded error.
   */
  refresh?():
    | HouseholdSyncSnapshot
    | void
    | Promise<HouseholdSyncSnapshot | void>;
  connect?(): void | Promise<void>;
  /** Optional change notifier; return an unsubscribe function. */
  subscribe?(listener: () => void): (() => void) | void;
}

export type HouseholdSyncTone = 'local' | 'ok' | 'busy' | 'warn' | 'error';

export interface HouseholdSyncStatusView {
  mode: HouseholdSyncMode;
  badge: string;
  tone: HouseholdSyncTone;
  headline: string;
  detail: string;
  showRefresh: boolean;
  canRefresh: boolean;
  needsSignIn: boolean;
  /** Signed in with a valid Pantry scope, but no household Space connected yet. */
  signedInNoSpace: boolean;
  accountDid: string | null;
  spaceUri: string | null;
  lastSyncLabel: string;
  pendingLabel: string;
  failedOutboxCount: number;
  failedLabel: string;
  hasFailedOutbox: boolean;
}

export const LOCAL_ONLY_HOUSEHOLD_SYNC: Readonly<HouseholdSyncSnapshot> = Object.freeze({
  mode: 'local-only',
  online: true,
  busy: false,
  accountDid: null,
  spaceUri: null,
  lastSyncAt: null,
  pendingOutboxCount: 0,
  failedOutboxCount: 0,
  errorKind: null,
  error: null,
  errorSource: null
});

export function isHouseholdSyncSnapshot(value: unknown): value is HouseholdSyncSnapshot {
  if (!value || typeof value !== 'object') return false;
  const mode = (value as { mode?: unknown }).mode;
  return mode === 'local-only' || mode === 'signed-out' || mode === 'shared';
}

/**
 * Resolve the snapshot shown after a manual refresh. A returned snapshot wins;
 * a void or non-snapshot refresh result is reload-only and uses the snapshot
 * loaded from the service unchanged, including its lastSyncAt and error fields.
 * It never synthesizes a successful sync time or clears a reloaded error.
 */
export function resolveHouseholdSyncRefresh(
  current: HouseholdSyncSnapshot,
  refreshed: unknown,
  loaded: unknown
): HouseholdSyncSnapshot {
  if (isHouseholdSyncSnapshot(refreshed)) return refreshed;
  if (isHouseholdSyncSnapshot(loaded)) return loaded;
  return { ...current, busy: false };
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function normalizeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/**
 * Count outbox entries still expected to reach the transport. Permanently
 * exhausted entries are not pending; recoverable failures still are.
 */
export function countPendingOutboxEntries(
  entries: readonly Pick<
    OutboxEntry,
    'status' | 'attempts' | 'inFlightUntil' | 'exhausted' | 'recoverable'
  >[],
  now = Date.now(),
  maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS
): number {
  let count = 0;
  for (const entry of entries) {
    if (isOutboxEntrySendable(entry, now, maxAttempts)) count += 1;
  }
  return count;
}

/**
 * Count outbox entries that are permanently failed or exhausted (including a
 * crashed final-attempt in-flight lease). These are separate from the sendable
 * pending count so the UI can surface writes that will not sync on their own.
 */
export function countFailedOutboxEntries(
  entries: readonly Pick<
    OutboxEntry,
    'status' | 'attempts' | 'inFlightUntil' | 'exhausted' | 'recoverable'
  >[],
  now = Date.now(),
  maxAttempts = DEFAULT_OUTBOX_MAX_ATTEMPTS
): number {
  let count = 0;
  for (const entry of entries) {
    if (isOutboxEntryFailed(entry, now, maxAttempts)) count += 1;
  }
  return count;
}

/** Relative last-sync timestamp with deterministic copy for the Settings card. */
export function formatLastSync(lastSyncAt: unknown, now = Date.now()): string {
  const timestamp = validTimestamp(lastSyncAt);
  if (timestamp === null) return 'Not synced yet';
  const reference = Number.isFinite(now) ? now : timestamp;
  const elapsed = reference - timestamp;
  if (elapsed < 60_000) return 'Just now';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'Yesterday';
  return `${days} days ago`;
}

/** Count label for queued outbox changes. */
export function pendingOutboxLabel(count: unknown): string {
  const pending = normalizeCount(count);
  if (pending === 0) return '0 changes';
  return pending === 1 ? '1 change' : `${pending} changes`;
}

/** Count label for permanently failed/exhausted outbox changes needing attention. */
export function failedOutboxLabel(count: unknown): string {
  const failed = normalizeCount(count);
  if (failed === 0) return '0 changes';
  return failed === 1 ? '1 change needs attention' : `${failed} changes need attention`;
}

function errorView(errorKind: HouseholdSyncErrorKind | null): {
  badge: string;
  tone: HouseholdSyncTone;
  headline: string;
  detail: string;
} {
  switch (errorKind) {
    case 'auth':
      return {
        badge: 'Sign-in needed',
        tone: 'error',
        headline: 'Sign in again to resume household sync',
        detail: 'Your pantry and queued changes stay on this device.'
      };
    case 'access':
      return {
        badge: 'Access changed',
        tone: 'error',
        headline: 'Household access changed',
        detail: 'You may no longer be a member of this Space. Your local pantry is still on this device.'
      };
    case 'config':
      return {
        badge: 'Setup issue',
        tone: 'error',
        headline: 'Household sync is not ready',
        detail: 'Local-only use is unaffected. Check household sync setup on this device.'
      };
    case 'transient':
      return {
        badge: 'Sync issue',
        tone: 'error',
        headline: 'Couldn’t sync right now',
        detail: 'Changes stay queued on this device. Try Refresh when you’re back online.'
      };
    default:
      return {
        badge: 'Sync issue',
        tone: 'error',
        headline: 'Couldn’t refresh household sync',
        detail: 'Your local pantry and queued changes are safe. Try Refresh again.'
      };
  }
}

/**
 * Normalize a sync snapshot into copy and state flags for the Settings card.
 * Offline and in-flight refresh states take precedence over stale errors.
 */
export function describeHouseholdSyncStatus(
  snapshot: HouseholdSyncSnapshot,
  now = Date.now()
): HouseholdSyncStatusView {
  const mode: HouseholdSyncMode =
    snapshot.mode === 'shared' || snapshot.mode === 'signed-out' ? snapshot.mode : 'local-only';
  const online = snapshot.online !== false;
  const busy = snapshot.busy === true;
  const accountDid = nonEmpty(snapshot.accountDid);
  const spaceUri = nonEmpty(snapshot.spaceUri);
  const lastSyncAt = validTimestamp(snapshot.lastSyncAt);
  const pendingCount = normalizeCount(snapshot.pendingOutboxCount);
  const failedCount = normalizeCount(snapshot.failedOutboxCount);
  const errorKind: HouseholdSyncErrorKind | null = snapshot.errorKind ?? null;
  const hasError =
    errorKind !== null ||
    (typeof snapshot.error === 'string' && snapshot.error.trim().length > 0) ||
    failedCount > 0;
  const signedInNoSpace =
    mode === 'local-only' && accountDid !== null && errorKind === null && !hasError;
  const base = {
    mode,
    signedInNoSpace,
    accountDid,
    spaceUri,
    lastSyncLabel: formatLastSync(lastSyncAt, now),
    pendingLabel: pendingOutboxLabel(pendingCount),
    failedOutboxCount: failedCount,
    failedLabel: failedOutboxLabel(failedCount),
    hasFailedOutbox: failedCount > 0
  };

  if (mode === 'local-only') {
    if (errorKind === 'config') {
      return {
        ...base,
        ...errorView('config'),
        showRefresh: false,
        canRefresh: false,
        needsSignIn: false
      };
    }
    if (errorKind === 'transient' || errorKind === 'offline') {
      return {
        ...base,
        badge: 'Sync issue',
        tone: 'error',
        headline: 'Couldn’t restore household sync',
        detail: 'Your local pantry still works. Sync will retry when you’re back online.',
        showRefresh: false,
        canRefresh: false,
        needsSignIn: false
      };
    }
    if (hasError) {
      return {
        ...base,
        badge: 'Sync issue',
        tone: 'error',
        headline: 'Couldn’t read household sync status',
        detail: 'Household sync status is unavailable right now. Your pantry still works locally and stays in this browser.',
        showRefresh: false,
        canRefresh: false,
        needsSignIn: false
      };
    }
    if (signedInNoSpace) {
      return {
        ...base,
        badge: 'Signed in',
        tone: 'ok',
        headline: 'Signed in to AT Protocol',
        detail: `Signed in as ${accountDid}. Create a private household Space or join one to turn on shared sync; your local pantry stays on this device until then.`,
        showRefresh: false,
        canRefresh: false,
        needsSignIn: false
      };
    }
    return {
      ...base,
      badge: 'Local-only',
      tone: 'local',
      headline: 'Stored on this device',
      detail: 'Your pantry stays in this browser and works offline. No account is needed unless you turn on household sync.',
      showRefresh: false,
      canRefresh: false,
      needsSignIn: false
    };
  }

  if (mode === 'signed-out') {
    if (errorKind === 'config') {
      return {
        ...base,
        ...errorView('config'),
        showRefresh: false,
        canRefresh: false,
        needsSignIn: false
      };
    }
    if (errorKind === 'transient' || errorKind === 'offline') {
      return {
        ...base,
        badge: 'Offline',
        tone: 'warn',
        headline: 'Waiting for connection',
        detail: 'Changes stay queued on this device and sync when you reconnect.',
        showRefresh: false,
        canRefresh: false,
        needsSignIn: false
      };
    }
    return {
      ...base,
      badge: 'Local-only',
      tone: 'local',
      headline: 'Signed out — using local-only storage',
      detail: 'Your pantry and any queued changes stay on this device. Sign in again to resume household sync.',
      showRefresh: false,
      canRefresh: false,
      needsSignIn: true
    };
  }

  if (!online || errorKind === 'offline') {
    return {
      ...base,
      badge: 'Offline',
      tone: 'warn',
      headline: 'Waiting for connection',
      detail: 'Changes stay queued on this device and sync when you reconnect.',
      showRefresh: true,
      canRefresh: false,
      needsSignIn: false
    };
  }

  if (busy) {
    return {
      ...base,
      badge: 'Syncing',
      tone: 'busy',
      headline: 'Checking for household changes',
      detail: 'Sending queued changes and pulling updates from each member’s PDS.',
      showRefresh: true,
      canRefresh: false,
      needsSignIn: false
    };
  }

  if (hasError) {
    if (failedCount > 0 && errorKind !== 'auth') {
      return {
        ...base,
        badge: 'Sync issue',
        tone: 'error',
        headline: 'Some changes didn’t sync',
        detail:
          'Some queued changes couldn’t be saved to household sync and need attention. Your local pantry is still safe on this device.',
        showRefresh: true,
        canRefresh: true,
        needsSignIn: false
      };
    }
    return {
      ...base,
      ...errorView(errorKind),
      showRefresh: true,
      canRefresh: true,
      needsSignIn: errorKind === 'auth'
    };
  }

  return {
    ...base,
    badge: 'Connected',
    tone: 'ok',
    headline: 'Household sync is on',
    detail: 'Changes save locally first and sync while the app is open.',
    showRefresh: true,
    canRefresh: true,
    needsSignIn: false
  };
}
