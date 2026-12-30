import { PANTRY_APP_URL } from './config.ts';
import { PANTRY_SPACE_NSID } from '../shared/records.ts';
import {
  isSpaceError,
  parseSpaceUri,
  type SpaceAgentLike,
  type SpaceMember,
  type SpaceService
} from './space.ts';
import { normalizeAuthError, type AuthSessionService } from './oauth.ts';

/**
 * Pure household invite-link and authority-flow helpers. No browser globals,
 * network calls, or secrets: an invite link carries only the household Space
 * URI (and its authority/type/key, which are validated against the URI). The
 * second member still signs in and shares their DID; the authority approves
 * membership separately.
 */
export const INVITE_VERSION = 1;
export const INVITE_KIND = 'pantry-household-invite';
export const INVITE_QUERY_PARAM = 'pantry-invite';

const MAX_INVITE_TOKEN_LENGTH = 2048;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;

export interface PantryInvite {
  readonly version: 1;
  readonly kind: typeof INVITE_KIND;
  readonly spaceUri: string;
  readonly authority: string;
  readonly spaceType: typeof PANTRY_SPACE_NSID;
  readonly skey: string;
}

export type AuthorityFlowErrorKind =
  | 'offline'
  | 'auth'
  | 'authority'
  | 'config'
  | 'conflict'
  | 'rate-limit'
  | 'transient'
  | 'permanent'
  | 'unknown';

export interface AuthorityFlowErrorView {
  readonly kind: AuthorityFlowErrorKind;
  readonly message: string;
  readonly retryable: boolean;
}

/**
 * Build validated invite payload from a Pantry Space URI. Returns `null` for a
 * malformed URI or a non-Pantry Space type.
 */
export function createPantryInvite(spaceUri: string): PantryInvite | null {
  try {
    const parsed = parseSpaceUri(spaceUri);
    return {
      version: INVITE_VERSION,
      kind: INVITE_KIND,
      spaceUri: parsed.uri,
      authority: parsed.authority,
      spaceType: parsed.spaceType,
      skey: parsed.skey
    };
  } catch {
    return null;
  }
}

function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(token: string): string | null {
  if (token.length === 0 || token.length > MAX_INVITE_TOKEN_LENGTH) return null;
  if (!BASE64URL_PATTERN.test(token)) return null;
  if (token.length % 4 === 1) return null;
  const padded = token.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (token.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Encode a Pantry Space URI into a URL-safe invite token. Returns `null` when
 * the Space URI is invalid. The token contains no account tokens or secrets.
 */
export function encodeInviteToken(spaceUri: string): string | null {
  const invite = createPantryInvite(spaceUri);
  if (!invite) return null;
  const payload = {
    v: invite.version,
    kind: invite.kind,
    spaceUri: invite.spaceUri,
    authority: invite.authority
  };
  return encodeBase64Url(JSON.stringify(payload));
}

/**
 * Decode and validate an invite token. Rejects malformed base64url, JSON,
 * version/kind mismatches, invalid Space URIs, and authority mismatches.
 */
export function decodeInviteToken(token: string): PantryInvite | null {
  if (typeof token !== 'string') return null;
  const decoded = decodeBase64Url(token);
  if (decoded === null) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(decoded);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const raw = payload as Record<string, unknown>;
  if (raw.v !== INVITE_VERSION || raw.kind !== INVITE_KIND) return null;
  if (typeof raw.spaceUri !== 'string' || typeof raw.authority !== 'string') return null;
  const invite = createPantryInvite(raw.spaceUri);
  if (!invite) return null;
  if (invite.authority !== raw.authority) return null;
  return invite;
}

function resolveBaseUrl(baseUrl: string | undefined): URL | null {
  try {
    const url = new URL(baseUrl ?? PANTRY_APP_URL);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.search = '';
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

/**
 * Build the shareable invite link for a Pantry Space URI:
 * `<app origin/path>?pantry-invite=<token>`. Uses a query parameter (not the
 * URL fragment, which the OAuth callback owns). Returns `null` when invalid.
 */
export function createInviteLink(
  spaceUri: string,
  options: { baseUrl?: string } = {}
): string | null {
  const token = encodeInviteToken(spaceUri);
  if (!token) return null;
  const base = resolveBaseUrl(options.baseUrl);
  if (!base) return null;
  base.searchParams.set(INVITE_QUERY_PARAM, token);
  return base.toString();
}

/** Alias kept explicit for callers formatting a link for display/sharing. */
export function formatInviteLink(
  spaceUri: string,
  options: { baseUrl?: string } = {}
): string | null {
  return createInviteLink(spaceUri, options);
}

/**
 * Parse and validate a Pantry invite link. Unless a custom `baseUrl` is given,
 * the link must target the Pantry app origin (`PANTRY_APP_URL`). Returns the
 * validated invite payload or `null`.
 */
export function parseInviteLink(
  input: string,
  options: { baseUrl?: string } = {}
): PantryInvite | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const expected = resolveBaseUrl(options.baseUrl);
  if (!expected) return null;
  if (url.origin !== expected.origin) return null;
  if (url.pathname !== expected.pathname) return null;
  if (url.hash !== '') return null;
  const token = url.searchParams.get(INVITE_QUERY_PARAM);
  if (!token) return null;
  const invite = decodeInviteToken(token);
  if (!invite) return null;
  const authority = url.searchParams.get('authority');
  if (authority !== null && authority !== invite.authority) return null;
  return invite;
}

/** Short message paired with the link for clipboard/share fallbacks. */
export function formatInviteShareText(invite: PantryInvite, link?: string): string {
  const target = link ?? createInviteLink(invite.spaceUri);
  const base = 'Join my Pantry household Space on AT Protocol.';
  return target ? `${base} ${target}` : base;
}

/**
 * Normalize a user-typed member DID: trim surrounding whitespace, reject empty
 * input, malformed DIDs, and DIDs ending in `:` or `%`. Returns `null` when
 * invalid.
 */
export function normalizeMemberDid(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  if (trimmed.endsWith(':') || trimmed.endsWith('%')) return null;
  if (!DID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/** True when the DID already appears in the member list. */
export function isExistingMember(members: readonly SpaceMember[], did: string): boolean {
  return members.some((member) => member.did === did);
}

/** Find a member entry by DID. */
export function findSpaceMember(
  members: readonly SpaceMember[],
  did: string
): SpaceMember | undefined {
  return members.find((member) => member.did === did);
}

/**
 * Copy/error state for the authority Space flow. Maps normalized Space errors
 * (and the offline state) to plain user-facing copy that keeps local data safe.
 */
export function describeAuthorityError(
  error: unknown,
  options: { online?: boolean | null } = {}
): AuthorityFlowErrorView {
  if (options.online === false) {
    return {
      kind: 'offline',
      message: 'You’re offline. Reconnect to change your household Space; local pantry data is unchanged.',
      retryable: true
    };
  }
  if (isSpaceError(error)) {
    switch (error.kind) {
      case 'auth':
      case 'session':
        return {
          kind: 'auth',
          message: 'Sign in again to manage this household Space. Your local pantry is unchanged.',
          retryable: false
        };
      case 'authority':
        return {
          kind: 'authority',
          message: 'Only the Space authority can change household membership.',
          retryable: false
        };
      case 'config':
        return {
          kind: 'config',
          message: 'Household sync setup isn’t ready on this device yet. Local-only use is unaffected.',
          retryable: false
        };
      case 'conflict':
        return {
          kind: 'conflict',
          message: 'That Space or membership change already exists. Refresh and try again.',
          retryable: false
        };
      case 'rate-limit':
        return {
          kind: 'rate-limit',
          message: 'Your PDS is busy right now. Wait a moment and try again.',
          retryable: true
        };
      case 'transient':
        return {
          kind: 'transient',
          message: 'Couldn’t reach your PDS. Check your connection and try again.',
          retryable: true
        };
      case 'permanent':
        return {
          kind: 'permanent',
          message: error.message || 'That change couldn’t be completed.',
          retryable: false
        };
    }
  }
  const message =
    error instanceof Error && error.message
      ? error.message
      : 'Something went wrong. Your local pantry is unchanged.';
  return { kind: 'unknown', message, retryable: true };
}


// ---------------------------------------------------------------------------
// Member join flow helpers (pure; no browser globals, network, or secrets)
// ---------------------------------------------------------------------------

export type JoinApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked';

export interface JoinApprovalResult {
  readonly status: JoinApprovalStatus;
  readonly message?: string;
}

export interface JoinApprovalContext {
  readonly invite: PantryInvite;
  readonly did: string;
  readonly agent: SpaceAgentLike;
}

/** Injectable approval-status boundary for the member join flow. */
export type JoinApprovalCheck = (
  context: JoinApprovalContext
) => JoinApprovalResult | Promise<JoinApprovalResult>;

const JOIN_APPROVAL_STATUSES = new Set<JoinApprovalStatus>([
  'pending',
  'approved',
  'rejected',
  'expired',
  'revoked'
]);

export function isJoinApprovalResult(value: unknown): value is JoinApprovalResult {
  if (!value || typeof value !== 'object') return false;
  const status = (value as { status?: unknown }).status;
  if (typeof status !== 'string' || !JOIN_APPROVAL_STATUSES.has(status as JoinApprovalStatus)) {
    return false;
  }
  const message = (value as { message?: unknown }).message;
  return message === undefined || typeof message === 'string';
}

export interface JoinApprovalStatusView {
  readonly status: JoinApprovalStatus;
  readonly badge: string;
  readonly tone: 'ok' | 'warn' | 'error';
  readonly headline: string;
  readonly detail: string;
  readonly canRefresh: boolean;
}

/**
 * User-facing copy for the approval-wait and terminal states. Keeps local-only
 * data intact in every state; approval itself happens on the authority device.
 */
export function describeJoinApprovalStatus(
  status: JoinApprovalStatus,
  options: { did?: string | null; authority?: string | null } = {}
): JoinApprovalStatusView {
  const did = typeof options.did === 'string' && options.did.trim() ? options.did.trim() : null;
  const authority =
    typeof options.authority === 'string' && options.authority.trim()
      ? options.authority.trim()
      : null;
  switch (status) {
    case 'pending':
      return {
        status,
        badge: 'Waiting for approval',
        tone: 'warn',
        headline: 'Waiting for the household authority to approve you',
        detail: `The household authority approves member DIDs while signed in. Ask them to approve your DID${
          did ? ` ${did}` : ''
        }, then refresh. Your local pantry stays on this device until you choose to merge.`,
        canRefresh: true
      };
    case 'approved':
      return {
        status,
        badge: 'Approved',
        tone: 'ok',
        headline: 'You’re approved for this household Space',
        detail:
          'Next, choose whether to merge your local items into the shared pantry or start from the shared pantry. Your local-only data stays on this device until you choose.',
        canRefresh: false
      };
    case 'rejected':
      return {
        status,
        badge: 'Not approved',
        tone: 'error',
        headline: 'The household authority didn’t approve this request',
        detail: `Ask${authority ? ` ${authority}` : ' the authority'} to approve your DID again, or use a different invite link. Your local pantry is unchanged.`,
        canRefresh: true
      };
    case 'expired':
      return {
        status,
        badge: 'Invite expired',
        tone: 'error',
        headline: 'This household invite has expired',
        detail:
          'Ask the household authority for a fresh invite link. Local-only mode keeps working with no account and your local pantry is unchanged.',
        canRefresh: false
      };
    case 'revoked':
      return {
        status,
        badge: 'Access removed',
        tone: 'error',
        headline: 'Household access was removed',
        detail:
          'The authority removed this member DID from the household Space. Ask them to approve it again, or keep using your local pantry.',
        canRefresh: true
      };
  }
}

const JOIN_PENDING_ACCESS_CODES = new Set([
  'SpaceNotFound',
  'NotAuthorized',
  'AccountNotAuthorized',
  'MemberNotFound',
  'NotAMember'
]);

/**
 * A refused Space read from a member who is not on the private member list is
 * reported as pending approval, not revoked/expired: the Space host refuses
 * credential minting before the authority approves the DID. `atproto-pds`
 * answers with `SpaceNotFound` (or `NotAuthorized`) to avoid revealing the
 * Space, so both codes are treated as "still waiting for approval".
 */
export function isPendingJoinAccessError(error: unknown): boolean {
  if (!isSpaceError(error)) return false;
  if (error.kind === 'authority') return true;
  return (
    error.kind === 'permanent' &&
    error.code !== undefined &&
    JOIN_PENDING_ACCESS_CODES.has(error.code)
  );
}

/**
 * Resolve a joining member's approval from their own access to the Space.
 *
 * Reading the writer set requires a Space credential, which the host only
 * mints for readers (the authority, approved members with read access, or a
 * public Space). A successful read therefore means the member is approved even
 * when their own DID is absent from the writer set: the writer set lists repos
 * that have written, not the member list, so a newly approved member who has
 * not written anything yet is still approved. An explicit `removed` entry for
 * the member stays revoked; a refused read means pending approval.
 */
export async function checkJoinApprovalMembership(
  service: Pick<SpaceService, 'listWriters'>,
  agent: SpaceAgentLike,
  invite: PantryInvite,
  did: string
): Promise<JoinApprovalResult> {
  try {
    const writers = await service.listWriters(agent, invite.spaceUri);
    const own = Array.isArray(writers)
      ? writers.find((writer) => writer && writer.did === did)
      : undefined;
    if (own && own.status === 'removed') return { status: 'revoked' };
    return { status: 'approved' };
  } catch (error) {
    if (isPendingJoinAccessError(error)) return { status: 'pending' };
    throw error;
  }
}

export type JoinFlowErrorKind =
  | 'offline'
  | 'auth'
  | 'callback'
  | 'config'
  | 'transient'
  | 'expired'
  | 'revoked'
  | 'rejected'
  | 'unknown';

export interface JoinFlowErrorView {
  readonly kind: JoinFlowErrorKind;
  readonly message: string;
  readonly retryable: boolean;
  readonly fallbackLocal: boolean;
}

const JOIN_EXPIRED_CODES = new Set(['SpaceDeleted', 'SpaceNotFound', 'SpaceExpired', 'Expired']);
const JOIN_REVOKED_CODES = new Set([
  'NotAuthorized',
  'AccountNotAuthorized',
  'MemberRemoved',
  'AccessRevoked',
  'Revoked'
]);
const JOIN_REJECTED_CODES = new Set(['MemberRejected', 'Rejected', 'NotApproved']);

/**
 * Map sign-in / OAuth-return failures to safe join-flow copy. Every failure
 * offers the local-only fallback and keeps local pantry data intact.
 */
export function describeJoinSignInError(
  error: unknown,
  options: { online?: boolean | null } = {}
): JoinFlowErrorView {
  if (options.online === false) {
    return {
      kind: 'offline',
      message:
        'You’re offline. Reconnect and try signing in again; local-only mode and your local pantry stay on this device.',
      retryable: true,
      fallbackLocal: true
    };
  }
  const auth = normalizeAuthError(error);
  switch (auth.kind) {
    case 'session':
      return {
        kind: 'auth',
        message:
          'Your account session ended. Sign in again to finish joining the household. Local-only mode still works with no account and your local pantry is unchanged.',
        retryable: true,
        fallbackLocal: true
      };
    case 'callback':
      return {
        kind: 'callback',
        message:
          'Sign-in didn’t complete. Try signing in again; your local pantry is unchanged and local-only mode still works with no account.',
        retryable: true,
        fallbackLocal: true
      };
    case 'config':
      return {
        kind: 'config',
        message:
          'Household account sign-in isn’t ready on this public origin yet. Local-only mode is unchanged and needs no account.',
        retryable: false,
        fallbackLocal: true
      };
    case 'transient':
      return {
        kind: 'transient',
        message:
          'Couldn’t reach your account provider. Check your connection and try again; local-only mode still works with no account.',
        retryable: true,
        fallbackLocal: true
      };
    default:
      return {
        kind: 'unknown',
        message:
          'Sign-in failed. Try again; your local pantry is unchanged and local-only mode still works with no account.',
        retryable: true,
        fallbackLocal: true
      };
  }
}

export interface JoinAuthInitInput {
  authService: AuthSessionService;
  /**
   * Resolves when launch auth handling settles. Waiting avoids racing the
   * launch OAuth callback with `initialize()` and ensures the re-check sees
   * the callback-established session.
   */
  authReady?: Promise<unknown> | null;
  online?: boolean | null;
}

export type JoinAuthInitOutcome =
  | { status: 'signed-in'; did: string }
  | { status: 'signed-out' }
  | { status: 'missing-scope' }
  | { status: 'error'; error: JoinFlowErrorView };

/**
 * Re-check the join flow's auth session after launch auth settles. Awaits the
 * launch readiness promise (if any) before calling `initialize()` so an OAuth
 * callback cannot race an early signed-out initialize result.
 */
export async function resolveJoinAuth(input: JoinAuthInitInput): Promise<JoinAuthInitOutcome> {
  if (input.authReady) {
    try {
      await input.authReady;
    } catch {
      // Launch auth errors are normalized into launch state; initialize still re-checks.
    }
  }
  try {
    const result = await input.authService.initialize();
    if (result.status !== 'signed-in') return { status: 'signed-out' };
    if (!result.session.hasPantryScope) return { status: 'missing-scope' };
    return { status: 'signed-in', did: result.session.did };
  } catch (error) {
    return {
      status: 'error',
      error: describeJoinSignInError(error, { online: input.online })
    };
  }
}

/**
 * Map approval-check failures (Space/offline) to safe join-flow copy.
 * Expired, revoked, and rejected Space error codes become terminal states.
 */
export function describeJoinCheckError(
  error: unknown,
  options: { online?: boolean | null } = {}
): JoinFlowErrorView {
  if (options.online === false) {
    return {
      kind: 'offline',
      message:
        'You’re offline. Reconnect to check your household approval; your local pantry and local-only mode keep working.',
      retryable: true,
      fallbackLocal: true
    };
  }
  if (isSpaceError(error)) {
    const code = error.code;
    switch (error.kind) {
      case 'auth':
      case 'session':
        return {
          kind: 'auth',
          message:
            'Sign in again to check your household approval. Local-only mode still works with no account and your local pantry is unchanged.',
          retryable: false,
          fallbackLocal: true
        };
      case 'authority':
        return {
          kind: 'rejected',
          message:
            'Only the Space authority can approve members. Ask the authority to approve your DID, then refresh.',
          retryable: true,
          fallbackLocal: true
        };
      case 'config':
        return {
          kind: 'config',
          message:
            'Household approval checking isn’t ready on this device yet. Local-only mode is unchanged and needs no account.',
          retryable: false,
          fallbackLocal: true
        };
      case 'conflict':
        return {
          kind: 'unknown',
          message:
            'That approval state already changed. Refresh to check your household approval again; your local pantry is unchanged.',
          retryable: true,
          fallbackLocal: true
        };
      case 'rate-limit':
        return {
          kind: 'transient',
          message:
            'Your PDS is busy right now. Wait a moment and refresh to check your household approval.',
          retryable: true,
          fallbackLocal: true
        };
      case 'transient':
        return {
          kind: 'transient',
          message:
            'Couldn’t reach your household Space to check approval. Try refreshing; your local pantry is unchanged and local-only mode still works.',
          retryable: true,
          fallbackLocal: true
        };
      case 'permanent':
        if (code !== undefined && JOIN_EXPIRED_CODES.has(code)) {
          return {
            kind: 'expired',
            message:
              'This household invite has expired or the Space is no longer available. Ask the authority for a fresh invite. Local-only mode still works with no account.',
            retryable: false,
            fallbackLocal: true
          };
        }
        if (code !== undefined && JOIN_REVOKED_CODES.has(code)) {
          return {
            kind: 'revoked',
            message:
              'Household access was removed or revoked. Ask the authority to approve your DID again; your local pantry is unchanged.',
            retryable: true,
            fallbackLocal: true
          };
        }
        if (code !== undefined && JOIN_REJECTED_CODES.has(code)) {
          return {
            kind: 'rejected',
            message:
              'The household authority didn’t approve this member request. Ask them to approve your DID again or use a different invite link.',
            retryable: true,
            fallbackLocal: true
          };
        }
        return {
          kind: 'unknown',
          message:
            'That household invite couldn’t be checked. Ask the authority for a fresh link, or keep using your local pantry. Local-only mode still works.',
          retryable: false,
          fallbackLocal: true
        };
    }
  }
  return {
    kind: 'unknown',
    message:
      'Couldn’t check household approval. Try refreshing; your local pantry is unchanged and local-only mode still works.',
    retryable: true,
    fallbackLocal: true
  };
}

function hashParamsFor(url: URL): URLSearchParams | null {
  if (url.hash.length <= 1) return null;
  const raw = url.hash.slice(1);
  if (!raw.includes('=')) return null;
  return new URLSearchParams(raw);
}

function parseUrlAgainstExpected(input: string, expected: URL): URL | null {
  try {
    const url = new URL(input, expected);
    if (url.origin !== expected.origin) return null;
    if (url.pathname !== expected.pathname) return null;
    return url;
  } catch {
    return null;
  }
}

function locateInviteUrl(input: string, expected: URL): URL | null {
  const direct = parseUrlAgainstExpected(input, expected);
  if (direct) return direct;
  const match = input.match(/https?:\/\/[^\s<>"']+/i);
  if (!match) return null;
  const candidate = match[0].replace(/[.,;:!?)\]}]+$/, '');
  return parseUrlAgainstExpected(candidate, expected);
}

/**
 * Tolerant invite parser for deep links, manual paste, and share messages.
 * Accepts the Pantry invite link (or its relative `?pantry-invite=` query or
 * `#pantry-invite=` hash form), the app-origin path with extra query params or
 * hash fragments, and pasted share text containing the link. Unrelated query
 * params and hash fragments are parsed around without being discarded or
 * rewritten, and the token still has to decode to a valid Pantry Space invite.
 */
export function parseInviteLocation(
  input: string,
  options: { baseUrl?: string } = {}
): PantryInvite | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return null;
  const expected = resolveBaseUrl(options.baseUrl);
  if (!expected) return null;
  const url = locateInviteUrl(trimmed, expected);
  if (!url) return null;

  const queryToken = url.searchParams.get(INVITE_QUERY_PARAM);
  const queryAuthority = url.searchParams.get('authority');
  const hashParams = hashParamsFor(url);
  const hashToken = hashParams?.get(INVITE_QUERY_PARAM) ?? null;
  const hashAuthority = hashParams?.get('authority') ?? null;
  if (queryToken && hashToken && queryToken !== hashToken) return null;
  const token = queryToken ?? hashToken;
  if (!token) return null;
  const invite = decodeInviteToken(token);
  if (!invite) return null;
  if (queryAuthority !== null && queryAuthority !== invite.authority) return null;
  if (hashAuthority !== null && hashAuthority !== invite.authority) return null;
  return invite;
}

/**
 * Remove only the invite parameter from a Pantry-origin URL (query or hash),
 * preserving every unrelated query parameter, hash fragment, path, and origin.
 * Returns `null` for a non-Pantry-origin/path input.
 */
export function stripInviteParamFromUrl(
  input: string,
  options: { baseUrl?: string } = {}
): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return null;
  const expected = resolveBaseUrl(options.baseUrl);
  if (!expected) return null;
  const url = parseUrlAgainstExpected(trimmed, expected);
  if (!url) return null;
  if (url.searchParams.has(INVITE_QUERY_PARAM)) {
    url.searchParams.delete(INVITE_QUERY_PARAM);
  }
  const hashParams = hashParamsFor(url);
  if (hashParams?.has(INVITE_QUERY_PARAM)) {
    hashParams.delete(INVITE_QUERY_PARAM);
    const remaining = hashParams.toString();
    url.hash = remaining ? `#${remaining}` : '';
  }
  return url.toString();
}

const INVITE_ATTEMPT_PATTERN = /[?&#](?:pantry-invite|invite)(?:=|&|$)/i;

/** Whether a URL carries any invite parameter attempt (valid or invalid). */
export function hasInviteAttemptInUrl(input: unknown): boolean {
  return typeof input === 'string' && INVITE_ATTEMPT_PATTERN.test(input);
}

/**
 * Whether the join flow may restore a pending invite token from session
 * storage. An explicit invite href (valid or invalid) or any invite attempt in
 * the page URL always wins over a stale pending token so an invalid link never
 * silently opens an earlier household; OAuth-return/app URLs with no invite
 * parameter still recall the pending invite.
 */
export function shouldRecallPendingInvite(
  input: {
    inviteHref?: string | null;
    locationHref?: string | null;
    baseUrl?: string;
  } = {}
): boolean {
  if (typeof input.inviteHref === 'string') return false;
  const href = typeof input.locationHref === 'string' ? input.locationHref.trim() : '';
  if (!href) return true;
  if (parseInviteLocation(href, input.baseUrl ? { baseUrl: input.baseUrl } : {})) return false;
  return !hasInviteAttemptInUrl(href);
}

export const PENDING_INVITE_SESSION_KEY = 'pantry-pending-invite';

/** Shareable DID message the joining member copies or sends to the authority. */
export function formatJoinShareBackText(invite: PantryInvite, did: string): string {
  const memberDid = typeof did === 'string' ? did.trim() : '';
  const lines = [
    'Pantry household join request',
    `Space: ${invite.spaceUri}`,
    `Authority: ${invite.authority}`,
    `Member DID: ${memberDid}`,
    'Ask the household authority to approve this member DID in Pantry.'
  ];
  return lines.join('\n');
}

export const ISOLATED_CONTAINER_WARNING =
  'Installed Home Screen apps and Safari tabs have separate storage and sign-in sessions, so sign in in the container where you opened this invite.';

export interface AppContainerView {
  readonly kind: 'standalone' | 'browser';
  readonly label: string;
  readonly origin: string | null;
  readonly sessionNote: string;
}

/**
 * Name which browser container currently holds the session (installed PWA vs
 * browser tab). Storage and OAuth sessions are isolated per container.
 */
export function describeAppContainer(
  input: { standalone?: boolean | null; origin?: string | null } = {}
): AppContainerView {
  const standalone = input.standalone === true;
  const origin =
    typeof input.origin === 'string' && input.origin.trim() ? input.origin.trim() : null;
  if (standalone) {
    return {
      kind: 'standalone',
      label: 'Installed Home Screen app',
      origin,
      sessionNote: `This invite is open in the installed app container${
        origin ? ` (${origin})` : ''
      }. ${ISOLATED_CONTAINER_WARNING}`
    };
  }
  return {
    kind: 'browser',
    label: 'Browser tab',
    origin,
    sessionNote: `This invite is open in a browser tab container${
      origin ? ` (${origin})` : ''
    }. ${ISOLATED_CONTAINER_WARNING}`
  };
}
