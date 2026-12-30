import {
  PANTRY_CLIENT_METADATA,
  PANTRY_SCOPE_ATPROTO,
  buildPantryScope
} from './config.ts';
import { PANTRY_SPACE_NSID } from '../shared/records.ts';

/**
 * Default DoH endpoint used to resolve handles during sign-in. Using DoH keeps
 * handle resolution off a third-party XRPC endpoint (unlike `https://bsky.social`).
 */
export const PANTRY_DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';

export type AuthErrorKind = 'session' | 'callback' | 'config' | 'transient' | 'unexpected';

export interface AuthErrorOptions {
  kind: AuthErrorKind;
  code?: string;
  status?: number;
  retryable?: boolean;
  expectedSession?: boolean;
  message: string;
  cause?: unknown;
}

/**
 * Normalized auth/session failure. Callers must keep local pantry data and
 * household settings intact for every kind; `kind` only decides how to present
 * or retry the auth flow.
 */
export class AuthError extends Error {
  readonly kind: AuthErrorKind;
  readonly code?: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly expectedSession: boolean;

  constructor(options: AuthErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AuthError';
    this.kind = options.kind;
    this.code = options.code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.expectedSession = options.expectedSession ?? false;
  }
}

export function isAuthError(error: unknown): error is AuthError {
  return error instanceof AuthError;
}

const TOKEN_ERROR_CLASS_NAMES = new Set([
  'TokenRefreshError',
  'TokenRevokedError',
  'TokenInvalidError'
]);

const SESSION_ERROR_CLASS_NAMES = new Set([
  ...TOKEN_ERROR_CLASS_NAMES,
  'AuthMethodUnsatisfiableError'
]);

const FETCH_ERROR_CLASS_NAMES = new Set(['FetchError', 'FetchRequestError', 'FetchResponseError']);

const CONFIG_ERROR_CODES = new Set([
  'invalid_scope',
  'invalid_client',
  'invalid_client_metadata',
  'invalid_redirect_uri',
  'unauthorized_client'
]);

const AUTH_METHOD_UNSATISFIABLE_MESSAGES = [
  /^Client authentication method ".+" no longer supported$/,
  /^Failed to load private key$/,
  /^Unsupported auth method /
];

type SdkErrorFamily = 'session' | 'callback' | 'response' | 'fetch';

interface SdkErrorMatch {
  family: SdkErrorFamily;
  className: string;
}

function errorName(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return '';
}

/**
 * The SDK error classes extend Error without setting `.name`, so their `name`
 * property is always "Error". Their constructor names still identify them
 * (unless a minifier renames us), which is why matching also uses the
 * documented own-property shapes below.
 */
function errorConstructorName(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  const constructor = (error as { constructor?: unknown }).constructor;
  if (typeof constructor !== 'function') return '';
  const name = (constructor as { name?: unknown }).name;
  return typeof name === 'string' ? name : '';
}

function hasField(error: unknown, key: string): boolean {
  return typeof error === 'object' && error !== null && key in error;
}

function isTokenErrorShape(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { sub?: unknown }).sub === 'string' &&
    typeof (error as { message?: unknown }).message === 'string'
  );
}

function isCallbackErrorShape(error: unknown): boolean {
  return hasField(error, 'params') && hasField(error, 'state') && readCallbackParams(error) !== null;
}

function isResponseErrorShape(error: unknown): boolean {
  return (
    hasField(error, 'response') &&
    hasField(error, 'payload') &&
    hasField(error, 'error') &&
    hasField(error, 'errorDescription') &&
    readStatusFromResponse(error) !== undefined
  );
}

function isFetchErrorShape(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return false;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === 'number' && Number.isFinite(statusCode);
}

function detectSdkError(error: unknown): SdkErrorMatch | null {
  const className = errorConstructorName(error);
  const message = errorMessage(error);

  if (SESSION_ERROR_CLASS_NAMES.has(className)) {
    return { family: 'session', className };
  }
  if (isTokenErrorShape(error)) {
    return {
      family: 'session',
      className: TOKEN_ERROR_CLASS_NAMES.has(className) ? className : 'TokenError'
    };
  }
  if (AUTH_METHOD_UNSATISFIABLE_MESSAGES.some((pattern) => pattern.test(message))) {
    return { family: 'session', className: 'AuthMethodUnsatisfiableError' };
  }

  if (className === 'OAuthCallbackError' || isCallbackErrorShape(error)) {
    return { family: 'callback', className: 'OAuthCallbackError' };
  }

  if (className === 'OAuthResponseError' || isResponseErrorShape(error)) {
    return { family: 'response', className: 'OAuthResponseError' };
  }

  if (FETCH_ERROR_CLASS_NAMES.has(className)) {
    return { family: 'fetch', className };
  }
  if (isFetchErrorShape(error)) {
    const inferred = hasField(error, 'request')
      ? 'FetchRequestError'
      : hasField(error, 'response')
        ? 'FetchResponseError'
        : 'FetchError';
    return { family: 'fetch', className: inferred };
  }

  return null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown authentication error';
}

function readStringField(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' && field.length > 0 ? field : undefined;
}

function readNumberField(value: unknown, key: string): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'number' && Number.isFinite(field) ? field : undefined;
}

function readObjectField(value: unknown, key: string): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'object' && field !== null ? (field as Record<string, unknown>) : undefined;
}

function readCallbackParams(error: unknown): URLSearchParams | null {
  if (typeof error !== 'object' || error === null) return null;
  const params = (error as { params?: unknown }).params;
  return params instanceof URLSearchParams ? params : null;
}

function readStatusFromResponse(error: unknown): number | undefined {
  const response = readObjectField(error, 'response');
  if (!response) return undefined;
  const status = response.status;
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
}

/**
 * Classify SDK, fetch, and callback failures into stable auth error kinds. The
 * SDK classes are matched by constructor name and their documented own-property
 * shapes, so this module never needs a runtime import of the OAuth package
 * (keeping it lazy) and fakes can emulate the same shapes without `.name`.
 */
export function normalizeAuthError(error: unknown): AuthError {
  if (error instanceof AuthError) return error;

  const name = errorName(error);
  const message = errorMessage(error);
  const codeField = readStringField(error, 'error') ?? readStringField(error, 'code');
  const sdkError = detectSdkError(error);

  if (sdkError?.family === 'session') {
    return new AuthError({
      kind: 'session',
      code: codeField ?? sdkError.className,
      expectedSession: true,
      retryable: false,
      message,
      cause: error
    });
  }

  if (sdkError?.family === 'callback') {
    const params = readCallbackParams(error);
    const oauthError = params?.get('error') ?? undefined;
    const description = params?.get('error_description') ?? undefined;
    const code = oauthError ?? codeField ?? 'callback_error';
    const isConfig = oauthError !== undefined && CONFIG_ERROR_CODES.has(oauthError);
    return new AuthError({
      kind: isConfig ? 'config' : 'callback',
      code,
      retryable: false,
      message: description ?? message,
      cause: error
    });
  }

  if (sdkError?.family === 'response') {
    const status = readNumberField(error, 'status') ?? readStatusFromResponse(error);
    const payload = readObjectField(error, 'payload');
    const code = codeField ?? (payload ? readStringField(payload, 'error') : undefined);

    if (status === 429 || (status !== undefined && status >= 500)) {
      return new AuthError({
        kind: 'transient',
        code: code ?? `http_${status}`,
        status,
        retryable: true,
        message,
        cause: error
      });
    }
    if (code === 'invalid_grant') {
      return new AuthError({
        kind: 'session',
        code,
        status,
        expectedSession: true,
        retryable: false,
        message,
        cause: error
      });
    }
    if (code !== undefined && CONFIG_ERROR_CODES.has(code)) {
      return new AuthError({
        kind: 'config',
        code,
        status,
        retryable: false,
        message,
        cause: error
      });
    }
    if (status !== undefined && status >= 400 && status < 500) {
      return new AuthError({
        kind: 'config',
        code: code ?? `http_${status}`,
        status,
        retryable: false,
        message,
        cause: error
      });
    }
    return new AuthError({
      kind: 'transient',
      code,
      status,
      retryable: true,
      message,
      cause: error
    });
  }

  if (sdkError?.family === 'fetch') {
    return new AuthError({
      kind: 'transient',
      code: sdkError.className,
      retryable: true,
      message,
      cause: error
    });
  }

  if (name === 'AbortError') {
    return new AuthError({
      kind: 'transient',
      code: 'aborted',
      retryable: false,
      message,
      cause: error
    });
  }

  if (name === 'TypeError' || name === 'DOMException' || error instanceof TypeError) {
    return new AuthError({
      kind: 'transient',
      code: name || 'network_error',
      retryable: true,
      message,
      cause: error
    });
  }

  return new AuthError({
    kind: 'unexpected',
    code: codeField ?? (name || undefined),
    retryable: false,
    message,
    cause: error
  });
}

/**
 * Whether a granted token scope includes `atproto` and the Pantry Space type.
 * The authorization server may grant a subset of the requested scope.
 */
export function hasPantryScope(grantedScope: string): boolean {
  const tokens = grantedScope.split(/\s+/).filter(Boolean);
  const spacePrefix = `space:${PANTRY_SPACE_NSID}`;
  return (
    tokens.includes(PANTRY_SCOPE_ATPROTO) &&
    tokens.some((token) => token === spacePrefix || token.startsWith(`${spacePrefix}?`))
  );
}

export interface TokenInfoLike {
  expiresAt?: Date | number | string;
  expired?: boolean;
  scope: string;
  iss: string;
  aud: string;
  sub: string;
}

export interface OAuthSessionLike {
  readonly did: string;
  readonly sub?: string;
  getTokenInfo(refresh?: boolean | 'auto'): Promise<TokenInfoLike>;
  fetchHandler(path: `/${string}`, init?: RequestInit): Promise<Response>;
  signOut(): Promise<void>;
}

export type RawOAuthInitResult =
  | { session: OAuthSessionLike; state?: never }
  | { session: OAuthSessionLike; state: string | null };

export interface RawOAuthCallbackResult {
  session: OAuthSessionLike;
  state: string | null;
}

export interface RawOAuthAuthorizeOptions {
  scope: string;
  state?: string;
  prompt?: string;
}

/**
 * Minimal structural client interface implemented by
 * `BrowserOAuthClient` from `@atproto/oauth-client-browser` and by test fakes.
 */
export interface OAuthClientLike {
  init(refresh?: boolean): Promise<RawOAuthInitResult | undefined>;
  initCallback(
    params?: URLSearchParams | null,
    redirectUri?: string
  ): Promise<RawOAuthCallbackResult>;
  initRestore(refresh?: boolean): Promise<{ session: OAuthSessionLike } | undefined>;
  restore(did: string, refresh?: boolean | 'auto'): Promise<OAuthSessionLike>;
  signInRedirect(identifier: string, options?: RawOAuthAuthorizeOptions): Promise<never>;
  revoke(did: string): Promise<void>;
}

export interface OfficialBrowserOAuthClientOptions {
  clientMetadata: typeof PANTRY_CLIENT_METADATA;
  handleResolver: unknown;
  responseMode: 'fragment';
  onSessionDeleted?: (sub: string, cause: unknown) => void;
  onSessionUpdated?: (sub: string, session: unknown) => void;
}

/**
 * The subset of the official package the adapter constructs. Injectable so
 * tests never import or touch the real SDK.
 */
export interface OAuthSdkBindings {
  BrowserOAuthClient: new (options: OfficialBrowserOAuthClientOptions) => OAuthClientLike;
  AtprotoDohHandleResolver: new (options: { dohEndpoint: string | URL }) => unknown;
}

export interface AuthSessionProfile {
  did: string;
  sub: string;
  issuer: string;
  audience: string;
  scope: string;
  hasPantryScope: boolean;
  expiresAt: number | null;
  expired: boolean;
}

export type AuthInitResult =
  | { status: 'signed-out' }
  | {
      status: 'signed-in';
      source: 'callback';
      state: string | null;
      session: AuthSessionProfile;
    }
  | { status: 'signed-in'; source: 'restore'; session: AuthSessionProfile };

export interface AuthCallbackResult {
  session: AuthSessionProfile;
  state: string | null;
}

export interface InitializeOptions {
  refresh?: boolean;
}

export interface RestoreOptions {
  refresh?: boolean | 'auto';
}

export interface SessionProfileOptions {
  refresh?: boolean | 'auto';
}

export interface SignInOptions {
  state?: string;
  prompt?: string;
}

export interface AuthSessionService {
  /** DID of the active session, or null when signed out/uninitialized. */
  readonly activeDid: string | null;

  /**
   * Opt-in client creation: load the SDK lazily, then run `oauth.init()` once
   * per app launch (callback handling or restore). A missing session resolves
   * to `{ status: 'signed-out' }`.
   */
  initialize(options?: InitializeOptions): Promise<AuthInitResult>;

  /** Force callback processing, optionally with explicit URL params. */
  handleCallback(params?: URLSearchParams | null): Promise<AuthCallbackResult>;

  /** Restore a stored session by DID (persisted separately by the app). */
  restore(did: string, options?: RestoreOptions): Promise<AuthSessionProfile>;

  /**
   * Start the full-page redirect flow with Pantry-only scopes. Uses
   * `signInRedirect`, never a popup or `signInWithRedirect`.
   */
  signIn(identifier: string, options?: SignInOptions): Promise<never>;

  /** Read the active session profile/token info (auto-refreshes when near expiry). */
  getSessionProfile(options?: SessionProfileOptions): Promise<AuthSessionProfile | null>;

  /** Force a token refresh through the SDK for the active session. */
  refreshSession(): Promise<AuthSessionProfile | null>;

  /** DPoP-authenticated fetch through the active session. */
  fetch(path: `/${string}`, init?: RequestInit): Promise<Response>;

  /** Revoke the session and clear active state; local pantry data is untouched. */
  signOut(): Promise<void>;
}

export interface CreateOAuthSessionServiceOptions {
  /** Injectable SDK loader; defaults to a lazy dynamic import of the official package. */
  loadSdk?: () => Promise<OAuthSdkBindings>;
  dohEndpoint?: string | URL;
  onSessionDeleted?: (did: string, error: AuthError) => void;
  onSessionUpdated?: (did: string) => void;
}

/** Lazy SDK loader: importing this module never loads the OAuth package. */
export async function loadOfficialOAuthSdk(): Promise<OAuthSdkBindings> {
  const sdk = await import('@atproto/oauth-client-browser');
  return sdk as unknown as OAuthSdkBindings;
}

function normalizeExpiresAt(value: unknown): number | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.getTime() : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

async function readProfile(
  session: OAuthSessionLike,
  refresh?: boolean | 'auto'
): Promise<AuthSessionProfile> {
  const info = await session.getTokenInfo(refresh ?? 'auto');
  const did = session.did || info.sub;
  const scope = typeof info.scope === 'string' ? info.scope : '';
  return {
    did,
    sub: info.sub || session.sub || did,
    issuer: typeof info.iss === 'string' ? info.iss : '',
    audience: typeof info.aud === 'string' ? info.aud : '',
    scope,
    hasPantryScope: hasPantryScope(scope),
    expiresAt: normalizeExpiresAt(info.expiresAt),
    expired: info.expired === true
  };
}

function isCallbackParams(params: URLSearchParams | null | undefined): params is URLSearchParams {
  return params instanceof URLSearchParams && params.has('state') && (params.has('code') || params.has('error'));
}

/**
 * Browser OAuth session boundary implementing {@link AuthSessionService} over
 * the official `@atproto/oauth-client-browser` client. Construction is inert:
 * the SDK is dynamically imported and the client constructed only when an
 * auth method is actually called, so local-only startup never loads it.
 */
export function createBrowserOAuthSessionService(
  options: CreateOAuthSessionServiceOptions = {}
): AuthSessionService {
  const loadSdk = options.loadSdk ?? loadOfficialOAuthSdk;
  const dohEndpoint = options.dohEndpoint ?? PANTRY_DOH_ENDPOINT;

  let clientPromise: Promise<OAuthClientLike> | null = null;
  let activeSession: OAuthSessionLike | null = null;
  let activeDidValue: string | null = null;

  function setActiveSession(session: OAuthSessionLike): void {
    activeSession = session;
    activeDidValue = session.did;
  }

  function clearActiveSession(): void {
    activeSession = null;
    activeDidValue = null;
  }

  async function buildClient(): Promise<OAuthClientLike> {
    const sdk = await loadSdk();
    const handleResolver = new sdk.AtprotoDohHandleResolver({ dohEndpoint });
    const metadata: typeof PANTRY_CLIENT_METADATA = {
      ...PANTRY_CLIENT_METADATA,
      redirect_uris: [...PANTRY_CLIENT_METADATA.redirect_uris]
    };
    return new sdk.BrowserOAuthClient({
      clientMetadata: metadata,
      handleResolver,
      responseMode: 'fragment',
      onSessionDeleted(sub, cause) {
        if (activeSession?.did === sub || activeDidValue === sub) clearActiveSession();
        options.onSessionDeleted?.(sub, normalizeAuthError(cause));
      },
      onSessionUpdated(sub) {
        options.onSessionUpdated?.(sub);
      }
    });
  }

  function ensureClient(): Promise<OAuthClientLike> {
    if (!clientPromise) {
      clientPromise = buildClient().catch((error) => {
        clientPromise = null;
        throw error;
      });
    }
    return clientPromise;
  }

  async function updateActiveProfile(
    session: OAuthSessionLike,
    refresh: boolean | 'auto'
  ): Promise<AuthSessionProfile> {
    try {
      const profile = await readProfile(session, refresh);
      setActiveSession(session);
      return profile;
    } catch (error) {
      const authError = normalizeAuthError(error);
      if (authError.kind === 'session') clearActiveSession();
      throw authError;
    }
  }

  function clearOnSessionError(error: unknown): AuthError {
    const authError = normalizeAuthError(error);
    if (authError.kind === 'session') clearActiveSession();
    return authError;
  }

  const service: AuthSessionService = {
    get activeDid() {
      return activeDidValue;
    },

    async initialize(initializeOptions?: InitializeOptions): Promise<AuthInitResult> {
      try {
        const client = await ensureClient();
        const result = await client.init(initializeOptions?.refresh);
        if (!result) {
          clearActiveSession();
          return { status: 'signed-out' };
        }
        const profile = await updateActiveProfile(
          result.session,
          initializeOptions?.refresh === false ? false : 'auto'
        );
        if (Object.prototype.hasOwnProperty.call(result, 'state')) {
          const state = (result as { state?: string | null }).state ?? null;
          return { status: 'signed-in', source: 'callback', state, session: profile };
        }
        return { status: 'signed-in', source: 'restore', session: profile };
      } catch (error) {
        throw clearOnSessionError(error);
      }
    },

    async handleCallback(params?: URLSearchParams | null): Promise<AuthCallbackResult> {
      if (params !== undefined && !isCallbackParams(params)) {
        throw new AuthError({
          kind: 'callback',
          code: 'missing_callback_params',
          message: 'OAuth callback parameters are missing state or code/error'
        });
      }
      try {
        const client = await ensureClient();
        const result =
          params === undefined ? await client.initCallback() : await client.initCallback(params);
        const profile = await updateActiveProfile(result.session, 'auto');
        return { session: profile, state: result.state ?? null };
      } catch (error) {
        const authError = normalizeAuthError(error);
        if (authError.kind === 'transient' && /No OAuth callback parameters/i.test(authError.message)) {
          throw new AuthError({
            kind: 'callback',
            code: 'missing_callback_params',
            message: authError.message,
            cause: error
          });
        }
        throw clearOnSessionError(error);
      }
    },

    async restore(did: string, restoreOptions?: RestoreOptions): Promise<AuthSessionProfile> {
      try {
        const client = await ensureClient();
        const session = await client.restore(did, restoreOptions?.refresh ?? 'auto');
        return await updateActiveProfile(session, restoreOptions?.refresh === false ? false : 'auto');
      } catch (error) {
        throw clearOnSessionError(error);
      }
    },

    async signIn(identifier: string, signInOptions?: SignInOptions): Promise<never> {
      try {
        const client = await ensureClient();
        const authorizeOptions: RawOAuthAuthorizeOptions = {
          scope: buildPantryScope()
        };
        if (signInOptions?.state !== undefined) authorizeOptions.state = signInOptions.state;
        if (signInOptions?.prompt !== undefined) authorizeOptions.prompt = signInOptions.prompt;
        await client.signInRedirect(identifier, authorizeOptions);
        throw new AuthError({
          kind: 'unexpected',
          code: 'sign_in_did_not_redirect',
          message: 'Sign-in did not redirect to the authorization server'
        });
      } catch (error) {
        throw normalizeAuthError(error);
      }
    },

    async getSessionProfile(
      profileOptions?: SessionProfileOptions
    ): Promise<AuthSessionProfile | null> {
      const session = activeSession;
      if (!session) return null;
      return updateActiveProfile(session, profileOptions?.refresh ?? 'auto');
    },

    async refreshSession(): Promise<AuthSessionProfile | null> {
      const session = activeSession;
      if (!session) return null;
      return updateActiveProfile(session, true);
    },

    async fetch(path: `/${string}`, init?: RequestInit): Promise<Response> {
      const session = activeSession;
      if (!session) {
        throw new AuthError({
          kind: 'session',
          code: 'not_signed_in',
          expectedSession: true,
          retryable: false,
          message: 'No active AT Protocol session'
        });
      }
      try {
        return await session.fetchHandler(path, init);
      } catch (error) {
        throw clearOnSessionError(error);
      }
    },

    async signOut(): Promise<void> {
      const did = activeSession?.did ?? activeDidValue;
      if (!did) {
        clearActiveSession();
        return;
      }
      try {
        const client = await ensureClient();
        await client.revoke(did);
      } catch (error) {
        throw normalizeAuthError(error);
      } finally {
        clearActiveSession();
      }
    }
  };

  return service;
}
