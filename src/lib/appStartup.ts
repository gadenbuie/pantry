import { PANTRY_PUBLIC_ORIGIN } from './atproto/config.ts';
import { detectOAuthCallback } from './atproto/init.ts';
import {
  PENDING_INVITE_SESSION_KEY,
  encodeInviteToken,
  hasInviteAttemptInUrl,
  parseInviteLocation,
  shouldRecallPendingInvite,
  stripInviteParamFromUrl
} from './atproto/invite.ts';

/**
 * Storage subset used for the pending invite token across the OAuth redirect.
 * Injectable so startup invite detection is testable in pure Node.
 */
export interface PendingInviteStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StartupInvitePlan {
  /** Open Pantry settings automatically on startup. */
  openSettings: boolean;
  /** Expand the Household sync join flow inside settings. */
  openJoin: boolean;
  /** Explicit invite href to pass to the join flow (null for pending recall). */
  joinInviteHref: string | null;
  /** URL with only the invite parameter removed, preserving unrelated query/hash. */
  cleanedUrl: string | null;
  /** True when a valid invite token was remembered for OAuth return/refresh. */
  pendingStored: boolean;
  /** Wait for launch OAuth handling to settle before opening settings. */
  deferUntilAuthSettled: boolean;
  source: 'url' | 'pending' | 'none';
}

export interface StartupInviteInput {
  locationHref?: string | null;
  baseUrl?: string | null;
  storage?: PendingInviteStorage | null;
}

function defaultLocationHref(): string | null {
  try {
    const location = (globalThis as { location?: { href?: unknown } }).location;
    return typeof location?.href === 'string' ? location.href : null;
  } catch {
    return null;
  }
}

function defaultSessionStorage(): PendingInviteStorage | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const candidate = sessionStorage;
    if (
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function' &&
      typeof candidate.removeItem === 'function'
    ) {
      return candidate;
    }
  } catch {
    // Storage can be unavailable (private mode/isolated container).
  }
  return null;
}

/** Read a remembered pending invite token, if any. */
export function readPendingInviteToken(
  storage: PendingInviteStorage | null = defaultSessionStorage()
): string | null {
  try {
    const token = storage?.getItem(PENDING_INVITE_SESSION_KEY);
    return typeof token === 'string' && token.trim() ? token.trim() : null;
  } catch {
    return null;
  }
}

/** Persist a pending invite token for recall after redirect/refresh. */
export function rememberPendingInviteToken(
  token: string,
  storage: PendingInviteStorage | null = defaultSessionStorage()
): boolean {
  if (typeof token !== 'string' || !token.trim() || !storage) return false;
  try {
    storage.setItem(PENDING_INVITE_SESSION_KEY, token.trim());
    return true;
  } catch {
    return false;
  }
}

function detectCallbackInHref(href: string): boolean {
  try {
    const url = new URL(href, PANTRY_PUBLIC_ORIGIN);
    return detectOAuthCallback({ search: url.search, hash: url.hash }) !== null;
  } catch {
    return false;
  }
}

/**
 * Plan startup behavior for invite deep links and OAuth-return pending invite
 * recall without touching browser globals when inputs are injected. A valid
 * invite opens Settings with the join flow expanded, remembers the token for
 * the OAuth round trip, and reports a URL with only the invite parameter
 * removed (unrelated query/hash state preserved). Without an invite attempt, a
 * remembered pending token opens the join flow so JoinSpaceFlow can recall it.
 */
export function planStartupInvite(input: StartupInviteInput = {}): StartupInvitePlan {
  const href =
    input.locationHref !== undefined ? input.locationHref : defaultLocationHref();
  const storage = input.storage !== undefined ? input.storage : defaultSessionStorage();
  const trimmed = typeof href === 'string' ? href.trim() : '';
  const options = input.baseUrl ? { baseUrl: input.baseUrl } : {};
  const empty: StartupInvitePlan = {
    openSettings: false,
    openJoin: false,
    joinInviteHref: null,
    cleanedUrl: null,
    pendingStored: false,
    deferUntilAuthSettled: false,
    source: 'none'
  };
  if (!trimmed) {
    const pending = readPendingInviteToken(storage);
    if (pending && shouldRecallPendingInvite({ ...options })) {
      return {
        ...empty,
        openSettings: true,
        openJoin: true,
        pendingStored: true,
        source: 'pending'
      };
    }
    return empty;
  }

  const invite = parseInviteLocation(trimmed, options);
  const attempt = hasInviteAttemptInUrl(trimmed);
  const hasCallback = detectCallbackInHref(trimmed);
  if (invite) {
    const token = encodeInviteToken(invite.spaceUri);
    const pendingStored = token ? rememberPendingInviteToken(token, storage) : false;
    const cleaned = stripInviteParamFromUrl(trimmed, options);
    return {
      openSettings: true,
      openJoin: true,
      joinInviteHref: trimmed,
      cleanedUrl: cleaned && cleaned !== trimmed ? cleaned : null,
      pendingStored,
      deferUntilAuthSettled: hasCallback,
      source: 'url'
    };
  }
  if (attempt) {
    return {
      openSettings: true,
      openJoin: true,
      joinInviteHref: trimmed,
      cleanedUrl: null,
      pendingStored: false,
      deferUntilAuthSettled: hasCallback,
      source: 'url'
    };
  }
  const pending = readPendingInviteToken(storage);
  if (
    pending &&
    shouldRecallPendingInvite({
      locationHref: trimmed,
      ...options
    })
  ) {
    return {
      ...empty,
      openSettings: true,
      openJoin: true,
      pendingStored: true,
      deferUntilAuthSettled: hasCallback,
      source: 'pending'
    };
  }
  return empty;
}
