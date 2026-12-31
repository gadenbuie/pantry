import {
  selectPantrySpace,
  type CreatedSpace,
  type ListedSpace,
  type SpaceAgentLike,
  type SpaceService
} from './atproto/space.ts';
import type { JoinApprovalContext } from './atproto/invite.ts';
import {
  clearSavedAuthDid,
  saveAuthDid,
  saveSignInIdentifier,
  type LaunchAuthHandle,
  type LaunchAuthSource,
  type LaunchAuthState
} from './atproto/init.ts';
import type {
  AuthInitResult,
  AuthSessionProfile,
  AuthSessionService
} from './atproto/oauth.ts';
import type {
  ActiveLaunchAuthStateLike,
  ActivePantryRepository,
  ActiveRepositoryStatus
} from './repository/activeRepository.ts';
import {
  recoverSharedSyncAuth,
  type SharedAuthRecoveryOptions
} from './sync/appTriggers.ts';
import {
  LOCAL_ONLY_HOUSEHOLD_SYNC,
  type HouseholdSyncSnapshot
} from './sync/status.ts';

const EMPTY_AUTH_STATE: LaunchAuthState = {
  phase: 'local-only',
  source: null,
  session: null,
  error: null,
  did: null
};

const SIGN_IN_DID_NOT_REDIRECT =
  'Sign-in did not open the authorization page. Try again; your local pantry is unchanged.';

export interface AppWiringRepository {
  getStatus(): ActiveRepositoryStatus;
  applyLaunchAuthState(state: ActiveLaunchAuthStateLike): Promise<unknown>;
  setSignedOutFailure(error?: {
    kind?: 'offline' | 'auth' | 'access' | 'transient' | 'config' | 'unknown';
    message?: string;
    source?: string | null;
  }): Promise<unknown>;
  connectHousehold(input: {
    accountDid: string;
    spaceUri: string;
    hasPantryScope?: boolean;
  }): Promise<boolean>;
  signOut(action?: (() => void | Promise<void>) | null): Promise<void>;
  refresh(): Promise<void>;
}

export interface AppWiringOptions {
  repository: AppWiringRepository;
  getLaunchAuthHandle: () => LaunchAuthHandle | null;
  getAuthService: () => AuthSessionService | null;
  ensureAuthService: () => AuthSessionService;
  getSyncSnapshot?: () => HouseholdSyncSnapshot;
  getAuthState?: () => LaunchAuthState;
  clearSavedAuth?: () => void;
  saveAuth?: (did: string) => void | boolean;
  saveSignIn?: (identifier: string) => void | boolean;
  recoverSharedAuth?: (options: SharedAuthRecoveryOptions) => Promise<void>;
  /** Lazily provides the Space service used to rediscover an existing Space. */
  ensureSpaceService?: () => SpaceService | null;
}

export interface AppWiring {
  /** Serialize launch-auth state application into the active repository. */
  applyAuthState(state: LaunchAuthState): Promise<unknown>;
  /** Settings Connect / Sign in again action. */
  connectSync(): Promise<void>;
  /** Start the full-page OAuth sign-in for a handle or DID. */
  signIn(identifier: string): Promise<void>;
  onSpaceCreated(space: CreatedSpace): Promise<void>;
  onJoinApproved(context: JoinApprovalContext): Promise<void>;
  /** Rediscover and reconnect an existing Space after sign-in/restore. */
  reconnectHouseholdSpace(): Promise<boolean>;
  signOut(): Promise<void>;
  retryFailedRestore(): Promise<void>;
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeSignInIdentifier(identifier: unknown): string {
  const value = typeof identifier === 'string' ? identifier.trim() : '';
  if (!value) {
    throw new Error('Enter your AT Protocol handle or DID, like alice.bsky.social.');
  }
  if (value.length > 512 || /\s/.test(value)) {
    throw new Error('Enter an AT Protocol handle or DID without spaces.');
  }
  return value;
}

function isSharedAuthError(
  status: ActiveRepositoryStatus,
  snapshot: HouseholdSyncSnapshot
): boolean {
  return (
    status.mode === 'shared' &&
    (snapshot.errorKind === 'auth' || status.errorKind === 'auth')
  );
}

function knownAccountDid(
  status: ActiveRepositoryStatus,
  snapshot: HouseholdSyncSnapshot,
  authState: LaunchAuthState
): string | null {
  return (
    nonEmpty(status.accountDid) ??
    nonEmpty(snapshot.accountDid) ??
    nonEmpty(authState.session?.did) ??
    nonEmpty(authState.did)
  );
}

/**
 * Testable wiring between App.svelte, launch-auth state, the active repository
 * coordinator, and the shared-sync auth recovery helpers. All browser/auth/
 * repository services are injected so auth state sync, standalone sign-in,
 * Space/join activation, and sign-out can be exercised with fakes in Node.
 */
export function createAppWiring(options: AppWiringOptions): AppWiring {
  const clearMarker = options.clearSavedAuth ?? (() => clearSavedAuthDid());
  const saveMarker = options.saveAuth ?? ((did: string) => saveAuthDid(did));
  const saveIdentifier =
    options.saveSignIn ?? ((identifier: string) => saveSignInIdentifier(identifier));
  const recover = options.recoverSharedAuth ?? recoverSharedSyncAuth;
  let applyQueue: Promise<unknown> = Promise.resolve();
  let reconnectPromise: Promise<boolean> | null = null;

  function applyAuthState(state: LaunchAuthState): Promise<unknown> {
    applyQueue = applyQueue
      .catch(() => undefined)
      .then(async () => {
        try {
          await options.repository.applyLaunchAuthState(state);
        } catch {
          // A failed state application must not break later auth updates.
        }
        if (state.phase === 'signed-in' && state.session?.hasPantryScope !== false) {
          await reconnectHouseholdSpace();
        }
      })
      .catch(() => undefined);
    return applyQueue;
  }

  async function discoverHouseholdSpace(): Promise<boolean> {
    const state = currentAuthState();
    const session = state.phase === 'signed-in' ? state.session : null;
    if (!session || !session.did || session.hasPantryScope === false) return false;

    const status = options.repository.getStatus();
    if (status.mode !== 'local-only' || status.errorKind || !status.accountDid) return false;
    if (!options.ensureSpaceService) return false;

    let spaceService: SpaceService | null;
    let auth: AuthSessionService | null;
    try {
      spaceService = options.ensureSpaceService();
      auth = options.getAuthService() ?? options.ensureAuthService();
    } catch {
      return false;
    }
    if (!spaceService || !auth) return false;

    const agent: SpaceAgentLike = {
      did: session.did,
      fetchHandler: (path, init) => auth!.fetch(path, init)
    };
    let spaces: ListedSpace[];
    try {
      spaces = await spaceService.listSpaces(agent);
    } catch {
      return false;
    }
    const chosen = selectPantrySpace(spaces, session.did);
    if (!chosen) return false;

    const latestState = currentAuthState();
    const latestStatus = options.repository.getStatus();
    if (
      latestState.phase !== 'signed-in' ||
      latestState.session?.did !== session.did ||
      latestStatus.mode !== 'local-only' ||
      latestStatus.errorKind
    ) {
      return false;
    }
    try {
      return await options.repository.connectHousehold({
        accountDid: session.did,
        spaceUri: chosen.uri,
        hasPantryScope: true
      });
    } catch {
      return false;
    }
  }

  function reconnectHouseholdSpace(): Promise<boolean> {
    if (reconnectPromise) return reconnectPromise;
    reconnectPromise = discoverHouseholdSpace().finally(() => {
      reconnectPromise = null;
    });
    return reconnectPromise;
  }

  function currentAuthState(): LaunchAuthState {
    return options.getAuthState?.() ?? options.getLaunchAuthHandle()?.getState() ?? EMPTY_AUTH_STATE;
  }

  function currentSnapshot(): HouseholdSyncSnapshot {
    return options.getSyncSnapshot?.() ?? LOCAL_ONLY_HOUSEHOLD_SYNC;
  }

  function applyRuntimeState(): Promise<unknown> {
    const handle = options.getLaunchAuthHandle();
    return applyAuthState(handle ? handle.getState() : EMPTY_AUTH_STATE);
  }

  async function clearLaunchAuth(): Promise<void> {
    clearMarker();
    const handle = options.getLaunchAuthHandle();
    if (handle) {
      handle.clearSignedInSession();
      await applyAuthState(handle.getState());
    } else {
      await applyAuthState(EMPTY_AUTH_STATE);
    }
  }

  async function adoptSession(
    session: AuthSessionProfile,
    source: LaunchAuthSource
  ): Promise<void> {
    const handle = options.getLaunchAuthHandle();
    if (!session || !session.hasPantryScope) {
      clearMarker();
      if (handle) {
        handle.adoptSignedInSession(session, source);
        await applyAuthState(handle.getState());
      } else {
        await applyAuthState({
          phase: 'signed-in',
          source,
          session,
          error: null,
          did: session?.did ?? null
        });
      }
      throw new Error('Sign-in did not include the Pantry household Space permission.');
    }
    saveMarker(session.did);
    if (handle) {
      handle.adoptSignedInSession(session, source);
      await applyAuthState(handle.getState());
    } else {
      await applyAuthState({
        phase: 'signed-in',
        source,
        session,
        error: null,
        did: session.did
      });
    }
  }

  async function signIn(identifier: string): Promise<void> {
    const value = normalizeSignInIdentifier(identifier);
    try {
      saveIdentifier(value);
    } catch {
      // Remembering the handle for prefill is best-effort.
    }
    const auth = options.ensureAuthService();
    const status = options.repository.getStatus();
    const snapshot = currentSnapshot();
    const needsRecovery =
      status.mode === 'signed-out' ||
      (status.mode === 'shared' && isSharedAuthError(status, snapshot));
    await clearLaunchAuth();
    if (needsRecovery) {
      await recover({
        repository: options.repository,
        auth,
        accountDid: value,
        clearSavedAuth: clearMarker
      });
    } else {
      await auth.signIn(value);
    }
    throw new Error(SIGN_IN_DID_NOT_REDIRECT);
  }

  async function connectSync(): Promise<void> {
    const status = options.repository.getStatus();
    const snapshot = currentSnapshot();
    if (status.mode === 'shared') {
      if (isSharedAuthError(status, snapshot)) {
        const accountDid = knownAccountDid(status, snapshot, currentAuthState());
        if (accountDid) {
          await signIn(accountDid);
          return;
        }
        await clearLaunchAuth();
        await recover({
          repository: options.repository,
          auth: options.ensureAuthService(),
          accountDid: null,
          clearSavedAuth: clearMarker
        });
        throw new Error(
          'Sign in again from Join a household Space with an invite to resume household sync.'
        );
      }
      await options.repository.refresh();
      return;
    }
    if (status.mode === 'signed-out') {
      const accountDid = knownAccountDid(status, snapshot, currentAuthState());
      if (accountDid) {
        await signIn(accountDid);
        return;
      }
      throw new Error(
        'Enter your AT Protocol handle or DID to sign in, or join a household Space with an invite.'
      );
    }
    const auth = options.ensureAuthService();
    const result: AuthInitResult = await auth.initialize();
    if (result.status === 'signed-in') {
      await adoptSession(
        result.session,
        result.source === 'callback' ? 'callback' : 'restore'
      );
      return;
    }
    const accountDid = knownAccountDid(status, snapshot, currentAuthState());
    if (accountDid) {
      await signIn(accountDid);
      return;
    }
    throw new Error(
      'Enter your AT Protocol handle or DID to sign in, or join a household Space with an invite.'
    );
  }

  async function onSpaceCreated(space: CreatedSpace): Promise<void> {
    const accountDid = nonEmpty(currentAuthState().session?.did) ?? space.authority;
    const ok = await options.repository.connectHousehold({
      accountDid,
      spaceUri: space.uri
    });
    if (!ok) {
      throw new Error(
        options.repository.getStatus().error ?? 'Could not activate the household Space.'
      );
    }
  }

  async function onJoinApproved(context: JoinApprovalContext): Promise<void> {
    const ok = await options.repository.connectHousehold({
      accountDid: context.did,
      spaceUri: context.invite.spaceUri
    });
    if (!ok) {
      throw new Error(
        options.repository.getStatus().error ?? 'Could not activate the household Space.'
      );
    }
  }

  async function signOut(): Promise<void> {
    const auth = options.getAuthService();
    try {
      await options.repository.signOut(async () => {
        if (auth) await auth.signOut();
      });
    } finally {
      clearMarker();
      const handle = options.getLaunchAuthHandle();
      if (handle) {
        handle.clearSignedInSession();
        await applyRuntimeState();
      } else {
        await applyAuthState(EMPTY_AUTH_STATE);
      }
    }
  }

  async function retryFailedRestore(): Promise<void> {
    const state = currentAuthState();
    if (state.phase !== 'failed' || state.source !== 'restore') return;
    const handle = options.getLaunchAuthHandle();
    if (!handle) return;
    await handle.retryRestore();
    await applyRuntimeState();
  }

  return {
    applyAuthState,
    connectSync,
    signIn,
    onSpaceCreated,
    onJoinApproved,
    reconnectHouseholdSpace,
    signOut,
    retryFailedRestore
  };
}
