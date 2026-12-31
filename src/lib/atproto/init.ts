import { STORAGE_KEYS } from '../profile.ts';
import { PANTRY_PUBLIC_ORIGIN } from './config.ts';
import {
  AuthError,
  createBrowserOAuthSessionService,
  normalizeAuthError,
  type AuthErrorKind,
  type AuthSessionProfile,
  type AuthSessionService
} from './oauth.ts';

/**
 * Query/fragment parameters OAuth 2.1 callbacks carry. `responseMode` is
 * `fragment`, but query callbacks are still recognized and stripped.
 */
const OAUTH_CALLBACK_KEYS = ['state', 'code', 'error', 'error_description', 'iss'] as const;

export type OAuthCallbackSource = 'query' | 'hash';
export type LaunchAuthSource = 'callback' | 'restore';
export type LaunchAuthPhase = 'local-only' | 'initializing' | 'signed-in' | 'failed';

export interface OAuthCallbackLocation {
  origin: string;
  pathname: string;
  search: string;
  hash: string;
}

export interface OAuthCallbackHistory {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

export interface AuthStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DetectedOAuthCallback {
  source: OAuthCallbackSource;
  params: URLSearchParams;
}

export interface LaunchAuthState {
  phase: LaunchAuthPhase;
  source: LaunchAuthSource | null;
  session: AuthSessionProfile | null;
  error: AuthError | null;
  did: string | null;
}

export interface LaunchAuthResult {
  status: 'local-only' | 'signed-in' | 'failed';
  source: LaunchAuthSource | null;
  session: AuthSessionProfile | null;
  error: AuthError | null;
}

/**
 * Safe log payload for auth launch failures. It intentionally carries only
 * normalized classification fields, never URLs, callback params, tokens, or
 * raw error messages.
 */
export interface LaunchAuthLogEntry {
  event: 'callback-failed' | 'restore-failed';
  kind: AuthErrorKind;
  code?: string;
  status?: number;
  retryable: boolean;
  expectedSession: boolean;
}

export interface LaunchAuthOptions {
  location?: OAuthCallbackLocation | null;
  history?: OAuthCallbackHistory | null;
  storage?: AuthStorageLike | null;
  /** Injectable session service; never touched on a local-only launch. */
  service?: AuthSessionService;
  /** Lazy service factory used only when a callback or saved session exists. */
  loadService?: () => AuthSessionService;
  refreshOnRestore?: boolean | 'auto';
  logger?: (entry: LaunchAuthLogEntry) => void;
}

export interface LaunchAuthHandle {
  /** Resolves once launch callback/restore handling settles; never rejects on auth failure. */
  readonly ready: Promise<LaunchAuthResult>;
  getState(): LaunchAuthState;
  /** Svelte-compatible subscription; emits the current state immediately. */
  subscribe(listener: (state: LaunchAuthState) => void): () => void;
  /** Lazily creates/returns the shared OAuth service for later sign-in UI. */
  getService(): AuthSessionService;
  /**
   * Record a session from an interactive initialize/sign-in flow, persist its
   * DID marker, and emit the updated launch state. Returns false (and emits a
   * config failure) when the session lacks the Pantry Space scope.
   */
  adoptSignedInSession(session: AuthSessionProfile, source?: LaunchAuthSource): boolean;
  /** Clear the launch state and saved DID marker after sign-out. */
  clearSignedInSession(): void;
  /**
   * Retry a failed restore from its saved DID (for example when the browser
   * comes back online). Returns null when no retryable restore is pending.
   */
  retryRestore(): Promise<LaunchAuthResult | null>;
}

function readCallbackParams(raw: string): URLSearchParams | null {
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  if (!params.has('state') || !(params.has('code') || params.has('error'))) return null;
  const filtered = new URLSearchParams();
  for (const key of OAUTH_CALLBACK_KEYS) {
    const value = params.get(key);
    if (value !== null) filtered.set(key, value);
  }
  return filtered;
}

/**
 * Detect OAuth callback parameters in a query string or fragment. Unrelated
 * app query/fragment parameters are not treated as a callback.
 */
export function detectOAuthCallback(
  location: Pick<OAuthCallbackLocation, 'search' | 'hash'>
): DetectedOAuthCallback | null {
  const search = location.search.startsWith('?') ? location.search.slice(1) : location.search;
  const queryParams = readCallbackParams(search);
  if (queryParams) return { source: 'query', params: queryParams };
  const hash = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
  const hashParams = readCallbackParams(hash);
  if (hashParams) return { source: 'hash', params: hashParams };
  return null;
}

/**
 * Remove only OAuth callback parameters from the callback-bearing part of the
 * URL. The app pathname and unrelated query/fragment parameters survive.
 */
export function stripOAuthCallbackUrl(
  location: Pick<OAuthCallbackLocation, 'pathname' | 'search' | 'hash'>,
  source: OAuthCallbackSource
): string {
  let { search, hash } = location;
  if (source === 'query') {
    const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
    for (const key of OAUTH_CALLBACK_KEYS) params.delete(key);
    const remaining = params.toString();
    search = remaining ? `?${remaining}` : '';
  } else {
    const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
    for (const key of OAUTH_CALLBACK_KEYS) params.delete(key);
    const remaining = params.toString();
    hash = remaining ? `#${remaining}` : '';
  }
  return `${location.pathname}${search}${hash}`;
}

function isValidDid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 2048 &&
    value.startsWith('did:') &&
    !/\s/.test(value)
  );
}

function defaultStorage(): AuthStorageLike | null {
  try {
    const candidate = (globalThis as { localStorage?: AuthStorageLike }).localStorage;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function' &&
      typeof candidate.removeItem === 'function'
    ) {
      return candidate;
    }
  } catch {
    // Storage can be unavailable (private mode, blocked cookies); stay local-only.
  }
  return null;
}

function defaultLocation(): OAuthCallbackLocation | null {
  try {
    const location = (globalThis as { location?: OAuthCallbackLocation }).location;
    if (location && typeof location.origin === 'string') return location;
  } catch {
    // No browser location.
  }
  return null;
}

function defaultHistory(): OAuthCallbackHistory | null {
  try {
    const history = (globalThis as { history?: OAuthCallbackHistory }).history;
    if (history && typeof history.replaceState === 'function') return history;
  } catch {
    // No browser history.
  }
  return null;
}

function defaultLogger(entry: LaunchAuthLogEntry): void {
  const suffix = entry.code ? ` (${entry.code})` : '';
  console.warn(`[pantry auth] ${entry.event}: ${entry.kind}${suffix}`);
}

/** Read the persisted active DID marker for this storage profile, if valid. */
export function readSavedAuthDid(
  storage: AuthStorageLike | null | undefined = defaultStorage()
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEYS.authSession);
    if (raw === null) return null;
    const did = raw.trim();
    return isValidDid(did) ? did : null;
  } catch {
    return null;
  }
}

/** Persist the active DID marker so the next launch can restore the session. */
export function saveAuthDid(
  did: string,
  storage: AuthStorageLike | null | undefined = defaultStorage()
): boolean {
  if (!storage || !isValidDid(did)) return false;
  try {
    storage.setItem(STORAGE_KEYS.authSession, did);
    return true;
  } catch {
    return false;
  }
}

/** Clear the persisted active DID marker; local pantry data is untouched. */
export function clearSavedAuthDid(
  storage: AuthStorageLike | null | undefined = defaultStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEYS.authSession);
  } catch {
    // Ignore storage failures; local-only operation continues.
  }
}

function isValidSignInIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    !/\s/.test(value)
  );
}

/**
 * Remember the handle or DID the user last typed for sign-in so re-auth can
 * prefill the form after a session expires. This is display-only; it never
 * restores a session or counts as being signed in.
 */
export function readSavedSignInIdentifier(
  storage: AuthStorageLike | null | undefined = defaultStorage()
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEYS.lastAccount);
    if (raw === null) return null;
    const value = raw.trim();
    return isValidSignInIdentifier(value) ? value : null;
  } catch {
    return null;
  }
}

/** Persist the last sign-in handle or DID for prefilling a future sign-in. */
export function saveSignInIdentifier(
  identifier: string,
  storage: AuthStorageLike | null | undefined = defaultStorage()
): boolean {
  if (!storage || !isValidSignInIdentifier(identifier)) return false;
  try {
    storage.setItem(STORAGE_KEYS.lastAccount, identifier);
    return true;
  } catch {
    return false;
  }
}

/** Bounded backoff delays for automatic launch-restore retries after failure. */
export const RESTORE_RETRY_DELAYS_MS = [1500, 5000, 15000, 30000, 60000] as const;

/**
 * Delay before the next automatic restore retry, or null once the bounded
 * attempts are exhausted (foreground/online events still trigger a fresh try).
 */
export function restoreRetryDelayMs(attempt: number): number | null {
  if (!Number.isFinite(attempt) || attempt < 0) return null;
  const index = Math.floor(attempt);
  return index < RESTORE_RETRY_DELAYS_MS.length ? RESTORE_RETRY_DELAYS_MS[index] : null;
}

/**
 * Whether a failed launch restore can be retried from the saved DID without
 * prompting for a new sign-in. Session and config failures need user action.
 */
export function isRetryableRestoreError(error: AuthError | null | undefined): boolean {
  if (!error) return false;
  if (error.kind === 'session' || error.kind === 'config' || error.kind === 'callback') {
    return false;
  }
  return error.kind === 'transient' || error.retryable === true || error.kind === 'unexpected';
}

function logAuthFailure(
  logger: (entry: LaunchAuthLogEntry) => void,
  event: LaunchAuthLogEntry['event'],
  error: AuthError
): void {
  const entry: LaunchAuthLogEntry = {
    event,
    kind: error.kind,
    retryable: error.retryable,
    expectedSession: error.expectedSession
  };
  if (error.code !== undefined) entry.code = error.code;
  if (error.status !== undefined) entry.status = error.status;
  try {
    logger(entry);
  } catch {
    // Logging must never break local-only startup.
  }
}

function localOnlyState(): LaunchAuthState {
  return { phase: 'local-only', source: null, session: null, error: null, did: null };
}

/**
 * Non-blocking launch auth entry point. Local-only launches (no OAuth
 * callback, no persisted session on the exact public origin) never construct
 * the service, call auth methods, load the SDK, or make a network request.
 */
export function createLaunchAuthInit(options: LaunchAuthOptions = {}): LaunchAuthHandle {
  const location = options.location !== undefined ? options.location : defaultLocation();
  const history = options.history !== undefined ? options.history : defaultHistory();
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const logger = options.logger ?? defaultLogger;

  let state: LaunchAuthState = localOnlyState();
  const listeners = new Set<(state: LaunchAuthState) => void>();

  function setState(next: LaunchAuthState): void {
    state = next;
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // Listener failures must not affect startup or other listeners.
      }
    }
  }

  let service: AuthSessionService | null = options.service ?? null;
  function serviceInstance(): AuthSessionService {
    if (!service) {
      if (options.loadService) {
        service = options.loadService();
      } else {
        const activeStorage = storage;
        service = createBrowserOAuthSessionService({
          onSessionDeleted: (did) => {
            if (readSavedAuthDid(activeStorage) === did) clearSavedAuthDid(activeStorage);
          }
        });
      }
    }
    return service;
  }

  const onPublicOrigin = location !== null && location.origin === PANTRY_PUBLIC_ORIGIN;
  const callback = onPublicOrigin && location ? detectOAuthCallback(location) : null;
  const savedDid = onPublicOrigin ? readSavedAuthDid(storage) : null;

  let ready: Promise<LaunchAuthResult>;
  let retryPromise: Promise<LaunchAuthResult> | null = null;
  let sessionEpoch = 0;

  function signedInResult(
    session: AuthSessionProfile,
    source: LaunchAuthSource
  ): LaunchAuthResult {
    saveAuthDid(session.did, storage);
    setState({
      phase: 'signed-in',
      source,
      session,
      error: null,
      did: session.did
    });
    return { status: 'signed-in', source, session, error: null };
  }

  function failedResult(
    source: LaunchAuthSource,
    normalized: AuthError,
    did: string | null
  ): LaunchAuthResult {
    setState({ phase: 'failed', source, session: null, error: normalized, did });
    logAuthFailure(
      logger,
      source === 'callback' ? 'callback-failed' : 'restore-failed',
      normalized
    );
    return { status: 'failed', source, session: null, error: normalized };
  }

  function missingPantryScopeError(): AuthError {
    return new AuthError({
      kind: 'config',
      code: 'missing_pantry_scope',
      retryable: false,
      message: 'Sign-in did not grant the Pantry household Space permission.'
    });
  }

  function completeSession(
    session: AuthSessionProfile,
    source: LaunchAuthSource
  ): LaunchAuthResult {
    if (!session || session.hasPantryScope === false) {
      clearSavedAuthDid(storage);
      return failedResult(source, missingPantryScopeError(), null);
    }
    return signedInResult(session, source);
  }

  function restoreWithDid(did: string): Promise<AuthSessionProfile> {
    return serviceInstance().restore(did, {
      refresh: options.refreshOnRestore ?? 'auto'
    });
  }

  if (callback && location) {
    const cleanedUrl = stripOAuthCallbackUrl(location, callback.source);
    try {
      history?.replaceState(null, '', cleanedUrl);
    } catch {
      // URL cleanup is best-effort; never block the callback or local app.
    }
    setState({ phase: 'initializing', source: 'callback', session: null, error: null, did: null });
    ready = (async (): Promise<LaunchAuthResult> => {
      try {
        const result = await serviceInstance().handleCallback(callback.params);
        return completeSession(result.session, 'callback');
      } catch (error) {
        return failedResult('callback', normalizeAuthError(error), null);
      }
    })();
  } else if (savedDid) {
    setState({ phase: 'initializing', source: 'restore', session: null, error: null, did: savedDid });
    ready = (async (): Promise<LaunchAuthResult> => {
      try {
        const session = await restoreWithDid(savedDid);
        return completeSession(session, 'restore');
      } catch (error) {
        const normalized = normalizeAuthError(error);
        if (normalized.kind === 'session') clearSavedAuthDid(storage);
        // Every non-session restore failure keeps the saved DID marker and
        // identity so the coordinator can pause in local view and retry
        // automatically instead of collapsing to a permanent signed-out state.
        const keepDid = normalized.kind === 'session' ? null : savedDid;
        return failedResult('restore', normalized, keepDid);
      }
    })();
  } else {
    ready = Promise.resolve({ status: 'local-only', source: null, session: null, error: null });
  }

  function adoptSignedInSession(
    session: AuthSessionProfile,
    source: LaunchAuthSource = 'restore'
  ): boolean {
    if (!session || session.hasPantryScope === false) {
      clearSavedAuthDid(storage);
      sessionEpoch += 1;
      failedResult(source, missingPantryScopeError(), null);
      return false;
    }
    sessionEpoch += 1;
    signedInResult(session, source);
    return true;
  }

  function clearSignedInSession(): void {
    sessionEpoch += 1;
    clearSavedAuthDid(storage);
    retryPromise = null;
    setState(localOnlyState());
  }

  async function retryRestore(): Promise<LaunchAuthResult | null> {
    if (state.phase !== 'failed' || state.source !== 'restore') return null;
    const error = state.error;
    if (!isRetryableRestoreError(error)) return null;
    const did = state.did ?? readSavedAuthDid(storage) ?? savedDid;
    if (!did) return null;
    if (retryPromise) return retryPromise;
    const epoch = ++sessionEpoch;
    setState({ phase: 'initializing', source: 'restore', session: null, error: null, did });
    retryPromise = (async (): Promise<LaunchAuthResult> => {
      try {
        const session = await restoreWithDid(did);
        if (epoch !== sessionEpoch) {
          return { status: 'local-only', source: null, session: null, error: null };
        }
        return completeSession(session, 'restore');
      } catch (caught) {
        const normalized = normalizeAuthError(caught);
        if (normalized.kind === 'session') clearSavedAuthDid(storage);
        if (epoch !== sessionEpoch) {
          return { status: 'local-only', source: null, session: null, error: null };
        }
        const keepDid = normalized.kind === 'session' ? null : did;
        return failedResult('restore', normalized, keepDid);
      } finally {
        retryPromise = null;
      }
    })();
    return retryPromise;
  }

  return {
    ready,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      try {
        listener(state);
      } catch {
        // Ignore initial listener errors.
      }
      return () => {
        listeners.delete(listener);
      };
    },
    getService: () => serviceInstance(),
    adoptSignedInSession,
    clearSignedInSession,
    retryRestore
  };
}

let appLaunchAuth: LaunchAuthHandle | null = null;

/**
 * Start the single app-wide launch auth check. Safe to call once from
 * `main.ts`; subsequent calls return the same handle for Settings UI.
 */
export function startAppLaunchAuth(options: LaunchAuthOptions = {}): LaunchAuthHandle {
  if (!appLaunchAuth) appLaunchAuth = createLaunchAuthInit(options);
  return appLaunchAuth;
}

/** Access the shared launch auth handle after startup, if it has started. */
export function getAppLaunchAuth(): LaunchAuthHandle | null {
  return appLaunchAuth;
}
