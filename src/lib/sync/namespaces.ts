import type { DataProfile } from '../profile.ts';

/**
 * Scope for shared sync data. Every key is bound to the data profile, the
 * signed-in account DID, and the household Space URI so reads and clears can
 * never cross accounts, Spaces, or local dev/prod namespaces.
 */
export interface SyncScope {
  profile: DataProfile;
  accountDid: string;
  spaceUri: string;
}

const SYNC_KEY_VERSION = 'v1';
const DID_PATTERN = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/;
const UNPRINTABLE_PATTERN = /[\s?#\u0000-\u001f\u007f]/;

function assertProfile(profile: unknown): asserts profile is DataProfile {
  if (profile !== 'dev' && profile !== 'prod') {
    throw new Error(`Invalid data profile: ${String(profile)}`);
  }
}

function assertAccountDid(accountDid: unknown): asserts accountDid is string {
  if (typeof accountDid !== 'string' || !DID_PATTERN.test(accountDid)) {
    throw new Error(`Invalid account DID: ${String(accountDid)}`);
  }
}

function assertSpaceUri(spaceUri: unknown): asserts spaceUri is string {
  if (typeof spaceUri !== 'string' || UNPRINTABLE_PATTERN.test(spaceUri)) {
    throw new Error(`Invalid Space URI: ${String(spaceUri)}`);
  }
  const parts = spaceUri.split('/');
  if (parts.length !== 4 || parts[0] !== 'at:space' || parts.some((part) => !part)) {
    throw new Error(`Invalid Space URI: ${spaceUri}`);
  }
}

function encodeSegment(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty string`);
  }
  try {
    return encodeURIComponent(value);
  } catch {
    throw new Error(`Invalid ${label}: not a well-formed Unicode string`);
  }
}

/** Validate a sync scope before deriving keys from it. */
export function assertSyncScope(scope: SyncScope): void {
  assertProfile(scope.profile);
  assertAccountDid(scope.accountDid);
  assertSpaceUri(scope.spaceUri);
}

/** Prefix owning every cache and outbox key for one profile/account/Space scope. */
export function scopePrefix(scope: SyncScope): string {
  assertSyncScope(scope);
  const did = encodeSegment(scope.accountDid, 'account DID');
  const space = encodeSegment(scope.spaceUri, 'Space URI');
  return `pantry-${scope.profile}-sync-${SYNC_KEY_VERSION}/did/${did}/space/${space}/`;
}

/** Prefix owning only the cached records for a scope. */
export function cachePrefix(scope: SyncScope): string {
  return `${scopePrefix(scope)}cache/`;
}

/** Prefix owning only the durable outbox entries for a scope. */
export function outboxPrefix(scope: SyncScope): string {
  return `${scopePrefix(scope)}outbox/`;
}

/** Key owning the per-scope monotonic TID generator state. */
export function tidStateKey(scope: SyncScope): string {
  return `${scopePrefix(scope)}tid`;
}

/** Prefix owning durable Put away batch commit plans for a scope. */
export function batchPlanPrefix(scope: SyncScope): string {
  return `${scopePrefix(scope)}batch/`;
}

/** Key owning the durable commit plan for one Put away batch id. */
export function batchPlanKey(scope: SyncScope, batchId: string): string {
  return `${batchPlanPrefix(scope)}${encodeSegment(batchId, 'batch id')}`;
}

/** Prefix owning durable local-to-shared seed/merge operation records for a scope. */
export function seedOperationPrefix(scope: SyncScope): string {
  return `${scopePrefix(scope)}seed/`;
}

/** Key owning the durable plan/marker for one seed/merge operation id. */
export function seedOperationKey(scope: SyncScope, operationId: string): string {
  return `${seedOperationPrefix(scope)}${encodeSegment(operationId, 'seed operation id')}`;
}

/** Key for one cached Space record. */
export function cacheKey(scope: SyncScope, recordKey: string): string {
  return `${cachePrefix(scope)}${encodeSegment(recordKey, 'record key')}`;
}

/** Key for one outbox entry. */
export function outboxKey(scope: SyncScope, entryId: string): string {
  return `${outboxPrefix(scope)}${encodeSegment(entryId, 'outbox entry id')}`;
}
