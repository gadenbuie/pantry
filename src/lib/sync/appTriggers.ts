import type { AuthSessionService } from '../atproto/oauth.ts';
import {
  createSpaceTransport,
  type SpaceAgentLike,
  type SpaceTransport
} from '../atproto/transport.ts';
import { Outbox } from './outbox.ts';
import {
  createOutboxFlusher,
  type OutboxFlushResult,
  type OutboxFlushStopReason
} from './outboxFlusher.ts';
import { pullSharedPantry, type PullSyncSummary } from './pullSync.ts';
import type { KeyValueStore } from './keyValueStore.ts';
import type { SyncScope } from './namespaces.ts';
import {
  countFailedOutboxEntries,
  LOCAL_ONLY_HOUSEHOLD_SYNC,
  type HouseholdSyncErrorKind,
  type HouseholdSyncService,
  type HouseholdSyncSnapshot
} from './status.ts';
import {
  createSyncTriggers,
  type SyncTriggers,
  type TriggerCycleResult,
  type TriggerEnvironment,
  type TriggerReason,
  type TriggerSyncMode
} from './triggers.ts';

/**
 * Minimal DOM event target shape used by the browser trigger environment.
 * Injectable so tests can drive events without Node/browser globals.
 */
export interface AppTriggerEventTarget {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface AppTriggerDocument extends AppTriggerEventTarget {
  visibilityState?: string;
  hidden?: boolean;
}

export interface AppTriggerNavigator {
  onLine?: boolean;
}

export interface AppTriggerWindow extends AppTriggerEventTarget {
  document?: AppTriggerDocument;
  navigator?: AppTriggerNavigator;
  setTimeout?(callback: () => void, delayMs: number): unknown;
  clearTimeout?(handle: unknown): void;
}

export interface BrowserTriggerEnvironmentOptions {
  window?: AppTriggerWindow | null;
  document?: AppTriggerDocument | null;
  /** Injectable timer functions; default to the injected window or globalThis. */
  setTimeout?(callback: () => void, delayMs: number): unknown;
  clearTimeout?(handle: unknown): void;
}

function defaultWindow(): AppTriggerWindow | null {
  try {
    const candidate = (globalThis as { window?: AppTriggerWindow }).window;
    return candidate && typeof candidate.addEventListener === 'function' ? candidate : null;
  } catch {
    return null;
  }
}

function defaultDocument(win: AppTriggerWindow | null): AppTriggerDocument | null {
  try {
    if (win?.document) return win.document;
    const candidate = (globalThis as { document?: AppTriggerDocument }).document;
    return candidate && typeof candidate.addEventListener === 'function' ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Browser page adapter for `TriggerEnvironment`: visibilitychange plus window
 * focus map to foreground resumes, online/offline map to connectivity, and
 * timers come from the injected window. Construction is inert; listeners are
 * attached only when the coordinator subscribes after `start()`.
 *
 * This adapter intentionally registers no service-worker background sync,
 * WebSocket, push subscription, or server connection.
 */
export function createBrowserTriggerEnvironment(
  options: BrowserTriggerEnvironmentOptions = {}
): TriggerEnvironment {
  const win =
    options.window !== undefined
      ? options.window
      : defaultWindow();
  const doc =
    options.document !== undefined ? options.document : defaultDocument(win);
  const globalTimers = globalThis as unknown as {
    setTimeout(callback: () => void, delayMs: number): unknown;
    clearTimeout(handle: unknown): void;
  };

  function schedule(callback: () => void, delayMs: number): unknown {
    if (options.setTimeout) return options.setTimeout(callback, delayMs);
    if (win && typeof win.setTimeout === 'function') {
      return win.setTimeout(callback, delayMs);
    }
    return globalTimers.setTimeout(callback, delayMs);
  }

  function cancel(handle: unknown): void {
    if (options.clearTimeout) {
      options.clearTimeout(handle);
      return;
    }
    if (win && typeof win.clearTimeout === 'function') {
      win.clearTimeout(handle);
      return;
    }
    globalTimers.clearTimeout(handle);
  }

  function isOnline(): boolean {
    return win?.navigator?.onLine !== false;
  }

  function isVisible(): boolean {
    if (!doc) return true;
    if (typeof doc.visibilityState === 'string') {
      return doc.visibilityState !== 'hidden';
    }
    if (typeof doc.hidden === 'boolean') return !doc.hidden;
    return true;
  }

  return {
    isOnline,
    isVisible,
    setTimeout: schedule,
    clearTimeout: cancel,

    onOnline(listener) {
      if (!win) return () => {};
      win.addEventListener('online', listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        win.removeEventListener('online', listener);
      };
    },

    onOffline(listener) {
      if (!win) return () => {};
      win.addEventListener('offline', listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        win.removeEventListener('offline', listener);
      };
    },

    onVisibilityChange(listener) {
      const targets: Array<{ target: AppTriggerEventTarget; type: string }> = [];
      if (doc) targets.push({ target: doc, type: 'visibilitychange' });
      if (win) targets.push({ target: win, type: 'focus' });
      for (const { target, type } of targets) {
        target.addEventListener(type, listener);
      }
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        for (const { target, type } of targets) {
          target.removeEventListener(type, listener);
        }
      };
    }
  };
}

/** Error carrying the normalized household-sync error kind for status display. */
export class AppSyncError extends Error {
  readonly kind: HouseholdSyncErrorKind;

  constructor(kind: HouseholdSyncErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AppSyncError';
    this.kind = kind;
  }
}

const ERROR_KIND_MAP: Record<string, HouseholdSyncErrorKind> = {
  auth: 'auth',
  session: 'auth',
  callback: 'auth',
  access: 'access',
  authority: 'access',
  config: 'config',
  offline: 'offline',
  transient: 'transient',
  'rate-limit': 'transient',
  'rate_limited': 'transient',
  storage: 'transient',
  refold: 'transient',
  aborted: 'transient',
  conflict: 'unknown',
  permanent: 'unknown',
  unexpected: 'unknown',
  unknown: 'unknown'
};

/** Map an auth/transport/runtime error to the UI status error kind. */
export function syncErrorKind(error: unknown): HouseholdSyncErrorKind {
  if (error && typeof error === 'object') {
    const kind = (error as { kind?: unknown }).kind;
    if (typeof kind === 'string' && Object.hasOwn(ERROR_KIND_MAP, kind)) {
      return ERROR_KIND_MAP[kind]!;
    }
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') {
      const normalized = code.toLowerCase();
      if (normalized.includes('auth') || normalized.includes('session')) return 'auth';
      if (normalized.includes('rate') || normalized.includes('offline')) return 'transient';
    }
  }
  return 'unknown';
}

function syncErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'Household sync couldn’t complete. Changes stay on this device.';
}

function scopeKey(scope: SyncScope): string {
  return `${scope.profile}|${scope.accountDid}|${scope.spaceUri}`;
}

// ---------------------------------------------------------------------------
// Real shared sync runtime
// ---------------------------------------------------------------------------

export interface SharedSyncRuntimeOptions {
  scope: SyncScope;
  repository: { refresh(): unknown | Promise<unknown> };
  store: KeyValueStore;
  auth: AuthSessionService;
  /** Injectable transport; defaults to the landed Space transport adapter. */
  transport?: SpaceTransport;
  now?: () => number;
  random?: (length: number) => Uint8Array;
  /** Injectable pull engine for tests; defaults to `pullSharedPantry`. */
  pull?: typeof pullSharedPantry;
}

export interface AppSyncRuntime {
  flush(reason: TriggerReason): unknown | Promise<unknown>;
  requeueRecoverable?(): unknown | Promise<unknown>;
  pull(): unknown | Promise<unknown>;
  /** Release transport/flush work when leaving shared mode or signing out. */
  dispose?(): void;
}

function stopReasonError(
  stopped: OutboxFlushStopReason | null
): AppSyncError | null {
  switch (stopped) {
    case 'auth':
    case 'signed-out':
      return new AppSyncError(
        'auth',
        'Sign in again to resume household sync. Your queued changes stay on this device.'
      );
    case 'transient':
    case 'rate-limit':
      return new AppSyncError(
        'transient',
        'Couldn’t send queued changes right now. They stay on this device and will retry.'
      );
    default:
      return null;
  }
}

function pullSummaryError(summary: PullSyncSummary): AppSyncError {
  const first = summary.failures[0];
  const kind: HouseholdSyncErrorKind = first ? syncErrorKind(first) : 'unknown';
  const message =
    summary.status === 'partial'
      ? 'Some household changes couldn’t be refreshed. Try Refresh again.'
      : 'Couldn’t refresh household changes right now. Your pantry and queued changes are safe.';
  return new AppSyncError(kind, message);
}

/**
 * Build the real shared-sync tasks used by the trigger coordinator:
 * `OutboxFlusher.flush` for queued writes, `OutboxFlusher.requeueRecoverable`
 * for recovery triggers, and `pullSharedPantry` over the Space transport with
 * the signed-in OAuth session as agent. Construction is inert; no SDK load,
 * listener, timer, or network call happens until a trigger invokes flush/pull.
 */
export function createSharedSyncRuntime(
  options: SharedSyncRuntimeOptions
): AppSyncRuntime {
  const { scope, repository, store, auth } = options;
  const transport = options.transport ?? createSpaceTransport();
  const outbox = new Outbox({
    store,
    ...(options.now ? { now: options.now } : {}),
    ...(options.random ? { random: options.random } : {})
  });
  const flusher = createOutboxFlusher({ scope, outbox, transport, auth });
  const pullEngine = options.pull ?? pullSharedPantry;
  const controller = new AbortController();

  function resolveAgent(): SpaceAgentLike {
    const did = auth.activeDid;
    if (!did || did !== scope.accountDid) {
      throw new AppSyncError(
        'auth',
        'Sign in again to resume household sync. Your pantry stays on this device.'
      );
    }
    return {
      did,
      fetchHandler: (path: `/${string}`, init: RequestInit) => auth.fetch(path, init)
    };
  }

  return {
    async flush(_reason: TriggerReason): Promise<OutboxFlushResult> {
      const result = await flusher.flush();
      const error = stopReasonError(result.stopped);
      if (error) throw error;
      if (result.stopped === null) {
        const entries = await outbox.list(scope);
        const failed = countFailedOutboxEntries(entries, options.now ? options.now() : Date.now());
        if (result.failed > 0 || failed > 0) {
          throw new AppSyncError(
            'unknown',
            'Some queued changes couldn’t be saved to household sync. They stay on this device and need attention.'
          );
        }
      }
      return result;
    },

    requeueRecoverable(): Promise<number> {
      return flusher.requeueRecoverable();
    },

    async pull(): Promise<PullSyncSummary> {
      const agent = resolveAgent();
      const summary = await pullEngine({
        store,
        scope,
        transport,
        agent,
        signal: controller.signal,
        onRefold: () => repository.refresh()
      });
      if (summary.status !== 'ok') throw pullSummaryError(summary);
      return summary;
    },

    dispose(): void {
      controller.abort(new AppSyncError('transient', 'Household sync stopped.'));
      flusher.cancel();
    }
  };
}

// ---------------------------------------------------------------------------
// App lifecycle controller
// ---------------------------------------------------------------------------

export interface AppSyncRepositoryStatus {
  mode: TriggerSyncMode;
  accountDid?: string | null;
  spaceUri?: string | null;
  busy?: boolean;
  errorKind?: HouseholdSyncErrorKind | null;
  error?: string | null;
  errorSource?: string | null;
  lastSyncAt?: number | null;
  pendingOutboxCount?: number;
  failedOutboxCount?: number;
  online?: boolean;
}

/** Minimal active-repository surface consumed by the trigger lifecycle. */
export interface AppSyncRepository {
  getStatus(): AppSyncRepositoryStatus;
  subscribeStatus(listener: (status: AppSyncRepositoryStatus) => void): () => void;
  getSharedScope(): SyncScope | null;
  refresh(): unknown | Promise<unknown>;
  /** Recompute pending outbox count from the shared outbox and publish status. */
  refreshPendingOutboxCount(): unknown | Promise<unknown>;
  /**
   * Subscribe to successful local shared-repository writes that enqueued
   * outbox work. Subscribed only while shared; local-only stays inert.
   */
  subscribeLocalWrites?(listener: () => void): () => void;
}

export interface AppSyncRuntimeContext {
  scope: SyncScope;
  repository: AppSyncRepository;
}

/**
 * Create the flush/requeue/pull tasks for one shared scope. Called only when
 * the active repository enters shared mode with a scope; local-only never
 * invokes it. Returning null leaves triggers inactive with a config status.
 */
export type AppSyncRuntimeFactory = (context: AppSyncRuntimeContext) => AppSyncRuntime | null;

export interface AppSyncTriggersOptions {
  repository: AppSyncRepository;
  createRuntime: AppSyncRuntimeFactory;
  /** Injectable browser window/document for the browser environment adapter. */
  window?: AppTriggerWindow | null;
  document?: AppTriggerDocument | null;
  /** Injectable environment (bypasses the browser adapter; mainly for tests). */
  environment?: TriggerEnvironment;
  intervalMs?: number;
  /** Trailing debounce for write-triggered cycles in ms; defaults to 250 ms. */
  writeDebounceMs?: number;
  now?: () => number;
}

export interface AppSyncTriggers {
  /** True while a shared coordinator is started. */
  readonly isActive: boolean;
  readonly mode: TriggerSyncMode;
  /** Merged repository + trigger status for HouseholdSyncSection. */
  getSnapshot(): HouseholdSyncSnapshot;
  /** Subscribe to snapshot changes; returns an unsubscribe function. */
  subscribe(listener: (snapshot: HouseholdSyncSnapshot) => void): () => void;
  /** Settings manual Refresh hook; returns null when not active/eligible. */
  refreshNow(): Promise<TriggerCycleResult | null>;
  /** Remove listeners/timers, cancel flush/pull, and stop reacting to status. */
  dispose(): void;
}

function emptySnapshot(): HouseholdSyncSnapshot {
  return { ...LOCAL_ONLY_HOUSEHOLD_SYNC };
}

function sameSnapshot(a: HouseholdSyncSnapshot, b: HouseholdSyncSnapshot): boolean {
  return (
    a.mode === b.mode &&
    a.online === b.online &&
    a.busy === b.busy &&
    a.accountDid === b.accountDid &&
    a.spaceUri === b.spaceUri &&
    a.lastSyncAt === b.lastSyncAt &&
    a.pendingOutboxCount === b.pendingOutboxCount &&
    a.failedOutboxCount === b.failedOutboxCount &&
    a.errorKind === b.errorKind &&
    a.error === b.error &&
    a.errorSource === b.errorSource
  );
}

/**
 * Bind the foreground polling trigger coordinator to the app lifecycle.
 *
 * Construction subscribes only to active-repository status. While the app is
 * local-only or signed out nothing else is created: no window/document
 * listeners, no timers, no runtime/auth/transport construction, and no
 * network. Entering shared mode with a scope lazily calls `createRuntime`,
 * starts the browser environment + coordinator (launch/foreground/online/
 * interval/manual/write-debounced), subscribes to local shared-repository
 * writes to trigger debounced cycles, and merges cycle success/error into the
 * status snapshot. Leaving shared mode or switching account/Space disposes the
 * coordinator, runtime, and write subscription immediately; `dispose()` does
 * the same for app teardown.
 */
export function createAppSyncTriggers(options: AppSyncTriggersOptions): AppSyncTriggers {
  const { repository } = options;
  const now = options.now ?? (() => Date.now());
  let latestStatus: AppSyncRepositoryStatus = repository.getStatus();
  let coordinator: SyncTriggers | null = null;
  let runtime: AppSyncRuntime | null = null;
  let environment: TriggerEnvironment | null = null;
  let activeScopeKey: string | null = null;
  let attemptedScopeKey: string | null = null;
  let generation = 0;
  let runtimeLastSyncAt: number | null = null;
  let runtimeErrorKind: HouseholdSyncErrorKind | null = null;
  let runtimeError: string | null = null;
  let cycleHadError = false;
  let disposed = false;
  let unsubscribeStatus: (() => void) | null = null;
  let unsubscribeLocalWrites: (() => void) | null = null;
  const listeners = new Set<(snapshot: HouseholdSyncSnapshot) => void>();

  function buildSnapshot(): HouseholdSyncSnapshot {
    const mode = latestStatus.mode;
    const online =
      mode === 'shared' && environment ? environment.isOnline() : latestStatus.online ?? true;
    const errorKind = latestStatus.errorKind ?? runtimeErrorKind ?? null;
    const error = latestStatus.error ?? runtimeError ?? null;
    return {
      mode,
      online,
      busy: latestStatus.busy === true,
      accountDid: latestStatus.accountDid ?? null,
      spaceUri: latestStatus.spaceUri ?? null,
      lastSyncAt:
        mode === 'shared'
          ? runtimeLastSyncAt ?? latestStatus.lastSyncAt ?? null
          : latestStatus.lastSyncAt ?? null,
      pendingOutboxCount: latestStatus.pendingOutboxCount ?? 0,
      failedOutboxCount: latestStatus.failedOutboxCount ?? 0,
      errorKind,
      error,
      errorSource: latestStatus.errorSource ?? null
    };
  }

  let lastSnapshot = buildSnapshot();

  function emit(): void {
    if (disposed) return;
    const next = buildSnapshot();
    if (sameSnapshot(lastSnapshot, next)) return;
    lastSnapshot = next;
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        // A status observer must never break sync scheduling.
      }
    }
  }

  function recordRuntimeError(error: unknown): void {
    runtimeErrorKind = syncErrorKind(error);
    runtimeError = syncErrorMessage(error);
    cycleHadError = true;
    emit();
  }

  function disposeCoordinatorAndRuntime(): void {
    generation += 1;
    const activeCoordinator = coordinator;
    const activeRuntime = runtime;
    const stopLocalWrites = unsubscribeLocalWrites;
    coordinator = null;
    runtime = null;
    environment = null;
    activeScopeKey = null;
    attemptedScopeKey = null;
    unsubscribeLocalWrites = null;
    runtimeLastSyncAt = null;
    runtimeErrorKind = null;
    runtimeError = null;
    cycleHadError = false;
    if (stopLocalWrites) {
      try {
        stopLocalWrites();
      } catch {
        // Disposal is best-effort cleanup.
      }
    }
    if (activeCoordinator) {
      try {
        activeCoordinator.dispose();
      } catch {
        // Disposal is best-effort cleanup.
      }
    }
    if (activeRuntime?.dispose) {
      try {
        activeRuntime.dispose();
      } catch {
        // Disposal is best-effort cleanup.
      }
    }
  }

  function activateShared(scope: SyncScope, key: string): void {
    const token = generation;
    let nextRuntime: AppSyncRuntime | null;
    try {
      nextRuntime = options.createRuntime({ scope, repository });
    } catch (error) {
      runtimeErrorKind = syncErrorKind(error);
      runtimeError =
        error instanceof Error && error.message
          ? error.message
          : 'Household sync runtime could not start on this device.';
      return;
    }
    if (disposed || token !== generation) {
      try {
        nextRuntime?.dispose?.();
      } catch {
        // Disposal is best-effort cleanup.
      }
      return;
    }
    if (!nextRuntime) {
      runtimeErrorKind = 'config';
      runtimeError = 'Household sync runtime is unavailable on this device.';
      return;
    }

    const baseEnvironment =
      options.environment ??
      createBrowserTriggerEnvironment({
        ...(options.window !== undefined ? { window: options.window } : {}),
        ...(options.document !== undefined ? { document: options.document } : {})
      });
    const env: TriggerEnvironment = {
      isOnline: () => baseEnvironment.isOnline(),
      isVisible: () => baseEnvironment.isVisible(),
      setTimeout: (callback, delayMs) => baseEnvironment.setTimeout(callback, delayMs),
      clearTimeout: (handle) => baseEnvironment.clearTimeout(handle),
      onOnline: (listener) =>
        baseEnvironment.onOnline(() => {
          emit();
          listener();
        }),
      onOffline: (listener) =>
        baseEnvironment.onOffline(() => {
          emit();
          listener();
        }),
      onVisibilityChange: (listener) => baseEnvironment.onVisibilityChange(listener)
    };

    runtime = nextRuntime;
    environment = env;
    activeScopeKey = key;
    runtimeLastSyncAt = null;
    runtimeErrorKind = null;
    runtimeError = null;
    cycleHadError = false;

    const flush = async (reason: TriggerReason): Promise<void> => {
      if (token !== generation || !runtime) return;
      cycleHadError = false;
      try {
        await runtime.flush(reason);
      } finally {
        if (token === generation && !disposed) {
          try {
            await repository.refreshPendingOutboxCount();
          } catch {
            // A status refresh failure must not turn a completed flush into an error.
          }
          if (token === generation && !disposed) emit();
        }
      }
    };
    const requeueRecoverable = nextRuntime.requeueRecoverable
      ? async (): Promise<void> => {
          if (token !== generation || !runtime) return;
          await runtime.requeueRecoverable?.();
        }
      : undefined;
    const pull = async (): Promise<unknown> => {
      if (token !== generation || !runtime) return undefined;
      const result = await runtime.pull();
      if (token === generation && !cycleHadError && !disposed) {
        runtimeLastSyncAt = now();
        runtimeErrorKind = null;
        runtimeError = null;
        emit();
      }
      return result;
    };

    const nextCoordinator = createSyncTriggers({
      environment: env,
      mode: 'shared',
      flush,
      ...(requeueRecoverable ? { requeueRecoverable } : {}),
      pull,
      ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
      ...(options.writeDebounceMs !== undefined
        ? { writeDebounceMs: options.writeDebounceMs }
        : {}),
      onError: (error) => {
        if (token !== generation || disposed) return;
        recordRuntimeError(error);
      }
    });
    coordinator = nextCoordinator;
    if (typeof repository.subscribeLocalWrites === 'function') {
      try {
        unsubscribeLocalWrites =
          repository.subscribeLocalWrites(() => {
            if (token !== generation || disposed) return;
            coordinator?.notifyLocalWrite();
          }) ?? null;
      } catch {
        unsubscribeLocalWrites = null;
      }
    }
    nextCoordinator.start();
  }

  function reconcile(): void {
    if (disposed) return;
    const status = latestStatus;
    const scope = status.mode === 'shared' ? repository.getSharedScope() : null;
    if (status.mode !== 'shared' || !scope) {
      if (
        coordinator ||
        runtime ||
        environment ||
        activeScopeKey ||
        runtimeErrorKind ||
        runtimeError
      ) {
        disposeCoordinatorAndRuntime();
      }
      emit();
      return;
    }
    const key = scopeKey(scope);
    if (activeScopeKey !== key && attemptedScopeKey !== key) {
      if (coordinator || runtime || environment || activeScopeKey) {
        disposeCoordinatorAndRuntime();
      }
      attemptedScopeKey = key;
      activateShared(scope, key);
    }
    emit();
  }

  function handleStatus(status: AppSyncRepositoryStatus): void {
    if (disposed) return;
    latestStatus = status;
    reconcile();
  }

  unsubscribeStatus = repository.subscribeStatus(handleStatus);
  reconcile();

  return {
    get isActive(): boolean {
      return coordinator !== null;
    },

    get mode(): TriggerSyncMode {
      return latestStatus.mode;
    },

    getSnapshot: buildSnapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    refreshNow(): Promise<TriggerCycleResult | null> {
      if (disposed || !coordinator) return Promise.resolve(null);
      return coordinator.refreshNow();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (unsubscribeStatus) {
        try {
          unsubscribeStatus();
        } catch {
          // Already unsubscribed listeners are harmless.
        }
        unsubscribeStatus = null;
      }
      disposeCoordinatorAndRuntime();
      listeners.clear();
      lastSnapshot = emptySnapshot();
    }
  };
}

export const SHARED_SYNC_AUTH_ERROR_MESSAGE =
  'Sign in again to resume household sync. Your pantry and queued changes stay on this device.';

export interface SharedAuthRecoveryRepository {
  setSignedOutFailure(error?: {
    kind?: HouseholdSyncErrorKind;
    message?: string;
  }): unknown | Promise<unknown>;
}

export interface SharedAuthRecoveryOptions {
  repository: SharedAuthRecoveryRepository;
  auth: Pick<AuthSessionService, 'signIn'>;
  accountDid?: string | null;
  /** Clear the persisted auth DID marker before starting a fresh redirect. */
  clearSavedAuth?: () => void;
}

/**
 * Recover from a shared-mode auth error surfaced by the Settings connect
 * action: transition the active repository to signed-out (pausing shared
 * polling while keeping local data and Space config), clear the stale saved
 * auth marker, and start the full-page OAuth sign-in for the known household
 * account DID. Without a DID the repository still transitions to signed-out
 * and the error directs the user to the join flow for a fresh sign-in.
 */
export async function recoverSharedSyncAuth(
  options: SharedAuthRecoveryOptions
): Promise<void> {
  const accountDid =
    typeof options.accountDid === 'string' && options.accountDid.trim().length > 0
      ? options.accountDid.trim()
      : null;
  options.clearSavedAuth?.();
  await options.repository.setSignedOutFailure({
    kind: 'auth',
    message: SHARED_SYNC_AUTH_ERROR_MESSAGE
  });
  if (!accountDid) {
    throw new Error(
      'Sign in again from Join a household Space with an invite to resume household sync.'
    );
  }
  await options.auth.signIn(accountDid);
  throw new Error('Sign-in did not open the authorization page.');
}

export interface CreateAppSyncServiceOptions {
  triggers: Pick<AppSyncTriggers, 'getSnapshot' | 'subscribe' | 'refreshNow'>;
  connect?: () => void | Promise<void>;
}

/**
 * Wrap an app trigger controller as the `HouseholdSyncService` consumed by
 * Settings. `load` returns the merged status snapshot, `refresh` awaits
 * `refreshNow` then returns the fresh snapshot, and `subscribe` notifies the
 * section when background cycles/connectivity update status.
 */
export function createAppHouseholdSyncService(
  options: CreateAppSyncServiceOptions
): HouseholdSyncService {
  const service: HouseholdSyncService = {
    load: () => options.triggers.getSnapshot(),
    async refresh(): Promise<HouseholdSyncSnapshot> {
      await options.triggers.refreshNow();
      return options.triggers.getSnapshot();
    },
    subscribe(listener) {
      return options.triggers.subscribe(() => {
        listener();
      });
    }
  };
  if (options.connect) {
    service.connect = () => options.connect?.();
  }
  return service;
}
