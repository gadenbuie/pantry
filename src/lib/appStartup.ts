import { PANTRY_PUBLIC_ORIGIN } from './atproto/config.ts';
import {
  detectOAuthCallback,
  stripOAuthCallbackUrl,
  type LaunchAuthPhase
} from './atproto/init.ts';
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
  /** URL with invite (and any consumed OAuth callback) params removed, preserving unrelated query/hash. */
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
  /** Launch auth phase, used to defer opening while callback/restore is in flight. */
  authPhase?: LaunchAuthPhase | string | null;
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

/** Remove consumed OAuth callback params from an absolute URL while keeping app state. */
function stripCallbackFromCleanedUrl(url: string): string {
  try {
    const parsed = new URL(url, PANTRY_PUBLIC_ORIGIN);
    const callback = detectOAuthCallback({ search: parsed.search, hash: parsed.hash });
    if (!callback) return url;
    const stripped = stripOAuthCallbackUrl(
      { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash },
      callback.source
    );
    return new URL(stripped, parsed.origin).toString();
  } catch {
    return url;
  }
}

/**
 * Plan startup behavior for invite deep links and OAuth-return pending invite
 * recall without touching browser globals when inputs are injected. A valid
 * invite opens Settings with the join flow expanded, remembers the token for
 * the OAuth round trip, and reports a URL with the invite parameter (and any
 * consumed OAuth callback parameters) removed while unrelated query/hash state
 * is preserved. Without an invite attempt, a remembered pending token opens the
 * join flow so JoinSpaceFlow can recall it. Launch auth phase `initializing`
 * defers opening even after a launch handle has stripped callback params.
 */
export function planStartupInvite(input: StartupInviteInput = {}): StartupInvitePlan {
  const href =
    input.locationHref !== undefined ? input.locationHref : defaultLocationHref();
  const storage = input.storage !== undefined ? input.storage : defaultSessionStorage();
  const trimmed = typeof href === 'string' ? href.trim() : '';
  const options = input.baseUrl ? { baseUrl: input.baseUrl } : {};
  const authDeferred = input.authPhase === 'initializing';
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
        deferUntilAuthSettled: authDeferred,
        source: 'pending'
      };
    }
    return empty;
  }

  const invite = parseInviteLocation(trimmed, options);
  const attempt = hasInviteAttemptInUrl(trimmed);
  const hasCallback = detectCallbackInHref(trimmed);
  const deferUntilAuthSettled = hasCallback || authDeferred;
  if (invite) {
    const token = encodeInviteToken(invite.spaceUri);
    const pendingStored = token ? rememberPendingInviteToken(token, storage) : false;
    const stripped = stripInviteParamFromUrl(trimmed, options);
    const cleaned =
      stripped && hasCallback ? stripCallbackFromCleanedUrl(stripped) : stripped;
    return {
      openSettings: true,
      openJoin: true,
      joinInviteHref: trimmed,
      cleanedUrl: cleaned && cleaned !== trimmed ? cleaned : null,
      pendingStored,
      deferUntilAuthSettled,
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
      deferUntilAuthSettled,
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
      deferUntilAuthSettled,
      source: 'pending'
    };
  }
  return empty;
}

export interface StartupInviteAuthHandleLike {
  getState(): { phase: string };
  ready: Promise<unknown>;
}

export interface StartupInviteLaunchOptions extends StartupInviteInput {
  handle: StartupInviteAuthHandleLike | null;
  /** Receives the cleaned URL from the plan (for example history.replaceState). */
  replaceUrl?: ((url: string) => void) | null;
  open: (plan: StartupInvitePlan) => void;
}

export interface StartupInviteLaunch {
  plan: StartupInvitePlan;
  deferred: boolean;
  /** Resolves after the plan has been handed to `open` (immediately or after launch auth settles). */
  opened: Promise<void>;
}

/**
 * Plan and open a startup invite deep link. Callers should capture
 * `locationHref` before creating the launch-auth handle (the handle strips
 * OAuth callback parameters synchronously) and pass the handle so pending
 * invite recall also defers while launch auth is initializing.
 */
export function launchStartupInvite(options: StartupInviteLaunchOptions): StartupInviteLaunch {
  const authPhase = options.handle?.getState().phase ?? options.authPhase ?? null;
  const plan = planStartupInvite({
    locationHref: options.locationHref,
    baseUrl: options.baseUrl,
    storage: options.storage,
    authPhase
  });
  if (plan.cleanedUrl && options.replaceUrl) {
    try {
      options.replaceUrl(plan.cleanedUrl);
    } catch {
      // URL cleanup is best-effort; the join flow still receives the href prop.
    }
  }
  let resolveOpened: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    resolveOpened = resolve;
  });
  const open = () => {
    if (plan.openSettings) {
      try {
        options.open(plan);
      } finally {
        resolveOpened();
      }
    } else {
      resolveOpened();
    }
  };
  const deferred = plan.openSettings && plan.deferUntilAuthSettled && options.handle !== null;
  if (deferred) {
    void options.handle!.ready.then(open, open);
  } else {
    open();
  }
  return { plan, deferred, opened };
}

/** Parent UI state for Settings + one-shot join invite deep links. */
export interface StartupInviteUiState {
  settingsOpen: boolean;
  joinOpen: boolean;
  joinInviteHref: string | null;
}

export function createStartupInviteUiState(): StartupInviteUiState {
  return { settingsOpen: false, joinOpen: false, joinInviteHref: null };
}

export function openStartupInviteUiState(
  state: StartupInviteUiState,
  plan: StartupInvitePlan
): StartupInviteUiState {
  if (!plan.openSettings) return state;
  return { settingsOpen: true, joinOpen: plan.openJoin, joinInviteHref: plan.joinInviteHref };
}

export function openSettingsUiState(state: StartupInviteUiState): StartupInviteUiState {
  return state.settingsOpen ? state : { ...state, settingsOpen: true };
}

/** Closing Settings clears the one-shot join invite so reopening never replays it. */
export function closeSettingsUiState(state: StartupInviteUiState): StartupInviteUiState {
  return { ...state, settingsOpen: false, joinOpen: false, joinInviteHref: null };
}

/** Closing the join flow clears the one-shot invite href while keeping Settings open. */
export function setJoinOpenUiState(
  state: StartupInviteUiState,
  joinOpen: boolean
): StartupInviteUiState {
  return {
    ...state,
    joinOpen,
    joinInviteHref: joinOpen ? state.joinInviteHref : null
  };
}

/** Approval consumes the explicit invite href without closing the approved view. */
export function consumeJoinInviteUiState(state: StartupInviteUiState): StartupInviteUiState {
  return state.joinInviteHref === null ? state : { ...state, joinInviteHref: null };
}
