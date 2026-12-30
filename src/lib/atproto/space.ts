import { PANTRY_SPACE_NSID } from '../shared/records.ts';
import { isValidTid } from '../shared/tid.ts';

/**
 * Private household Space lifecycle boundary over the official
 * `@atproto/lex-space` SDK. The SDK is loaded dynamically on the first
 * operation, and tests inject a fake `SpaceSdkBindings`, so importing this
 * module or constructing a service never loads the SDK or makes a network call.
 */
export const SPACE_URI_PREFIX = 'at:space/';
export const MAX_MEMBERS_PER_CALL = 100;

const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;

/**
 * Non-public member-space policy for the Pantry household Space. `allowedApps`
 * is intentionally omitted for v1: a static public browser client cannot
 * provide client attestation, so the access boundary is the non-public policy
 * plus the explicit member list.
 */
export interface SpacePolicy {
  readonly publicRead: false;
  readonly publicWrite: false;
}

export const PANTRY_SPACE_POLICY: SpacePolicy = Object.freeze({
  publicRead: false,
  publicWrite: false
});

/** A member entry in the `com.atproto.memberspace.defs#member` wire shape. */
export interface SpaceMember {
  readonly did: string;
  readonly read: boolean;
  readonly write: boolean;
}

/** A writer-set entry mapped from the Space host's `repoWrite`/`repoRemoved`. */
export type SpaceWriter =
  | {
      readonly did: string;
      readonly status: 'active';
      readonly spaceRev: string;
      readonly repoRev: string;
      readonly data?: Uint8Array;
    }
  | {
      readonly did: string;
      readonly status: 'removed';
      readonly spaceRev: string;
    };

export interface ParsedSpaceUri {
  readonly uri: string;
  readonly authority: string;
  readonly spaceType: typeof PANTRY_SPACE_NSID;
  readonly skey: string;
}

export interface CreatedSpace extends ParsedSpaceUri {
  readonly policy: SpacePolicy;
}

export interface CreateSpaceOptions {
  /**
   * Optional explicit TID space key. When omitted, the PDS generates a TID
   * for the `tid`-keyed Pantry Space type; the returned full Space URI is the
   * value the caller persists.
   */
  readonly skey?: string;
}

export interface ListWritersOptions {
  readonly limit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

export interface ListMembersOptions {
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface ListSpacesOptions {
  readonly spaceDid?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

/** A Pantry Space returned by `com.atproto.space.listSpaces` for the account. */
export interface ListedSpace extends ParsedSpaceUri {
  readonly repoRev: string | null;
  readonly spaceRev: string | null;
}

export type SpaceErrorKind =
  | 'auth'
  | 'session'
  | 'transient'
  | 'rate-limit'
  | 'conflict'
  | 'permanent'
  | 'config'
  | 'authority';

export interface SpaceErrorOptions {
  readonly kind: SpaceErrorKind;
  readonly code?: string;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly message: string;
  readonly cause?: unknown;
}

/**
 * Typed Space failure. Callers must keep local pantry data intact for every
 * kind; `kind` only decides whether to re-authenticate, require authority,
 * surface a configuration/rollout error, or retry with backoff.
 */
export class SpaceError extends Error {
  readonly kind: SpaceErrorKind;
  readonly code?: string;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(options: SpaceErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SpaceError';
    this.kind = options.kind;
    this.code = options.code;
    this.status = options.status;
    this.retryable = options.retryable ?? (options.kind === 'transient' || options.kind === 'rate-limit');
  }
}

export function isSpaceError(error: unknown): error is SpaceError {
  return error instanceof SpaceError;
}

/**
 * Minimal authenticated-agent shape passed to Space operations. `OAuthSession`
 * satisfies it structurally (`did` plus a DPoP `fetchHandler`).
 */
export interface SpaceAgentLike {
  readonly did: string;
  fetchHandler(path: `/${string}`, init: RequestInit): Promise<Response>;
}

export interface SpaceClientLike {
  readonly uri: string;
  writers(options?: {
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
  }): AsyncIterable<unknown>;
}

export interface SpaceClientClassLike {
  createSpace(
    agent: SpaceAgentLike,
    spaceType: unknown,
    input: { policy: unknown; skey?: string },
    options?: { signal?: AbortSignal }
  ): Promise<SpaceClientLike>;
  openSpace(
    spaceType: unknown,
    spaceUri: string,
    options: { agent: SpaceAgentLike }
  ): SpaceClientLike;
}

export interface MemberspaceManagerLike {
  putMembers?(members: readonly SpaceMember[], options?: { signal?: AbortSignal }): Promise<void>;
  removeMembers?(dids: readonly string[], options?: { signal?: AbortSignal }): Promise<void>;
  members?(options?: {
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
  }): AsyncIterable<unknown>;
}

export interface SpaceManagerClassLike {
  open(
    agent: SpaceAgentLike,
    spaceUri: string,
    options?: { policies?: readonly unknown[]; signal?: AbortSignal }
  ): Promise<unknown>;
}

/**
 * The subset of `@atproto/lex-space` and `@atproto/lex` the adapter uses.
 * Injectable so tests never import or touch the real SDK.
 */
export interface SpaceSdkBindings {
  SpaceClient: SpaceClientClassLike;
  SpaceManager: SpaceManagerClassLike;
  MemberspacePolicyManager: unknown;
  memberspace: {
    policy: {
      $build(input: { publicRead: boolean; publicWrite: boolean }): unknown;
    };
  };
  pantrySpaceType: unknown;
  /** Official `com.atproto.space.listSpaces` query action, injected for tests. */
  listSpaces?(
    agent: SpaceAgentLike,
    params: {
      spaceDid?: string;
      spaceType?: string;
      limit?: number;
      cursor?: string;
    },
    options?: { signal?: AbortSignal }
  ): Promise<unknown>;
}

export interface SpaceService {
  /**
   * List Pantry Spaces the authenticated account has written to or is the
   * authority for, using `com.atproto.space.listSpaces`.
   */
  listSpaces(agent: SpaceAgentLike, options?: ListSpacesOptions): Promise<ListedSpace[]>;

  /**
   * Create a private Pantry Space with the authenticated account as authority.
   * Policy is always `publicRead: false`, `publicWrite: false`, with no
   * `allowedApps`.
   */
  createSpace(agent: SpaceAgentLike, options?: CreateSpaceOptions): Promise<CreatedSpace>;

  /** Read the Space writer set, mapping `repoWrite`/`repoRemoved` entries. */
  listWriters(
    agent: SpaceAgentLike,
    spaceUri: string,
    options?: ListWritersOptions
  ): Promise<SpaceWriter[]>;

  /** Read the member list. Authority-only per the memberspace policy RPCs. */
  listMembers(
    agent: SpaceAgentLike,
    spaceUri: string,
    options?: ListMembersOptions
  ): Promise<SpaceMember[]>;

  /** Add members or replace their read/write access. Authority-only. */
  putMembers(
    agent: SpaceAgentLike,
    spaceUri: string,
    members: readonly SpaceMember[]
  ): Promise<void>;

  /** Remove members from the member list. Authority-only. */
  removeMembers(agent: SpaceAgentLike, spaceUri: string, dids: readonly string[]): Promise<void>;
}

export interface CreateSpaceServiceOptions {
  /** Injectable SDK loader; defaults to a lazy dynamic import of the official packages. */
  loadSdk?: () => Promise<SpaceSdkBindings>;
}

/**
 * Lazy official SDK loader: importing this module never loads `@atproto/lex` or
 * `@atproto/lex-space`. The Pantry Space schema uses key type `tid` and is
 * passed to `SpaceClient.createSpace`/`openSpace`; record collections are not
 * needed for lifecycle calls (record transport owns its own schema use).
 */
export async function loadOfficialSpaceSdk(): Promise<SpaceSdkBindings> {
  const [lexSpace, lex] = await Promise.all([import('@atproto/lex-space'), import('@atproto/lex')]);
  const pantrySpaceType = lex.l.space('tid', PANTRY_SPACE_NSID, []);
  const listSpaces = async (
    agent: SpaceAgentLike,
    params: {
      spaceDid?: string;
      spaceType?: string;
      limit?: number;
      cursor?: string;
    },
    options: { signal?: AbortSignal } = {}
  ) => {
    const client = new lex.Client(agent as never);
    return await lexSpace.listSpaces(client as never, params as never, options as never);
  };
  return {
    SpaceClient: lexSpace.SpaceClient,
    SpaceManager: lexSpace.SpaceManager,
    MemberspacePolicyManager: lexSpace.MemberspacePolicyManager,
    memberspace: lexSpace.memberspace,
    pantrySpaceType,
    listSpaces
  } as unknown as SpaceSdkBindings;
}

function isValidDid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 2048 &&
    !value.endsWith(':') &&
    !value.endsWith('%') &&
    DID_PATTERN.test(value)
  );
}

function invalidSpaceUri(message: string): SpaceError {
  return new SpaceError({ kind: 'permanent', code: 'InvalidSpaceUri', message });
}

/**
 * Parse and validate a full Pantry Space URI:
 * `at:space/<authority>/xyz.grrrck.pantry.space/<tid>`.
 */
export function parseSpaceUri(uri: string): ParsedSpaceUri {
  if (typeof uri !== 'string' || !uri.startsWith(SPACE_URI_PREFIX)) {
    throw invalidSpaceUri('Space URI must start with "at:space/"');
  }
  const parts = uri.slice(SPACE_URI_PREFIX.length).split('/');
  if (parts.length !== 3) {
    throw invalidSpaceUri('Space URI must be at:space/<authority>/<spaceType>/<skey>');
  }
  const [authority, spaceType, skey] = parts as [string, string, string];
  if (!isValidDid(authority)) {
    throw invalidSpaceUri('Space URI has an invalid authority DID');
  }
  if (spaceType !== PANTRY_SPACE_NSID) {
    throw invalidSpaceUri(`Space URI must use the Pantry Space type ${PANTRY_SPACE_NSID}`);
  }
  if (!isValidTid(skey)) {
    throw invalidSpaceUri('Space URI must use a TID space key');
  }
  return { uri, authority, spaceType: PANTRY_SPACE_NSID, skey };
}

/**
 * Pick the household Space to reconnect to when a fresh sign-in has no saved
 * Space URI. Prefer a Space this account is the authority of, then the most
 * recent revision; deterministic URI tie-break.
 */
export function selectPantrySpace(
  spaces: readonly ListedSpace[],
  accountDid: string
): ListedSpace | null {
  if (!Array.isArray(spaces) || !isValidDid(accountDid)) return null;
  const candidates = spaces.filter(
    (space) =>
      space &&
      typeof space.uri === 'string' &&
      space.spaceType === PANTRY_SPACE_NSID &&
      isValidDid(space.authority)
  );
  if (candidates.length === 0) return null;
  const owned = candidates.filter((space) => space.authority === accountDid);
  const pool = owned.length > 0 ? owned : [...candidates];
  const revision = (space: ListedSpace) => space.spaceRev ?? space.repoRev ?? '';
  return (
    [...pool].sort((a, b) => {
      const byRevision = revision(b).localeCompare(revision(a));
      return byRevision !== 0 ? byRevision : a.uri.localeCompare(b.uri);
    })[0] ?? null
  );
}

function invalidRequest(message: string): SpaceError {
  return new SpaceError({ kind: 'permanent', code: 'InvalidRequest', message });
}

function invalidResponse(message: string): SpaceError {
  return new SpaceError({ kind: 'permanent', code: 'InvalidResponse', message });
}

function unauthenticated(message = 'An authenticated atproto agent is required'): SpaceError {
  return new SpaceError({ kind: 'auth', code: 'unauthenticated', message });
}

function assertAgent(agent: SpaceAgentLike | null | undefined): SpaceAgentLike {
  if (
    !agent ||
    typeof agent !== 'object' ||
    !isValidDid(agent.did) ||
    typeof agent.fetchHandler !== 'function'
  ) {
    throw unauthenticated();
  }
  return agent;
}

function assertAuthority(agent: SpaceAgentLike, space: ParsedSpaceUri): void {
  if (agent.did !== space.authority) {
    throw new SpaceError({
      kind: 'authority',
      code: 'NotAuthorized',
      message: `Only the Space authority (${space.authority}) can manage ${space.uri}`
    });
  }
}

function normalizeMembers(members: readonly SpaceMember[]): SpaceMember[] {
  if (!Array.isArray(members) || members.length === 0) {
    throw invalidRequest('putMembers requires at least one member');
  }
  if (members.length > MAX_MEMBERS_PER_CALL) {
    throw invalidRequest(`putMembers accepts at most ${MAX_MEMBERS_PER_CALL} members per call`);
  }
  return members.map((member) => {
    if (
      !member ||
      typeof member !== 'object' ||
      !isValidDid(member.did) ||
      typeof member.read !== 'boolean' ||
      typeof member.write !== 'boolean'
    ) {
      throw invalidRequest('Each member requires a valid did, read boolean, and write boolean');
    }
    return { did: member.did, read: member.read, write: member.write };
  });
}

function normalizeDids(dids: readonly string[]): string[] {
  if (!Array.isArray(dids) || dids.length === 0) {
    throw invalidRequest('removeMembers requires at least one DID');
  }
  if (dids.length > MAX_MEMBERS_PER_CALL) {
    throw invalidRequest(`removeMembers accepts at most ${MAX_MEMBERS_PER_CALL} DIDs per call`);
  }
  return dids.map((did) => {
    if (!isValidDid(did)) throw invalidRequest('Each DID must be a valid atproto DID');
    return did;
  });
}

function mapWriterEntry(entry: unknown): SpaceWriter | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const raw = entry as Record<string, unknown>;
  const type = raw.$type;
  if (type === 'com.atproto.space.defs#repoWrite') {
    if (
      typeof raw.repo !== 'string' ||
      typeof raw.spaceRev !== 'string' ||
      typeof raw.repoRev !== 'string'
    ) {
      throw invalidResponse('Malformed repoWrite entry in writer set');
    }
    return {
      did: raw.repo,
      status: 'active',
      spaceRev: raw.spaceRev,
      repoRev: raw.repoRev,
      ...(raw.data instanceof Uint8Array ? { data: raw.data } : {})
    };
  }
  if (type === 'com.atproto.space.defs#repoRemoved') {
    if (typeof raw.repo !== 'string' || typeof raw.spaceRev !== 'string') {
      throw invalidResponse('Malformed repoRemoved entry in writer set');
    }
    return { did: raw.repo, status: 'removed', spaceRev: raw.spaceRev };
  }
  return null;
}

function mapMember(entry: unknown): SpaceMember {
  if (typeof entry !== 'object' || entry === null) {
    throw invalidResponse('Malformed member entry');
  }
  const raw = entry as Record<string, unknown>;
  if (
    typeof raw.did !== 'string' ||
    typeof raw.read !== 'boolean' ||
    typeof raw.write !== 'boolean'
  ) {
    throw invalidResponse('Malformed member entry');
  }
  return { did: raw.did, read: raw.read, write: raw.write };
}

function requireMemberspaceManager(manager: unknown, method: 'members' | 'putMembers' | 'removeMembers'): MemberspaceManagerLike {
  if (
    typeof manager !== 'object' ||
    manager === null ||
    typeof (manager as Record<string, unknown>)[method] !== 'function'
  ) {
    throw new SpaceError({
      kind: 'permanent',
      code: 'UnsupportedPolicy',
      message: 'Space is not governed by a com.atproto.memberspace policy'
    });
  }
  return manager as MemberspaceManagerLike;
}

// ---------------------------------------------------------------------------
// SDK error normalization (no static import of SDK error classes)
// ---------------------------------------------------------------------------

const TOKEN_ERROR_CLASS_NAMES = new Set(['TokenRefreshError', 'TokenRevokedError', 'TokenInvalidError']);

const AUTH_METHOD_UNSATISFIABLE_MESSAGES = [
  /^Client authentication method ".+" no longer supported$/,
  /^Failed to load private key$/,
  /^Unsupported auth method /
];

const AUTH_ERROR_KINDS = new Set(['session', 'callback', 'config', 'transient', 'unexpected']);
const MAX_CAUSE_DEPTH = 8;

const CONFIG_ERROR_CODES = new Set([
  'AppNotAuthorized',
  'InvalidClientAttestation',
  'invalid_scope',
  'invalid_client',
  'invalid_client_metadata',
  'invalid_redirect_uri',
  'unauthorized_client'
]);

const AUTHORITY_ERROR_CODES = new Set(['NotAuthorized', 'AccountNotAuthorized']);

const CONFLICT_ERROR_CODES = new Set(['SpaceAlreadyExists', 'RecordAlreadyExists']);

const AUTH_ERROR_CODES = new Set([
  'AuthenticationRequired',
  'InvalidDelegationToken',
  'TokenExpired',
  'BadJwt',
  'BadJwtSignature',
  'BadJwtAudience',
  'BadJwtIssuer'
]);

const VERIFICATION_ERROR_CLASS_NAMES = new Set([
  'SpaceRepoVerificationError',
  'RepoGapError',
  'SpaceMacError',
  'SpaceSignatureError',
  'SpaceTokenError',
  'SpaceKemError',
  'SpaceMetaArchiveError'
]);

const FETCH_ERROR_CLASS_NAMES = new Set(['FetchError', 'FetchRequestError', 'FetchResponseError']);

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 522, 524]);
const CONFIG_OAUTH_ERROR_CODES = new Set([
  ...CONFIG_ERROR_CODES,
  'access_denied',
  'invalid_grant'
]);

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown Space error';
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

function hasField(error: unknown, key: string): boolean {
  return typeof error === 'object' && error !== null && key in error;
}

function errorClassNames(error: unknown): string[] {
  const names: string[] = [];
  if (typeof error !== 'object' || error === null) return names;
  const name = (error as { name?: unknown }).name;
  if (typeof name === 'string' && name.length > 0 && name !== 'Error') names.push(name);
  const constructor = (error as { constructor?: unknown }).constructor;
  if (typeof constructor === 'function') {
    const constructorName = (constructor as { name?: unknown }).name;
    if (
      typeof constructorName === 'string' &&
      constructorName.length > 0 &&
      constructorName !== 'Error' &&
      !names.includes(constructorName)
    ) {
      names.push(constructorName);
    }
  }
  return names;
}

function readStatus(error: unknown): number | undefined {
  const direct = readNumberField(error, 'status');
  if (direct !== undefined) return direct;
  const response = readObjectField(error, 'response');
  if (!response) return undefined;
  return readNumberField(response, 'status') ?? readNumberField(response, 'statusCode');
}

function readShouldRetry(error: unknown): boolean | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const shouldRetry = (error as { shouldRetry?: unknown }).shouldRetry;
  if (typeof shouldRetry !== 'function') return undefined;
  try {
    const result = (shouldRetry as () => unknown).call(error);
    return typeof result === 'boolean' ? result : undefined;
  } catch {
    return undefined;
  }
}

function hasErrorCodeField(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'error' in error;
}

function isTokenErrorShape(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { sub?: unknown }).sub === 'string' &&
    typeof (error as { message?: unknown }).message === 'string'
  );
}

function isAuthErrorShape(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const kind = readStringField(error, 'kind');
  return (
    kind !== undefined &&
    AUTH_ERROR_KINDS.has(kind) &&
    typeof (error as { expectedSession?: unknown }).expectedSession === 'boolean'
  );
}

function isAuthMethodUnsatisfiableError(names: readonly string[], message: string): boolean {
  return (
    names.includes('AuthMethodUnsatisfiableError') ||
    AUTH_METHOD_UNSATISFIABLE_MESSAGES.some((pattern) => pattern.test(message))
  );
}

function isOAuthResponseErrorShape(error: unknown): boolean {
  return (
    hasField(error, 'response') &&
    hasField(error, 'payload') &&
    hasField(error, 'error') &&
    hasField(error, 'errorDescription') &&
    readStatus(error) !== undefined
  );
}

function isFetchErrorShape(error: unknown): boolean {
  const statusCode = readNumberField(error, 'statusCode');
  return statusCode !== undefined;
}

function isUnsupportedSpacePolicyShape(error: unknown): boolean {
  const policy = readObjectField(error, 'policy');
  return policy !== undefined && typeof policy.$type === 'string';
}

function isXrpcErrorShape(error: unknown, names: readonly string[]): boolean {
  if (names.some((name) => name.startsWith('Xrpc'))) return true;
  if (isFetchErrorShape(error)) return false;
  return hasErrorCodeField(error) && readShouldRetry(error) !== undefined;
}

function makeError(
  kind: SpaceErrorKind,
  options: {
    code?: string;
    status?: number;
    retryable?: boolean;
    message: string;
    cause: unknown;
  }
): SpaceError {
  return new SpaceError({
    kind,
    code: options.code,
    status: options.status,
    retryable: options.retryable,
    message: options.message,
    cause: options.cause
  });
}

function classifyAbortFailure(error: unknown, cause: unknown): SpaceError | null {
  const names = errorClassNames(error);
  if (names.includes('AbortError') || (error instanceof DOMException && error.name === 'AbortError')) {
    return makeError('transient', {
      code: 'aborted',
      retryable: false,
      message: errorMessage(error),
      cause
    });
  }
  return null;
}

function classifyAuthError(error: unknown, cause: unknown): SpaceError | null {
  const names = errorClassNames(error);
  if (!names.includes('AuthError') && !isAuthErrorShape(error)) return null;
  const message = errorMessage(error);
  const code = readStringField(error, 'error') ?? readStringField(error, 'code');
  const status = readStatus(error);
  const kind = readStringField(error, 'kind');
  const expectedSession = (error as { expectedSession?: unknown }).expectedSession === true;
  const retryable = (error as { retryable?: unknown }).retryable;

  if (kind === 'session' || expectedSession) {
    return makeError('session', {
      code: code ?? names[0] ?? 'AuthError',
      status,
      retryable: false,
      message,
      cause
    });
  }
  if (kind === 'config') {
    return makeError('config', { code, status, retryable: false, message, cause });
  }
  if (kind === 'callback') {
    return makeError('auth', {
      code: code ?? 'AuthError',
      status,
      retryable: false,
      message,
      cause
    });
  }
  if (kind === 'transient') {
    if (code === 'aborted') {
      return makeError('transient', {
        code: 'aborted',
        status,
        retryable: false,
        message,
        cause
      });
    }
    return makeError('transient', {
      code: code ?? 'AuthError',
      status,
      retryable: typeof retryable === 'boolean' ? retryable : true,
      message,
      cause
    });
  }
  return makeError('permanent', {
    code: code ?? names[0] ?? 'AuthError',
    status,
    retryable: false,
    message,
    cause
  });
}

function classifySessionFailure(error: unknown, cause: unknown): SpaceError | null {
  const names = errorClassNames(error);
  const message = errorMessage(error);
  const code = readStringField(error, 'error') ?? readStringField(error, 'code');

  const authError = classifyAuthError(error, cause);
  if (authError) return authError;

  const authMethodUnsatisfiable = isAuthMethodUnsatisfiableError(names, message);
  if (
    names.some((name) => TOKEN_ERROR_CLASS_NAMES.has(name)) ||
    isTokenErrorShape(error) ||
    authMethodUnsatisfiable
  ) {
    const fallback = authMethodUnsatisfiable
      ? 'AuthMethodUnsatisfiableError'
      : names[0] ?? 'SessionError';
    return makeError('session', {
      code: code ?? fallback,
      retryable: false,
      message,
      cause
    });
  }
  return null;
}

function classifyOAuthCallbackFailure(error: unknown, cause: unknown): SpaceError | null {
  const names = errorClassNames(error);
  if (
    !names.includes('OAuthCallbackError') &&
    !(hasField(error, 'params') && hasField(error, 'state'))
  ) {
    return null;
  }
  const params = (error as { params?: unknown }).params;
  const message = errorMessage(error);
  const code = readStringField(error, 'error') ?? readStringField(error, 'code');
  const oauthError = params instanceof URLSearchParams ? params.get('error') : null;
  const description =
    (params instanceof URLSearchParams ? params.get('error_description') : null) ?? message;
  const callbackCode = oauthError ?? code ?? 'callback_error';
  const kind: SpaceErrorKind =
    oauthError && CONFIG_OAUTH_ERROR_CODES.has(oauthError) ? 'config' : 'auth';
  return makeError(kind, {
    code: callbackCode,
    retryable: false,
    message: description,
    cause
  });
}

function classifyOAuthResponseFailure(error: unknown, cause: unknown): SpaceError | null {
  const names = errorClassNames(error);
  if (!names.includes('OAuthResponseError') && !isOAuthResponseErrorShape(error)) return null;
  const message = errorMessage(error);
  const code = readStringField(error, 'error') ?? readStringField(error, 'code');
  const status = readStatus(error);
  const payload = readObjectField(error, 'payload');
  const oauthCode = code ?? (payload ? readStringField(payload, 'error') : undefined);

  if (status === 429) {
    return makeError('rate-limit', {
      code: oauthCode ?? 'RateLimitExceeded',
      status,
      retryable: true,
      message,
      cause
    });
  }
  if (status !== undefined && status >= 500) {
    return makeError('transient', {
      code: oauthCode ?? `http_${status}`,
      status,
      retryable: true,
      message,
      cause
    });
  }
  if (oauthCode === 'invalid_grant') {
    return makeError('session', {
      code: oauthCode,
      status,
      retryable: false,
      message,
      cause
    });
  }
  if (oauthCode !== undefined && CONFIG_OAUTH_ERROR_CODES.has(oauthCode)) {
    return makeError('config', {
      code: oauthCode,
      status,
      retryable: false,
      message,
      cause
    });
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return makeError('config', {
      code: oauthCode ?? `http_${status}`,
      status,
      retryable: false,
      message,
      cause
    });
  }
  return makeError('transient', {
    code: oauthCode,
    status,
    retryable: true,
    message,
    cause
  });
}

function classifyFetchFailure(error: unknown, cause: unknown): SpaceError | null {
  const names = errorClassNames(error);
  if (
    !FETCH_ERROR_CLASS_NAMES.has(names[0] ?? '') &&
    !names.some((name) => FETCH_ERROR_CLASS_NAMES.has(name)) &&
    !isFetchErrorShape(error)
  ) {
    return null;
  }
  const code = readStringField(error, 'error') ?? readStringField(error, 'code');
  return makeError('transient', {
    code: code ?? names[0] ?? 'FetchError',
    retryable: true,
    message: errorMessage(error),
    cause
  });
}

function readCause(error: unknown): unknown {
  if (typeof error !== 'object' || error === null || !('cause' in error)) return undefined;
  return (error as { cause?: unknown }).cause;
}

/**
 * Walk an XrpcFetchError's `.cause` chain (the real `@atproto/lex-rpc` wraps
 * `agent.fetchHandler` rejections) and apply session/auth/callback/abort rules
 * before falling back to the wrapper's retryability.
 */
function classifyCauseChain(wrapper: unknown): SpaceError | null {
  const seen = new Set<object>();
  if (typeof wrapper === 'object' && wrapper !== null) seen.add(wrapper);
  let current = readCause(wrapper);
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth++) {
    if (typeof current === 'object') {
      if (seen.has(current)) break;
      seen.add(current);
    }
    const failure =
      classifyAbortFailure(current, wrapper) ??
      classifySessionFailure(current, wrapper) ??
      classifyOAuthCallbackFailure(current, wrapper) ??
      classifyOAuthResponseFailure(current, wrapper);
    if (failure) return failure;
    current = readCause(current);
  }
  return null;
}

/**
 * Classify SDK, OAuth, fetch, and validation failures into stable Space error
 * kinds. SDK classes are matched by constructor/error name and documented
 * own-property shapes (including minified-safe shapes), so this module never
 * imports the SDK at runtime.
 */
export function normalizeSpaceError(error: unknown): SpaceError {
  if (error instanceof SpaceError) return error;

  const names = errorClassNames(error);
  const message = errorMessage(error);
  const code = readStringField(error, 'error') ?? readStringField(error, 'code');
  const status = readStatus(error);
  const shouldRetry = readShouldRetry(error);
  const hasName = (name: string) => names.includes(name);

  const abortFailure = classifyAbortFailure(error, error);
  if (abortFailure) return abortFailure;

  // OAuth session/token/auth-adapter errors.
  const sessionFailure = classifySessionFailure(error, error);
  if (sessionFailure) return sessionFailure;

  const callbackFailure = classifyOAuthCallbackFailure(error, error);
  if (callbackFailure) return callbackFailure;

  const oauthResponseFailure = classifyOAuthResponseFailure(error, error);
  if (oauthResponseFailure) return oauthResponseFailure;

  const fetchFailure = classifyFetchFailure(error, error);
  if (fetchFailure) return fetchFailure;

  // Local/space-policy SDK helpers.
  if (hasName('UnsupportedSpacePolicyError') || isUnsupportedSpacePolicyShape(error)) {
    return makeError('permanent', {
      code: 'UnsupportedPolicy',
      retryable: false,
      message,
      cause: error
    });
  }
  if (hasName('LexValidationError')) {
    return makeError('permanent', {
      code: 'LexValidationError',
      retryable: false,
      message,
      cause: error
    });
  }
  if (names.some((name) => VERIFICATION_ERROR_CLASS_NAMES.has(name))) {
    return makeError('permanent', {
      code: names[0] ?? 'VerificationError',
      retryable: false,
      message,
      cause: error
    });
  }

  // XRPC / Lex errors (including actual minified-shape fallbacks).
  if (isXrpcErrorShape(error, names)) {
    if (
      hasName('XrpcAuthenticationError') ||
      status === 401 ||
      (code !== undefined && AUTH_ERROR_CODES.has(code))
    ) {
      return makeError('auth', {
        code: code ?? 'AuthenticationRequired',
        status,
        retryable: false,
        message,
        cause: error
      });
    }
    if (code !== undefined && CONFIG_ERROR_CODES.has(code)) {
      return makeError('config', {
        code,
        status,
        retryable: false,
        message,
        cause: error
      });
    }
    if (code === 'RateLimitExceeded' || status === 429) {
      return makeError('rate-limit', {
        code: code ?? 'RateLimitExceeded',
        status,
        retryable: true,
        message,
        cause: error
      });
    }
    if (code !== undefined && AUTHORITY_ERROR_CODES.has(code)) {
      return makeError('authority', {
        code,
        status,
        retryable: false,
        message,
        cause: error
      });
    }
    if ((code !== undefined && CONFLICT_ERROR_CODES.has(code)) || status === 409) {
      return makeError('conflict', {
        code: code ?? 'Conflict',
        status,
        retryable: false,
        message,
        cause: error
      });
    }
    if (hasName('XrpcFetchError')) {
      const causeFailure = classifyCauseChain(error);
      if (causeFailure) return causeFailure;
      if (shouldRetry === false) {
        return makeError('permanent', {
          code: code ?? 'XrpcFetchError',
          status,
          retryable: false,
          message,
          cause: error
        });
      }
      return makeError('transient', {
        code: code ?? 'XrpcFetchError',
        status,
        retryable: true,
        message,
        cause: error
      });
    }
    if (hasName('XrpcInternalError')) {
      return makeError('permanent', {
        code: code ?? 'InternalServerError',
        status,
        retryable: false,
        message,
        cause: error
      });
    }
    if (hasName('XrpcInvalidResponseError') || hasName('XrpcResponseValidationError')) {
      const retryable = shouldRetry === true || (status !== undefined && RETRYABLE_STATUSES.has(status));
      return makeError(retryable ? 'transient' : 'permanent', {
        code: code ?? 'InvalidResponse',
        status,
        retryable,
        message,
        cause: error
      });
    }
    if (hasName('XrpcResponseError')) {
      const retryable = shouldRetry === true || (status !== undefined && RETRYABLE_STATUSES.has(status));
      if (retryable) {
        return makeError('transient', {
          code: code ?? (status !== undefined ? `http_${status}` : undefined),
          status,
          retryable: true,
          message,
          cause: error
        });
      }
      return makeError('permanent', {
        code,
        status,
        retryable: false,
        message,
        cause: error
      });
    }
    // Other XrpcError subclasses: trust shouldRetry/status, else permanent.
    if (shouldRetry === true || (status !== undefined && RETRYABLE_STATUSES.has(status))) {
      return makeError('transient', {
        code,
        status,
        retryable: true,
        message,
        cause: error
      });
    }
    return makeError('permanent', {
      code: code ?? names[0],
      status,
      retryable: false,
      message,
      cause: error
    });
  }

  // Programmer/data errors thrown by the SDK (wrong agent/space type, bad
  // schema) are not transient network failures.
  if (error instanceof TypeError || hasName('TypeError') || hasName('DOMException')) {
    return makeError('permanent', {
      code: 'InvalidRequest',
      retryable: false,
      message,
      cause: error
    });
  }

  return makeError('permanent', {
    code: code ?? names[0],
    retryable: false,
    message,
    cause: error
  });
}

/**
 * Build a Space lifecycle service backed by the official `@atproto/lex-space`
 * adapter. Construction is inert: the SDK loader runs on the first operation.
 */
export function createSpaceService(options: CreateSpaceServiceOptions = {}): SpaceService {
  const loadSdk = options.loadSdk ?? loadOfficialSpaceSdk;
  let sdkPromise: Promise<SpaceSdkBindings> | null = null;

  function ensureSdk(): Promise<SpaceSdkBindings> {
    if (!sdkPromise) {
      sdkPromise = loadSdk().catch((error) => {
        sdkPromise = null;
        throw error;
      });
    }
    return sdkPromise;
  }

  async function withSdk<T>(operation: (sdk: SpaceSdkBindings) => Promise<T>): Promise<T> {
    try {
      const sdk = await ensureSdk();
      return await operation(sdk);
    } catch (error) {
      throw normalizeSpaceError(error);
    }
  }

  return {
    async listSpaces(agentInput, listOptions = {}) {
      const agent = assertAgent(agentInput);
      if (listOptions.spaceDid !== undefined && !isValidDid(listOptions.spaceDid)) {
        throw invalidRequest('Space list spaceDid must be a valid DID');
      }
      if (
        listOptions.limit !== undefined &&
        (!Number.isInteger(listOptions.limit) || listOptions.limit < 1 || listOptions.limit > 100)
      ) {
        throw invalidRequest('Space list limit must be an integer between 1 and 100');
      }

      return withSdk(async (sdk) => {
        if (typeof sdk.listSpaces !== 'function') {
          throw new SpaceError({
            kind: 'permanent',
            code: 'UnsupportedSDK',
            retryable: false,
            message: 'This Space SDK does not support listing Spaces'
          });
        }
        const listed: ListedSpace[] = [];
        const seen = new Set<string>();
        let cursor = listOptions.cursor;
        for (let page = 0; page < 100; page += 1) {
          const params: {
            spaceDid?: string;
            spaceType?: string;
            limit?: number;
            cursor?: string;
          } = { spaceType: PANTRY_SPACE_NSID };
          if (listOptions.spaceDid !== undefined) params.spaceDid = listOptions.spaceDid;
          if (listOptions.limit !== undefined) params.limit = listOptions.limit;
          if (cursor !== undefined) params.cursor = cursor;
          const rawResult = await sdk.listSpaces(
            agent,
            params,
            listOptions.signal !== undefined ? { signal: listOptions.signal } : undefined
          );
          if (
            typeof rawResult !== 'object' ||
            rawResult === null ||
            !Array.isArray((rawResult as { spaces?: unknown }).spaces)
          ) {
            throw invalidResponse('Space list response is malformed');
          }
          for (const entry of (rawResult as { spaces: unknown[] }).spaces) {
            if (typeof entry !== 'object' || entry === null) {
              throw invalidResponse('Space list entry is malformed');
            }
            const raw = entry as Record<string, unknown>;
            if (typeof raw.space !== 'string') {
              throw invalidResponse('Space list entry is malformed');
            }
            let parsed: ParsedSpaceUri;
            try {
              parsed = parseSpaceUri(raw.space);
            } catch {
              throw invalidResponse('Space list included an invalid Pantry Space URI');
            }
            if (raw.repoRev !== undefined && typeof raw.repoRev !== 'string') {
              throw invalidResponse('Space list entry has an invalid repoRev');
            }
            if (raw.spaceRev !== undefined && typeof raw.spaceRev !== 'string') {
              throw invalidResponse('Space list entry has an invalid spaceRev');
            }
            if (seen.has(parsed.uri)) continue;
            seen.add(parsed.uri);
            listed.push({
              ...parsed,
              repoRev: typeof raw.repoRev === 'string' ? raw.repoRev : null,
              spaceRev: typeof raw.spaceRev === 'string' ? raw.spaceRev : null
            });
          }
          const nextCursor =
            typeof (rawResult as { cursor?: unknown }).cursor === 'string' &&
            (rawResult as { cursor: string }).cursor.length > 0
              ? (rawResult as { cursor: string }).cursor
              : undefined;
          if (!nextCursor || nextCursor === cursor) break;
          cursor = nextCursor;
        }
        return listed;
      });
    },

    async createSpace(agentInput, createOptions = {}) {
      const agent = assertAgent(agentInput);
      const skey = createOptions.skey;
      if (skey !== undefined && !isValidTid(skey)) {
        throw invalidRequest('Space skey must be a valid TID');
      }

      return withSdk(async (sdk) => {
        const policy = sdk.memberspace.policy.$build({
          publicRead: false,
          publicWrite: false
        });
        const space = await sdk.SpaceClient.createSpace(agent, sdk.pantrySpaceType, {
          policy,
          ...(skey !== undefined ? { skey } : {})
        });
        const parsed = parseSpaceUri(space.uri);
        if (parsed.authority !== agent.did) {
          throw invalidResponse(
            `Created Space authority ${parsed.authority} does not match the signed-in account`
          );
        }
        return {
          ...parsed,
          policy: PANTRY_SPACE_POLICY
        };
      });
    },

    async listWriters(agentInput, spaceUri, listOptions = {}) {
      const agent = assertAgent(agentInput);
      const spaceRef = parseSpaceUri(spaceUri);

      return withSdk(async (sdk) => {
        const space = sdk.SpaceClient.openSpace(sdk.pantrySpaceType, spaceRef.uri, { agent });
        const writers = new Map<string, SpaceWriter>();
        const writersOptions: {
          limit?: number;
          cursor?: string;
          signal?: AbortSignal;
        } = {};
        if (listOptions.limit !== undefined) writersOptions.limit = listOptions.limit;
        if (listOptions.cursor !== undefined) writersOptions.cursor = listOptions.cursor;
        if (listOptions.signal !== undefined) writersOptions.signal = listOptions.signal;

        for await (const entry of space.writers(writersOptions)) {
          const mapped = mapWriterEntry(entry);
          if (!mapped) continue;
          // A repo updated during iteration may appear again; the last entry
          // at the highest spaceRev is current.
          if (writers.has(mapped.did)) writers.delete(mapped.did);
          writers.set(mapped.did, mapped);
        }
        return [...writers.values()];
      });
    },

    async listMembers(agentInput, spaceUri, listOptions = {}) {
      const agent = assertAgent(agentInput);
      const spaceRef = parseSpaceUri(spaceUri);
      assertAuthority(agent, spaceRef);

      return withSdk(async (sdk) => {
        const manager = await openMemberspaceManager(
          sdk,
          agent,
          spaceRef.uri,
          'members',
          listOptions.signal
        );
        const members: SpaceMember[] = [];
        const membersOptions: { limit?: number; signal?: AbortSignal } = {};
        if (listOptions.limit !== undefined) membersOptions.limit = listOptions.limit;
        if (listOptions.signal !== undefined) membersOptions.signal = listOptions.signal;
        for await (const entry of manager.members!(membersOptions)) {
          members.push(mapMember(entry));
        }
        return members;
      });
    },

    async putMembers(agentInput, spaceUri, membersInput) {
      const agent = assertAgent(agentInput);
      const spaceRef = parseSpaceUri(spaceUri);
      assertAuthority(agent, spaceRef);
      const members = normalizeMembers(membersInput);

      return withSdk(async (sdk) => {
        const manager = await openMemberspaceManager(sdk, agent, spaceRef.uri, 'putMembers');
        await manager.putMembers!(members);
      });
    },

    async removeMembers(agentInput, spaceUri, didsInput) {
      const agent = assertAgent(agentInput);
      const spaceRef = parseSpaceUri(spaceUri);
      assertAuthority(agent, spaceRef);
      const dids = normalizeDids(didsInput);

      return withSdk(async (sdk) => {
        const manager = await openMemberspaceManager(sdk, agent, spaceRef.uri, 'removeMembers');
        await manager.removeMembers!(dids);
      });
    }
  };
}

async function openMemberspaceManager(
  sdk: SpaceSdkBindings,
  agent: SpaceAgentLike,
  spaceUri: string,
  method: 'members' | 'putMembers' | 'removeMembers',
  signal?: AbortSignal
): Promise<MemberspaceManagerLike> {
  const options: { policies: readonly unknown[]; signal?: AbortSignal } = {
    policies: [sdk.MemberspacePolicyManager]
  };
  if (signal !== undefined) options.signal = signal;
  const manager = await sdk.SpaceManager.open(agent, spaceUri, options);
  return requireMemberspaceManager(manager, method);
}
