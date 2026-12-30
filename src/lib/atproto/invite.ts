import { PANTRY_APP_URL } from './config.ts';
import { PANTRY_SPACE_NSID } from '../shared/records.ts';
import { isSpaceError, parseSpaceUri, type SpaceMember } from './space.ts';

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
