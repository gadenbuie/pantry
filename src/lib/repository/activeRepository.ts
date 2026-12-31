import { get, writable, type Readable } from 'svelte/store';
import { normalizeBarcode } from '../pantry.ts';
import { DATA_PROFILE, storageKeysForProfile, type DataProfile } from '../profile.ts';
import { PANTRY_PUBLIC_ORIGIN } from '../atproto/config.ts';
import { parseSpaceUri } from '../atproto/space.ts';
import type { SpaceAgentLike, SpaceTransport } from '../atproto/transport.ts';
import { scanQueue } from '../scanQueue.ts';
import type { SharedPantryView } from '../shared/view.ts';
import {
  countFailedOutboxEntries,
  countPendingOutboxEntries,
  type HouseholdSyncErrorKind,
  type HouseholdSyncMode,
  type HouseholdSyncService,
  type HouseholdSyncSnapshot
} from '../sync/status.ts';
import { fail, ok, type RepositoryErrorCode, type RepositoryResult } from './pantryRepository.ts';
import {
  assertSyncScope,
  type SyncScope
} from '../sync/namespaces.ts';
import { IndexedDbKeyValueStore, type KeyValueStore } from '../sync/keyValueStore.ts';
import { Outbox } from '../sync/outbox.ts';
import {
  localPantryRepository,
  sanitizeData
} from './localPantryRepository.ts';
import { localShoppingRepository } from './localShoppingRepository.ts';
import type {
  ApplyScanQueueResult,
  PantryCreateInput,
  PantryCreateResult,
  PantryItemPatch,
  PantryListener,
  PantryUnsubscribe,
  SyncPantryRepository
} from './pantryRepository.ts';
import {
  createSharedPantryRepository,
  type SharedPantryRepository
} from './sharedPantryRepository.ts';
import {
  createSharedShoppingRepository,
  type SharedShoppingRepository
} from './sharedShoppingRepository.ts';
import type { SyncShoppingRepository } from './shoppingRepository.ts';
import { exportSharedPantryBackup, restoreSharedBackup } from '../sync/backup.ts';
import { exportOwnRecords, reSeedNewSpace } from '../sync/exit.ts';
import type { LeaveSyncService } from '../sync/exitUi.ts';
import { seedSharedPantry, type SeedApplyResult, type SeedSource } from '../sync/seed.ts';
import { createSeedOperationId, type SeedChoiceService } from '../sync/seedChoice.ts';
import type { Movement, MovementSource, PantryData, PantryItem, QueuedScan } from '../types.ts';

export type ActiveRepositoryStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface ActiveSession {
  did: string;
  hasPantryScope?: boolean;
}

export interface ActiveLaunchAuthStateLike {
  phase?: string;
  status?: string;
  source?: string | null;
  session?: ActiveSession | null;
  error?: { kind?: string; code?: string; message?: string } | null;
  did?: string | null;
}

/**
 * Status snapshot consumed by App/Settings. It is structurally compatible with
 * `HouseholdSyncSnapshot`; `mode` is `'shared'` only while a scoped shared
 * repository is active. `signed-out` means an auth failure fell back to the
 * local-only repository and the user can sign in again.
 */
export interface ActiveRepositoryStatus extends HouseholdSyncSnapshot {
  profile: DataProfile;
  mode: HouseholdSyncMode;
  accountDid: string | null;
  spaceUri: string | null;
  /**
   * True while shared household data is restoring on cold start or hydrating
   * from the scoped IndexedDB cache. The UI shows a loading skeleton instead
   * of an empty pantry while this is set; local-only is always false.
   */
  hydrating: boolean;
  busy: boolean;
  errorKind: HouseholdSyncErrorKind | null;
  error: string | null;
  /** Launch-auth phase source behind the current error (`callback` or `restore`), if any. */
  errorSource: string | null;
  lastSyncAt: number | null;
  pendingOutboxCount: number;
  failedOutboxCount: number;
}

export interface ActivePantryRepository {
  readonly status: Readable<ActiveRepositoryStatus>;
  readonly data: Readable<PantryData>;
  readonly shopping: Readable<string[]>;
  subscribe(listener: PantryListener): PantryUnsubscribe;
  subscribeStatus(listener: (status: ActiveRepositoryStatus) => void): () => void;
  subscribeShopping(listener: (ids: string[]) => void): () => void;
  /**
   * Subscribe to successful local shared-repository writes that enqueued
   * outbox work while this repository is active; inert in local-only mode.
   */
  subscribeLocalWrites(listener: () => void): () => void;
  getStatus(): ActiveRepositoryStatus;
  getData(): PantryData;
  getShoppingIds(): string[];
  getSharedRepository(): SharedPantryRepository | null;
  getSharedScope(): SyncScope | null;
  /** Shared cache/outbox store for the active shared scope (null in local-only). */
  getSharedStore(): KeyValueStore | null;
  findByBarcode(barcode: string): PantryItem | undefined;
  createItem(
    input: PantryCreateInput,
    initialQuantity?: number,
    source?: MovementSource
  ): Promise<RepositoryResult<PantryCreateResult>>;
  updateItem(
    id: string,
    patch: PantryItemPatch
  ): Promise<RepositoryResult<PantryItem | null>>;
  adjustItem(
    id: string,
    requestedDelta: number,
    source?: MovementSource
  ): Promise<RepositoryResult<Movement | null>>;
  deleteItem(id: string): Promise<RepositoryResult<boolean>>;
  undoMovement(movementId: string): Promise<RepositoryResult<boolean>>;
  applyScanQueue(
    queueItems: QueuedScan[],
    batchId: string
  ): Promise<RepositoryResult<ApplyScanQueueResult>>;
  replaceData(next: PantryData): Promise<RepositoryResult<void>>;
  importData(
    raw: unknown,
    options?: { operationId?: string }
  ): Promise<RepositoryResult<PantryData>>;
  loadDemo(): Promise<RepositoryResult<void>>;
  connectHousehold(input: {
    accountDid: string;
    spaceUri: string;
    hasPantryScope?: boolean;
  }): Promise<boolean>;
  setSession(session: ActiveSession | null): Promise<ActiveRepositoryStatus>;
  setSignedOutFailure(error?: {
    kind?: HouseholdSyncErrorKind;
    message?: string;
    source?: string | null;
  }): Promise<ActiveRepositoryStatus>;
  applyLaunchAuthState(state: ActiveLaunchAuthStateLike): Promise<ActiveRepositoryStatus>;
  setHouseholdSpace(spaceUri: string | null): Promise<ActiveRepositoryStatus>;
  disconnect(options?: { clearSpace?: boolean }): Promise<ActiveRepositoryStatus>;
  signOut(action?: (() => void | Promise<void>) | null): Promise<void>;
  refresh(): Promise<void>;
  /** Recompute the pending outbox count for the active shared scope and publish status. */
  refreshPendingOutboxCount(): Promise<void>;
  load(): Promise<PantryData>;
  toggleShopping(id: string): Promise<RepositoryResult<string[]>>;
  removeShopping(id: string): Promise<RepositoryResult<string[]>>;
  clearShopping(): Promise<RepositoryResult<string[]>>;
  hasShopping(id: string): Promise<boolean>;
  connect(): Promise<void>;
  createSyncService(): HouseholdSyncService;
  readonly seedService: SeedChoiceService;
  createLeaveService(options?: ActiveLeaveServiceOptions): LeaveSyncService;
  dispose(): void;
}

export interface ActiveRepositoryOptions {
  profile?: DataProfile;
  localPantry?: SyncPantryRepository;
  localShopping?: SyncShoppingRepository;
  store?: KeyValueStore;
  createShared?: (options: {
    store: KeyValueStore;
    scope: SyncScope;
    now?: () => number;
    random?: (length: number) => Uint8Array;
    onLocalWrite?: () => void;
  }) => SharedPantryRepository;
  now?: () => number;
  random?: (length: number) => Uint8Array;
  /** Persistent space config storage; `null` disables browser persistence. */
  storage?: ActiveRepositoryStorage | null;
  initialSpaceUri?: string | null;
  initialSession?: ActiveSession | null;
  /** Optional injected sign-out action used by `signOut()` when no action is passed. */
  signOut?: (() => void | Promise<void>) | null;
  /**
   * Shared scan-queue detector hook. `undefined` uses the app scan queue;
   * `null` disables registration (useful in isolated tests).
   */
  setSharedBatchDetector?:
    | ((detector: ((batchId: string) => Promise<boolean>) | null) => unknown)
    | null;
  /** Optional session provider for the Settings Connect action. */
  loadSession?: () => ActiveSession | null | Promise<ActiveSession | null>;
  newSpaceRepository?: SharedPantryRepository | null | (() => SharedPantryRepository | null);
  createNewSpace?: CreateNewSpaceHandler;
}

export type CreatedNewSpaceInput = { uri: string } | string | null;
export type CreateNewSpaceHandler = () =>
  | CreatedNewSpaceInput
  | Promise<CreatedNewSpaceInput>;

export interface ActiveLeaveServiceOptions {
  now?: () => Date | number | string;
  newSpaceRepository?: SharedPantryRepository | null | (() => SharedPantryRepository | null);
  createNewSpace?: CreateNewSpaceHandler;
  transport?: SpaceTransport | null;
  agent?: SpaceAgentLike | null;
}

type ActiveLocal = { kind: 'local' };
type ActiveShared = {
  kind: 'shared';
  repo: SharedPantryRepository;
  shopping: SharedShoppingRepository;
  scope: SyncScope;
  unsubscribe: () => void;
};
type ActivePantryState = ActiveLocal | ActiveShared;

function emptyData(): PantryData {
  return { version: 1, items: [], movements: [] };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'Household sync could not be opened on this device.';
}

function defaultStorage(): ActiveRepositoryStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    const candidate = (globalThis as { localStorage?: ActiveRepositoryStorage }).localStorage;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function' &&
      typeof candidate.removeItem === 'function'
    ) {
      return candidate;
    }
  } catch {
    // Storage can be unavailable; local-only mode still works with no persistence.
  }
  return null;
}

function readSavedAuthDidMarker(
  profile: DataProfile,
  storage: ActiveRepositoryStorage | null | undefined
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(storageKeysForProfile(profile).authSession);
    if (raw === null) return null;
    const did = raw.trim();
    return did.length > 0 && did.length <= 2048 && did.startsWith('did:') && !/\s/.test(did)
      ? did
      : null;
  } catch {
    return null;
  }
}

/**
 * Launch auth restore only runs on the stable public origin. A stale pair of
 * markers on a LAN/dev origin must stay synchronous local-only.
 */
function launchRestoreOriginMatches(): boolean {
  try {
    const location = (globalThis as { location?: { origin?: unknown } }).location;
    if (!location || typeof location.origin !== 'string' || location.origin.length === 0) {
      return true;
    }
    return location.origin === PANTRY_PUBLIC_ORIGIN;
  } catch {
    return false;
  }
}

/** Read and validate the persisted active household Space URI for a profile. */
export function readSavedHouseholdSpace(
  profile: DataProfile,
  storage: ActiveRepositoryStorage | null | undefined = defaultStorage()
): string | null {
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(storageKeysForProfile(profile).householdSpace);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return parseSpaceUri(raw.trim()).uri;
  } catch {
    return null;
  }
}

/** Persist the active household Space URI per profile. */
export function saveHouseholdSpaceUri(
  profile: DataProfile,
  spaceUri: string,
  storage: ActiveRepositoryStorage | null | undefined = defaultStorage()
): boolean {
  if (!storage) return false;
  try {
    const parsed = parseSpaceUri(spaceUri);
    storage.setItem(storageKeysForProfile(profile).householdSpace, parsed.uri);
    return true;
  } catch {
    return false;
  }
}

/** Clear the persisted active household Space URI without touching local pantry data. */
export function clearSavedHouseholdSpace(
  profile: DataProfile,
  storage: ActiveRepositoryStorage | null | undefined = defaultStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(storageKeysForProfile(profile).householdSpace);
  } catch {
    // Ignore storage failures; the coordinator still returns to local-only.
  }
}

function launchAuthErrorKind(kind: string | undefined): HouseholdSyncErrorKind {
  switch (kind) {
    case 'session':
    case 'callback':
    case 'auth':
      return 'auth';
    case 'transient':
    case 'rate-limit':
    case 'offline':
    case 'unexpected':
      return 'transient';
    case 'config':
      return 'config';
    case 'access':
      return 'access';
    default:
      return 'unknown';
  }
}

/**
 * Active repository coordinator. It selects the local localStorage adapter or
 * a shared Space repository scoped by profile + account DID + Space URI,
 * switches the published pantry/shopping view with the active mode, and keeps
 * local-only storage completely untouched by shared operations (and vice
 * versa). Shared repository creation is lazy and only happens in shared mode.
 */
export function createActiveRepository(
  options: ActiveRepositoryOptions = {}
): ActivePantryRepository {
  const profile = options.profile ?? DATA_PROFILE;
  const localPantry = options.localPantry ?? localPantryRepository;
  const localShopping = options.localShopping ?? localShoppingRepository;
  const store = options.store ?? new IndexedDbKeyValueStore();
  const createShared = options.createShared ?? createSharedPantryRepository;
  const storage =
    options.storage === undefined ? defaultStorage() : options.storage;
  const outbox = new Outbox({
    store,
    ...(options.now ? { now: options.now } : {}),
    ...(options.random ? { random: options.random } : {})
  });
  const detectorHook =
    options.setSharedBatchDetector === undefined
      ? (detector: ((batchId: string) => Promise<boolean>) | null) =>
          scanQueue.setSharedBatchDetector(detector)
      : options.setSharedBatchDetector;

  let session: { did: string; hasPantryScope: boolean } | null = options.initialSession
    ? { did: options.initialSession.did, hasPantryScope: options.initialSession.hasPantryScope !== false }
    : null;
  let desiredSpaceUri: string | null =
    options.initialSpaceUri !== undefined
      ? options.initialSpaceUri
      : readSavedHouseholdSpace(profile, storage);
  if (desiredSpaceUri) {
    try {
      desiredSpaceUri = parseSpaceUri(desiredSpaceUri).uri;
    } catch {
      desiredSpaceUri = null;
    }
  }
  let signedOutFlag = false;
  let errorKind: HouseholdSyncErrorKind | null = null;
  let error: string | null = null;
  let errorSource: string | null = null;
  let busy = false;
  let pendingOutboxCount = 0;
  let failedOutboxCount = 0;
  let activeToken = 0;
  // A shared household cold start has both a persisted Space and a saved auth
  // DID marker that launch auth will restore on the public origin. Keep the
  // view in a loading state from the first render so local-only data never
  // flashes as an empty shared pantry before IndexedDB hydration finishes.
  const pendingSharedHydration =
    desiredSpaceUri !== null &&
    readSavedAuthDidMarker(profile, storage) !== null &&
    launchRestoreOriginMatches();
  let hydrating = pendingSharedHydration;

  const initialData = pendingSharedHydration ? emptyData() : localPantry.load();
  const initialShopping = pendingSharedHydration ? [] : localShopping.load();
  const dataStore = writable<PantryData>(initialData);
  const shoppingStore = writable<string[]>(initialShopping);
  const statusStore = writable<ActiveRepositoryStatus>({
    mode: 'local-only',
    profile,
    accountDid: session?.did ?? null,
    spaceUri: null,
    hydrating,
    busy: false,
    errorKind: null,
    error: null,
    errorSource: null,
    lastSyncAt: null,
    pendingOutboxCount: 0,
    failedOutboxCount: 0
  });

  let active: ActivePantryState = { kind: 'local' };
  let disposed = false;
  const localWriteListeners = new Set<() => void>();

  function notifyLocalWrites(): void {
    for (const listener of [...localWriteListeners]) {
      try {
        listener();
      } catch {
        // A write observer must never break a successful local write.
      }
    }
  }

  function clearSavedAuthMarker(): void {
    if (!storage) return;
    try {
      storage.removeItem(storageKeysForProfile(profile).authSession);
    } catch {
      // Storage failures never block the local-only fallback.
    }
  }

  function publishStatus(): void {
    if (active.kind === 'shared') {
      statusStore.set({
        mode: 'shared',
        profile,
        accountDid: active.scope.accountDid,
        spaceUri: active.scope.spaceUri,
        hydrating,
        busy,
        errorKind,
        error,
        errorSource,
        lastSyncAt: null,
        pendingOutboxCount,
        failedOutboxCount
      });
      return;
    }
    const mode: HouseholdSyncMode = signedOutFlag ? 'signed-out' : 'local-only';
    statusStore.set({
      mode,
      profile,
      accountDid: signedOutFlag ? null : session?.did ?? null,
      spaceUri: null,
      hydrating,
      busy,
      errorKind,
      error,
      errorSource,
      lastSyncAt: null,
      pendingOutboxCount,
      failedOutboxCount
    });
  }

  function publishSharedView(view: SharedPantryView): void {
    dataStore.set(view.data);
    shoppingStore.set([...view.selectedShoppingIds]);
  }

  function finishHydration(): void {
    if (!hydrating) return;
    hydrating = false;
    publishStatus();
  }

  async function updatePendingOutboxCount(token: number, scope: SyncScope): Promise<void> {
    try {
      const entries = await outbox.list(scope);
      if (
        activeToken !== token ||
        active.kind !== 'shared' ||
        active.scope.accountDid !== scope.accountDid ||
        active.scope.spaceUri !== scope.spaceUri ||
        active.scope.profile !== scope.profile
      ) {
        return;
      }
      pendingOutboxCount = countPendingOutboxEntries(entries);
      failedOutboxCount = countFailedOutboxEntries(entries);
      publishStatus();
    } catch {
      // Leave the last known count if the outbox cannot be read right now.
    }
  }

  function detachShared(): void {
    if (active.kind === 'shared') {
      const unsubscribe = active.unsubscribe;
      active = { kind: 'local' };
      unsubscribe();
    }
  }

  function activateLocal(): void {
    activeToken += 1;
    detachShared();
    active = { kind: 'local' };
    hydrating = false;
    busy = false;
    pendingOutboxCount = 0;
    failedOutboxCount = 0;
    dataStore.set(localPantry.load());
    shoppingStore.set(localShopping.load());
    publishStatus();
  }

  function beginPendingSharedHydration(): void {
    activeToken += 1;
    detachShared();
    active = { kind: 'local' };
    hydrating = true;
    busy = false;
    pendingOutboxCount = 0;
    failedOutboxCount = 0;
    dataStore.set(emptyData());
    shoppingStore.set([]);
    publishStatus();
  }

  function fallbackLocal(
    kind: HouseholdSyncErrorKind,
    message: string,
    fallbackOptions: {
      signedOut?: boolean;
      clearSession?: boolean;
      errorSource?: string | null;
    } = {}
  ): void {
    if (fallbackOptions.clearSession) session = null;
    signedOutFlag = fallbackOptions.signedOut ?? false;
    errorKind = kind;
    error = message;
    errorSource = fallbackOptions.errorSource ?? null;
    busy = false;
    activateLocal();
  }

  // Local repository changes publish only while local mode is active; shared
  // writes never touch this store, and shared views never read it.
  const localPantryUnsubscribe = localPantry.subscribe((data) => {
    if (!disposed && active.kind === 'local' && !hydrating) dataStore.set(data);
  });
  const localShoppingUnsubscribe = localShopping.subscribe((ids) => {
    if (!disposed && active.kind === 'local' && !hydrating) shoppingStore.set(ids);
  });
  publishStatus();

  async function activateShared(
    scope: SyncScope,
    activationOptions: { persistSpace: boolean }
  ): Promise<boolean> {
    const token = ++activeToken;
    detachShared();

    let repo: SharedPantryRepository;
    let shopping: SharedShoppingRepository;
    try {
      assertSyncScope(scope);
      repo = createShared({
        store,
        scope,
        ...(options.now ? { now: options.now } : {}),
        ...(options.random ? { random: options.random } : {}),
        onLocalWrite: () => {
          if (
            activeToken === token &&
            active.kind === 'shared' &&
            active.repo === repo
          ) {
            notifyLocalWrites();
          }
        }
      });
      shopping = createSharedShoppingRepository(repo);
    } catch (cause) {
      fallbackLocal('config', errorMessage(cause), { clearSession: false });
      return false;
    }

    let unsubscribed = false;
    let viewUnsubscribe: (() => void) | null = null;
    const unsubscribe = () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const stop = viewUnsubscribe;
      viewUnsubscribe = null;
      if (stop) stop();
    };
    const candidate: ActiveShared = {
      kind: 'shared',
      repo,
      shopping,
      scope,
      unsubscribe
    };
    viewUnsubscribe = repo.subscribeView((view) => {
      if (activeToken !== token || active !== candidate) return;
      publishSharedView(view);
      finishHydration();
      void updatePendingOutboxCount(token, scope);
    });

    // Clear the previous scope/local view immediately and mark hydration in
    // progress so the UI shows a loading skeleton, never stale or empty data,
    // until this scope's cached view is folded.
    active = candidate;
    dataStore.set(emptyData());
    shoppingStore.set([]);
    pendingOutboxCount = 0;
    failedOutboxCount = 0;
    hydrating = true;
    busy = true;
    errorKind = null;
    error = null;
    errorSource = null;
    publishStatus();

    try {
      const view = await repo.loadViewStrict();
      if (activeToken !== token || active !== candidate) {
        unsubscribe();
        return false;
      }
      publishSharedView(view);
      finishHydration();
      if (detectorHook) {
        try {
          await detectorHook((batchId) => repo.isBatchCommitted(batchId));
        } catch {
          // Batch recovery hook failures never break repository activation.
        }
      }
      if (activeToken !== token || active !== candidate) {
        unsubscribe();
        return false;
      }
      try {
        const entries = await outbox.list(scope);
        pendingOutboxCount = countPendingOutboxEntries(entries);
        failedOutboxCount = countFailedOutboxEntries(entries);
      } catch {
        // Keep the zero count for an unreadable outbox; writes still work.
      }
      if (activeToken !== token || active !== candidate) {
        unsubscribe();
        return false;
      }
      busy = false;
      errorKind = null;
      error = null;
      errorSource = null;
      if (activationOptions.persistSpace) {
        desiredSpaceUri = scope.spaceUri;
        saveHouseholdSpaceUri(profile, scope.spaceUri, storage);
      }
      publishStatus();
      return true;
    } catch (cause) {
      if (activeToken !== token || active !== candidate) {
        unsubscribe();
        return false;
      }
      fallbackLocal('unknown', errorMessage(cause), { clearSession: false });
      return false;
    }
  }

  async function connectHousehold(input: {
    accountDid: string;
    spaceUri: string;
    hasPantryScope?: boolean;
  }): Promise<boolean> {
    if (!input || typeof input.accountDid !== 'string' || !input.accountDid.trim()) {
      fallbackLocal('config', 'A signed-in account DID is required for household sync.');
      return false;
    }
    if (input.hasPantryScope === false) {
      clearSavedAuthMarker();
      session = null;
      fallbackLocal('config', 'Sign-in did not grant the Pantry household Space permission.');
      return false;
    }
    let parsedUri: string;
    try {
      parsedUri = parseSpaceUri(input.spaceUri).uri;
    } catch (cause) {
      fallbackLocal('config', errorMessage(cause));
      return false;
    }
    const scope: SyncScope = { profile, accountDid: input.accountDid, spaceUri: parsedUri };
    try {
      assertSyncScope(scope);
    } catch (cause) {
      fallbackLocal('config', errorMessage(cause));
      return false;
    }
    session = { did: input.accountDid, hasPantryScope: true };
    signedOutFlag = false;
    errorKind = null;
    error = null;
    errorSource = null;
    return await activateShared(scope, { persistSpace: true });
  }

  async function setSession(input: ActiveSession | null): Promise<ActiveRepositoryStatus> {
    if (!input) {
      session = null;
      signedOutFlag = false;
      errorKind = null;
      error = null;
      errorSource = null;
      activateLocal();
      return get(statusStore);
    }
    if (input.hasPantryScope === false) {
      clearSavedAuthMarker();
      session = null;
      fallbackLocal('config', 'Sign-in did not grant the Pantry household Space permission.');
      return get(statusStore);
    }
    const nextSession = { did: input.did, hasPantryScope: true };
    session = nextSession;
    signedOutFlag = false;
    errorKind = null;
    error = null;
    errorSource = null;
    if (!desiredSpaceUri) {
      activateLocal();
      return get(statusStore);
    }
    const scope: SyncScope = {
      profile,
      accountDid: nextSession.did,
      spaceUri: desiredSpaceUri
    };
    try {
      assertSyncScope(scope);
    } catch (cause) {
      fallbackLocal('config', errorMessage(cause));
      return get(statusStore);
    }
    await activateShared(scope, { persistSpace: true });
    return get(statusStore);
  }

  async function setSignedOutFailure(input?: {
    kind?: HouseholdSyncErrorKind;
    message?: string;
    source?: string | null;
  }): Promise<ActiveRepositoryStatus> {
    session = null;
    fallbackLocal(
      input?.kind ?? 'auth',
      input?.message ?? 'Sign-in could not be restored. Your local pantry is still on this device.',
      { signedOut: true, errorSource: input?.source ?? null }
    );
    return get(statusStore);
  }

  async function applyLaunchAuthState(
    state: ActiveLaunchAuthStateLike
  ): Promise<ActiveRepositoryStatus> {
    const status = state?.status ?? state?.phase;
    const source = typeof state?.source === 'string' ? state.source : null;
    if (status === 'initializing') {
      // Launch restore/callback is in flight for a saved household Space:
      // enter (or keep) the loading state instead of exposing local data.
      if (desiredSpaceUri && active.kind === 'local' && !hydrating) {
        beginPendingSharedHydration();
      }
      return get(statusStore);
    }
    if (status === 'signed-in' && state.session?.did) {
      return await setSession({
        did: state.session.did,
        hasPantryScope: state.session.hasPantryScope !== false
      });
    }
    if (status === 'failed') {
      const kind = launchAuthErrorKind(state.error?.kind);
      if (state.error?.code === 'missing_pantry_scope') clearSavedAuthMarker();
      if (kind === 'auth') {
        return await setSignedOutFailure({
          kind,
          message: 'Sign-in could not be restored. Your local pantry is still on this device.',
          source
        });
      }
      const did =
        typeof state.did === 'string' && state.did.trim().length > 0 ? state.did.trim() : null;
      const message =
        kind === 'config'
          ? state.error?.code === 'missing_pantry_scope'
            ? 'Sign-in did not grant the Pantry household Space permission.'
            : 'Household sync setup needs attention. Your local pantry is still on this device.'
          : kind === 'transient' || kind === 'offline'
            ? 'Household sync couldn’t restore right now. Your local pantry is still on this device and sync will retry automatically.'
            : 'Household sync couldn’t restore right now. Your local pantry is still on this device.';
      // Transient/offline restore keeps the intended signed-in identity and
      // local view paused; only auth/session failures settle signed-out.
      session = kind === 'transient' || kind === 'offline' ? (did ? { did, hasPantryScope: true } : null) : null;
      signedOutFlag = false;
      fallbackLocal(kind, message, { signedOut: false, errorSource: source });
      return get(statusStore);
    }
    if (status === 'local-only') {
      return await setSession(null);
    }
    return get(statusStore);
  }

  async function setHouseholdSpace(spaceUri: string | null): Promise<ActiveRepositoryStatus> {
    if (spaceUri === null) {
      desiredSpaceUri = null;
      clearSavedHouseholdSpace(profile, storage);
      activateLocal();
      return get(statusStore);
    }
    let parsedUri: string;
    try {
      parsedUri = parseSpaceUri(spaceUri).uri;
    } catch (cause) {
      fallbackLocal('config', errorMessage(cause));
      return get(statusStore);
    }
    desiredSpaceUri = parsedUri;
    if (!session || !session.hasPantryScope) {
      publishStatus();
      return get(statusStore);
    }
    const scope: SyncScope = {
      profile,
      accountDid: session.did,
      spaceUri: parsedUri
    };
    try {
      assertSyncScope(scope);
    } catch (cause) {
      fallbackLocal('config', errorMessage(cause));
      return get(statusStore);
    }
    await activateShared(scope, { persistSpace: true });
    return get(statusStore);
  }

  async function disconnect(
    disconnectOptions: { clearSpace?: boolean } = {}
  ): Promise<ActiveRepositoryStatus> {
    session = null;
    signedOutFlag = false;
    errorKind = null;
    error = null;
    errorSource = null;
    if (disconnectOptions.clearSpace !== false) {
      desiredSpaceUri = null;
      clearSavedHouseholdSpace(profile, storage);
    }
    activateLocal();
    return get(statusStore);
  }

  async function signOut(action?: (() => void | Promise<void>) | null): Promise<void> {
    const run = action ?? options.signOut ?? null;
    try {
      if (run) await run();
    } finally {
      await disconnect({ clearSpace: true });
    }
  }

  async function refresh(): Promise<void> {
    if (active.kind === 'shared') {
      const current = active;
      const view = await current.repo.refresh();
      if (active === current) {
        publishSharedView(view);
        finishHydration();
      }
      return;
    }
    if (hydrating) return;
    dataStore.set(localPantry.load());
    shoppingStore.set(localShopping.load());
  }

  async function refreshPendingOutboxCount(): Promise<void> {
    if (active.kind !== 'shared') return;
    await updatePendingOutboxCount(activeToken, active.scope);
  }

  async function load(): Promise<PantryData> {
    await refresh();
    return get(dataStore);
  }

  async function connect(): Promise<void> {
    if (active.kind === 'shared') {
      await refresh();
      return;
    }
    if (options.loadSession) {
      const loaded = await options.loadSession();
      if (loaded) {
        await setSession(loaded);
        if (get(statusStore).mode === 'shared') return;
      }
    }
    if (session?.hasPantryScope && desiredSpaceUri) {
      const status = get(statusStore);
      if (status.mode !== 'shared') {
        const scope: SyncScope = { profile, accountDid: session.did, spaceUri: desiredSpaceUri };
        await activateShared(scope, { persistSpace: true });
      }
      return;
    }
    throw new Error(
      'Sign in to an AT Protocol account from the household join or Space setup flow before connecting household sync.'
    );
  }

  const repository: ActivePantryRepository = {
    get status() {
      return statusStore;
    },
    get data() {
      return dataStore;
    },
    get shopping() {
      return shoppingStore;
    },

    subscribe(listener: PantryListener): PantryUnsubscribe {
      return dataStore.subscribe(listener);
    },

    subscribeStatus(listener: (status: ActiveRepositoryStatus) => void): () => void {
      return statusStore.subscribe(listener);
    },

    subscribeShopping(listener: (ids: string[]) => void): () => void {
      return shoppingStore.subscribe(listener);
    },

    subscribeLocalWrites(listener: () => void): () => void {
      if (disposed) return () => {};
      localWriteListeners.add(listener);
      return () => {
        localWriteListeners.delete(listener);
      };
    },

    getStatus(): ActiveRepositoryStatus {
      return get(statusStore);
    },

    getData(): PantryData {
      return get(dataStore);
    },

    getShoppingIds(): string[] {
      return get(shoppingStore);
    },

    getSharedRepository(): SharedPantryRepository | null {
      return active.kind === 'shared' ? active.repo : null;
    },

    getSharedScope(): SyncScope | null {
      return active.kind === 'shared' ? active.scope : null;
    },

    getSharedStore(): KeyValueStore | null {
      return active.kind === 'shared' ? store : null;
    },

    findByBarcode(barcode: string): PantryItem | undefined {
      const normalized = normalizeBarcode(barcode);
      if (!normalized) return undefined;
      return get(dataStore).items.find((item) => item.barcode === normalized);
    },

    async createItem(
      input: PantryCreateInput,
      initialQuantity = 0,
      source: MovementSource = 'manual'
    ): Promise<RepositoryResult<PantryCreateResult>> {
      if (active.kind === 'local') {
        return localPantry.createItem(input, initialQuantity, source);
      }
      return await active.repo.createItem(input, initialQuantity, source);
    },

    async updateItem(
      id: string,
      patch: PantryItemPatch
    ): Promise<RepositoryResult<PantryItem | null>> {
      if (active.kind === 'local') {
        return localPantry.updateItem(id, patch);
      }
      return await active.repo.updateItem(id, patch);
    },

    async adjustItem(
      id: string,
      requestedDelta: number,
      source: MovementSource = 'manual'
    ): Promise<RepositoryResult<Movement | null>> {
      if (active.kind === 'local') {
        return localPantry.adjustItem(id, requestedDelta, source);
      }
      return await active.repo.adjustItem(id, requestedDelta, source);
    },

    async deleteItem(id: string): Promise<RepositoryResult<boolean>> {
      if (active.kind === 'local') {
        return localPantry.deleteItem(id);
      }
      return await active.repo.deleteItem(id);
    },

    async undoMovement(movementId: string): Promise<RepositoryResult<boolean>> {
      if (active.kind === 'local') {
        return localPantry.undoMovement(movementId);
      }
      return await active.repo.undoMovement(movementId);
    },

    async applyScanQueue(
      queueItems: QueuedScan[],
      batchId: string
    ): Promise<RepositoryResult<ApplyScanQueueResult>> {
      if (active.kind === 'local') {
        return localPantry.applyScanQueue(queueItems, batchId);
      }
      return await active.repo.applyScanQueue(queueItems, batchId);
    },

    async replaceData(next: PantryData): Promise<RepositoryResult<void>> {
      if (active.kind === 'local') {
        return localPantry.replaceData(next);
      }
      return fail<void>(
        'unsupported',
        'Replacing the pantry is only available in local-only mode while shared restore is connected.'
      );
    },

    async importData(
      raw: unknown,
      importOptions?: { operationId?: string }
    ): Promise<RepositoryResult<PantryData>> {
      if (active.kind === 'local') {
        return localPantry.importData(raw);
      }
      const parsed = sanitizeData(raw);
      if (!parsed) return fail<PantryData>('invalid-input', 'Invalid pantry data');
      const operationId =
        typeof importOptions?.operationId === 'string' && importOptions.operationId.trim()
          ? importOptions.operationId.trim()
          : createSeedOperationId(options.now ? options.now() : Date.now());
      const restored = await restoreSharedBackup(active.repo, parsed, {
        operationId,
        ...(options.now ? { now: options.now } : {}),
        ...(options.random ? { random: options.random } : {})
      });
      if (!restored.ok) {
        return restored.error.cause !== undefined
          ? fail<PantryData>(restored.error.code, restored.error.message, restored.error.cause)
          : fail<PantryData>(restored.error.code, restored.error.message);
      }
      return ok<PantryData>(restored.value.data);
    },

    async loadDemo(): Promise<RepositoryResult<void>> {
      if (active.kind === 'local') {
        return localPantry.loadDemo();
      }
      return fail<void>('unsupported', 'Sample pantry data is only available in local-only mode.');
    },

    async toggleShopping(id: string): Promise<RepositoryResult<string[]>> {
      if (active.kind === 'local') {
        return localShopping.toggle(id);
      }
      return await active.shopping.toggle(id);
    },

    async removeShopping(id: string): Promise<RepositoryResult<string[]>> {
      if (active.kind === 'local') {
        return localShopping.remove(id);
      }
      return await active.shopping.remove(id);
    },

    async clearShopping(): Promise<RepositoryResult<string[]>> {
      if (active.kind === 'local') {
        return localShopping.clear();
      }
      return await active.shopping.clear();
    },

    async hasShopping(id: string): Promise<boolean> {
      return get(shoppingStore).includes(id);
    },

    connect,

    createSyncService(): HouseholdSyncService {
      return {
        load: () => get(statusStore),
        connect: () => connect(),
        subscribe(listener: () => void) {
          let initial = true;
          return statusStore.subscribe(() => {
            if (initial) {
              initial = false;
              return;
            }
            listener();
          });
        }
      };
    },

    connectHousehold,
    setSession,
    setSignedOutFailure,
    applyLaunchAuthState,
    setHouseholdSpace,
    disconnect,
    signOut,
    refresh,
    refreshPendingOutboxCount,
    load,

    get seedService(): SeedChoiceService {
      return seedService;
    },

    createLeaveService(leaveOptions: ActiveLeaveServiceOptions = {}): LeaveSyncService {
      const now = leaveOptions.now ?? (() => new Date());
      const resolveNewSpaceRepository = () => {
        const configured =
          leaveOptions.newSpaceRepository !== undefined
            ? leaveOptions.newSpaceRepository
            : options.newSpaceRepository;
        return typeof configured === 'function' ? configured() : configured ?? null;
      };
      const requireShared = (): ActiveShared => {
        if (active.kind !== 'shared') {
          throw Object.assign(
            new Error('No household Space is connected on this device.'),
            { code: 'unavailable' }
          );
        }
        return active;
      };
      const nowMs = (): number => {
        const value = now();
        const ms =
          value instanceof Date
            ? value.getTime()
            : typeof value === 'number'
              ? value
              : Date.parse(value);
        return Number.isFinite(ms) ? ms : Date.now();
      };
      return {
        async exportFoldedBackup() {
          const shared = requireShared();
          return await exportSharedPantryBackup(shared.repo, { profile, now: now() });
        },
        async exportOwnRecords() {
          const shared = requireShared();
          return await exportOwnRecords({
            store,
            scope: shared.scope,
            profile,
            now: now(),
            ...(leaveOptions.transport ? { transport: leaveOptions.transport } : {}),
            ...(leaveOptions.agent ? { agent: leaveOptions.agent } : {})
          });
        },
        async reSeedNewSpace({ operationId }) {
          const source: SeedSource | SharedPantryRepository =
            active.kind === 'shared' ? active.repo : localPantry.load();
          const newRepository = resolveNewSpaceRepository();
          if (newRepository) {
            return await reSeedNewSpace(newRepository, source, {
              operationId,
              now: nowMs
            });
          }
          const createNewSpace = leaveOptions.createNewSpace ?? options.createNewSpace;
          if (!createNewSpace) {
            return fail<SeedApplyResult>(
              'unavailable',
              'A new household Space is needed before it can be seeded.'
            );
          }
          if (active.kind !== 'shared') {
            return fail<SeedApplyResult>(
              'unavailable',
              'No household Space is connected on this device.'
            );
          }
          const shared = active;
          let created: CreatedNewSpaceInput;
          try {
            created = await createNewSpace();
          } catch (error) {
            const kind =
              typeof error === 'object' && error !== null
                ? String((error as { kind?: unknown }).kind ?? '')
                : '';
            const code: RepositoryErrorCode =
              kind === 'auth' || kind === 'session' || kind === 'authority' || kind === 'config'
                ? 'auth'
                : kind === 'transient' || kind === 'rate-limit'
                  ? 'transient'
                  : 'unavailable';
            return fail<SeedApplyResult>(code, errorMessage(error), error);
          }
          const rawUri =
            typeof created === 'string'
              ? created
              : created && typeof created === 'object' && typeof created.uri === 'string'
                ? created.uri
                : '';
          if (!rawUri.trim()) {
            return fail<SeedApplyResult>(
              'unavailable',
              'No new household Space was created; your pantry is unchanged.'
            );
          }
          let spaceUri: string;
          try {
            spaceUri = parseSpaceUri(rawUri).uri;
          } catch (cause) {
            return fail<SeedApplyResult>('invalid-input', errorMessage(cause), cause);
          }
          const newScope: SyncScope = {
            profile,
            accountDid: shared.scope.accountDid,
            spaceUri
          };
          let nextRepository: SharedPantryRepository;
          try {
            assertSyncScope(newScope);
            nextRepository = createShared({
              store,
              scope: newScope,
              ...(options.now ? { now: options.now } : {}),
              ...(options.random ? { random: options.random } : {})
            });
          } catch (cause) {
            return fail<SeedApplyResult>('invalid-input', errorMessage(cause), cause);
          }
          const result = await reSeedNewSpace(nextRepository, source, {
            operationId,
            now: nowMs,
            ...(options.random ? { random: options.random } : {})
          });
          if (!result.ok) return result;
          if (active === shared) {
            const activated = await activateShared(newScope, { persistSpace: true });
            if (!activated) {
              return fail<SeedApplyResult>(
                'storage',
                get(statusStore).error ??
                  'The new household Space was seeded, but could not be opened on this device.'
              );
            }
          }
          return result;
        }
      };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      activeToken += 1;
      detachShared();
      localPantryUnsubscribe();
      localShoppingUnsubscribe();
      localWriteListeners.clear();
    }
  };

  const seedService: SeedChoiceService = {
    async apply(request) {
      if (active.kind !== 'shared') {
        return fail<SeedApplyResult>(
          'unavailable',
          'Household sync is not connected on this device.'
        );
      }
      const shared = active;
      return await seedSharedPantry(shared.repo, request.source, {
        mode: request.mode,
        operationId: request.operationId,
        ...(options.now ? { now: options.now } : {}),
        ...(options.random ? { random: options.random } : {})
      });
    }
  };

  return repository;
}

/**
 * App-wide coordinator. Local-only startup touches no shared storage or SDK;
 * the shared repository is created only when a signed-in account connects to
 * a persisted Space.
 */
export const activeRepository: ActivePantryRepository = createActiveRepository({
  profile: DATA_PROFILE,
  localPantry: localPantryRepository,
  localShopping: localShoppingRepository,
  store: new IndexedDbKeyValueStore()
});
