import { createSingleFlight, type SingleFlight } from './outbox.ts';

/**
 * Shared-sync mode as observed by the trigger coordinator:
 * - `shared`: signed in with an active household Space; polling is allowed.
 * - `local-only`: shared sync is off; never poll.
 * - `signed-out`: no active session; never poll.
 */
export type TriggerSyncMode = 'shared' | 'local-only' | 'signed-out';

/** Why a sync cycle ran. */
export type TriggerReason =
  | 'launch'
  | 'foreground'
  | 'online'
  | 'interval'
  | 'manual'
  | 'mode'
  | 'write';

export type TriggerPhase = 'flush' | 'pull';

/** Flush pending outbox writes (e.g. `OutboxFlusher.flush`). */
export type TriggerFlush = (reason: TriggerReason) => unknown | Promise<unknown>;

/** Pull remote records (e.g. `pullSharedPantry` wrapped with its options). */
export type TriggerPull = () => unknown | Promise<unknown>;

/**
 * Injected foreground environment. The coordinator never reads DOM globals or
 * schedules real timers on its own, so tests can supply fake timers/events and
 * the app wiring layer (4.2.3) adapts the browser page APIs here.
 */
export interface TriggerEnvironment {
  isOnline(): boolean;
  isVisible(): boolean;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Subscribe to the browser `online` event; returns an unsubscribe function. */
  onOnline(listener: () => void): () => void;
  /** Subscribe to the browser `offline` event; returns an unsubscribe function. */
  onOffline(listener: () => void): () => void;
  /** Subscribe to the browser `visibilitychange` event; returns an unsubscribe function. */
  onVisibilityChange(listener: () => void): () => void;
}

export interface TriggerOptions {
  environment: TriggerEnvironment;
  /** Initial sync mode; defaults to `signed-out` so construction is inert. */
  mode?: TriggerSyncMode;
  /** Flush pending local writes before pulling; defaults to a no-op. */
  flush?: TriggerFlush;
  /**
   * Reset recoverable failed outbox entries before flushing on recovery or
   * explicit triggers (launch, foreground, online, mode, manual), never the
   * gentle interval poll or a write-triggered flush. Wire to
   * `OutboxFlusher.requeueRecoverable` or pass `{ requeueRecoverable: true }`
   * to `OutboxFlusher.flush` in the adapter.
   */
  requeueRecoverable?: () => unknown | Promise<unknown>;
  /** Pull remote changes; defaults to a no-op. */
  pull?: TriggerPull;
  /** Foreground polling interval in ms; defaults to 45 s (proposal: 30–60 s). */
  intervalMs?: number;
  /** Trailing debounce for write-triggered cycles in ms; defaults to 250 ms. */
  writeDebounceMs?: number;
  /** Called with a phase error after it is captured in the cycle result. */
  onError?: (error: unknown, phase: TriggerPhase) => void;
}

export type TriggerPhaseResult =
  | { ok: true; value: unknown }
  | { ok: false; error: unknown };

export interface TriggerCycleResult {
  reason: TriggerReason;
  flush: TriggerPhaseResult | null;
  pull: TriggerPhaseResult | null;
}

export interface SyncTriggers {
  /** True while a flush/pull cycle is in flight. */
  readonly isRunning: boolean;
  /** True after `start()` until `dispose()`. */
  readonly isStarted: boolean;
  /** True when started and mode is shared, the page is visible, and online. */
  readonly isEligible: boolean;
  readonly intervalMs: number;
  readonly mode: TriggerSyncMode;
  /**
   * Begin listening for foreground/visibility/online events and run the launch
   * cycle when eligible. Idempotent; a disposed coordinator cannot restart.
   */
  start(): void;
  /** Update signed-in/shared eligibility; pauses or resumes immediately. */
  setMode(mode: TriggerSyncMode): void;
  /**
   * Manual pull-to-refresh hook. Runs one eligible cycle, sharing an in-flight
   * cycle instead of starting another; resolves `null` when paused or disposed.
   */
  refreshNow(): Promise<TriggerCycleResult | null>;
  /**
   * Notify that a local shared write durably queued outbox work. Schedules one
   * trailing-debounced cycle when started and eligible; repeated calls within
   * the debounce interval coalesce. A write while a cycle is in flight queues one
   * follow-up cycle after it settles. Ignored while paused or disposed.
   */
  notifyLocalWrite(): void;
  /** Remove listeners, cancel any timer, and ignore further triggers. */
  dispose(): void;
}

export const DEFAULT_TRIGGER_INTERVAL_MS = 45_000;
export const DEFAULT_WRITE_DEBOUNCE_MS = 250;

const MODES: readonly TriggerSyncMode[] = ['shared', 'local-only', 'signed-out'];

function assertMode(mode: unknown): asserts mode is TriggerSyncMode {
  if (!MODES.includes(mode as TriggerSyncMode)) {
    throw new Error(`Invalid trigger sync mode: ${String(mode)}`);
  }
}

function assertInterval(intervalMs: unknown): asserts intervalMs is number {
  if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`Invalid trigger interval: ${String(intervalMs)}`);
  }
}

function assertDebounce(writeDebounceMs: unknown): asserts writeDebounceMs is number {
  if (
    typeof writeDebounceMs !== 'number' ||
    !Number.isFinite(writeDebounceMs) ||
    writeDebounceMs <= 0
  ) {
    throw new Error(`Invalid trigger write debounce: ${String(writeDebounceMs)}`);
  }
}

/**
 * Foreground-only polling coordinator for shared pantry sync.
 *
 * Construction is inert: nothing runs or listens until `start()`. While
 * started and eligible (`mode === 'shared'`, visible, online) it runs a cycle
 * on launch, foreground/visibility changes to visible, the `online` event, a
 * gentle foreground timer (`intervalMs`, default 45 s), `refreshNow()`, and a
 * trailing-debounced `notifyLocalWrite()` (`writeDebounceMs`, default 250 ms)
 * so local shared writes flush promptly instead of waiting for the next poll.
 * It pauses immediately and cancels all timers when hidden, offline, local-only,
 * or signed out, resuming with a cycle when eligibility returns.
 *
 * Each cycle flushes pending writes and then pulls remote changes, re-checking
 * eligibility between phases so a pause mid-cycle skips the pull (`pull: null`).
 * Concurrent triggers share one in-flight cycle (single-flight); if eligibility
 * was paused and then returns while a cycle is still in flight, one follow-up
 * cycle runs after it settles. The next timer is armed only after the cycle
 * settles. Phase failures are captured in the cycle result and reported to
 * `onError`; event and timer callbacks never reject. There is no background
 * sync, realtime socket, push registration, or server component here.
 */
export function createSyncTriggers(options: TriggerOptions): SyncTriggers {
  const { environment, flush, requeueRecoverable, pull, onError } = options;
  const intervalMs = options.intervalMs ?? DEFAULT_TRIGGER_INTERVAL_MS;
  assertInterval(intervalMs);
  const writeDebounceMs = options.writeDebounceMs ?? DEFAULT_WRITE_DEBOUNCE_MS;
  assertDebounce(writeDebounceMs);
  let mode: TriggerSyncMode = options.mode ?? 'signed-out';
  assertMode(mode);

  let started = false;
  let disposed = false;
  let timer: { handle: unknown } | null = null;
  let writeTimer: { handle: unknown } | null = null;
  let unsubscribers: Array<() => void> = [];
  /** Set when eligibility is lost while a cycle is in flight. */
  let cyclePaused = false;
  /** Trigger waiting for the in-flight cycle to settle after a pause/resume. */
  let queuedReason: TriggerReason | null = null;
  const flight: SingleFlight = createSingleFlight();

  function isEligible(): boolean {
    return mode === 'shared' && environment.isVisible() && environment.isOnline();
  }

  function clearTimer(): void {
    if (!timer) return;
    const active = timer;
    timer = null;
    environment.clearTimeout(active.handle);
  }

  function scheduleTimer(): void {
    clearTimer();
    if (disposed || !started || !isEligible()) return;
    const entry = { handle: undefined as unknown };
    timer = entry;
    entry.handle = environment.setTimeout(() => {
      if (timer !== entry) return;
      timer = null;
      void run('interval');
    }, intervalMs);
    // If the injected timer fired synchronously or was replaced, do not keep
    // a stale reference around.
    if (timer === entry && entry.handle === undefined) {
      timer = null;
    }
  }

  function clearWriteTimer(): void {
    if (!writeTimer) return;
    const active = writeTimer;
    writeTimer = null;
    environment.clearTimeout(active.handle);
  }

  function scheduleWriteTimer(): void {
    clearWriteTimer();
    if (disposed || !started || !isEligible()) return;
    const entry = { handle: undefined as unknown };
    writeTimer = entry;
    entry.handle = environment.setTimeout(() => {
      if (writeTimer !== entry) return;
      writeTimer = null;
      void run('write');
    }, writeDebounceMs);
    if (writeTimer === entry && entry.handle === undefined) {
      writeTimer = null;
    }
  }

  function reportError(error: unknown, phase: TriggerPhase): void {
    if (!onError) return;
    try {
      onError(error, phase);
    } catch {
      // A failing error observer must not break scheduling or event handlers.
    }
  }

  async function runPhase(
    phase: TriggerPhase,
    task: (() => unknown | Promise<unknown>) | undefined
  ): Promise<TriggerPhaseResult | null> {
    if (!task) return null;
    try {
      const value = await task();
      return { ok: true, value };
    } catch (error) {
      reportError(error, phase);
      return { ok: false, error };
    }
  }

  function runFlush(reason: TriggerReason): Promise<TriggerPhaseResult | null> {
    const shouldRequeue =
      reason !== 'interval' && reason !== 'write' && requeueRecoverable !== undefined;
    if (!flush && !shouldRequeue) return Promise.resolve(null);
    return runPhase('flush', async () => {
      if (shouldRequeue) await requeueRecoverable?.();
      return flush ? await flush(reason) : undefined;
    });
  }

  function run(reason: TriggerReason): Promise<TriggerCycleResult | null> {
    if (disposed || !started || !isEligible()) return Promise.resolve(null);
    if (
      flight.isActive &&
      (cyclePaused || reason === 'write') &&
      (queuedReason === null || reason !== 'write')
    ) {
      queuedReason = reason;
    }
    const promise = flight.run(async (): Promise<TriggerCycleResult | null> => {
      if (disposed || !started || !isEligible()) return null;
      clearTimer();
      clearWriteTimer();
      cyclePaused = false;
      const result: TriggerCycleResult = {
        reason,
        flush: await runFlush(reason),
        pull: null
      };
      if (!disposed && started && isEligible()) {
        result.pull = await runPhase('pull', pull);
      }
      if (!disposed && started && isEligible()) scheduleTimer();
      return result;
    });
    void promise.then(() => {
      if (disposed || !started || queuedReason === null) {
        queuedReason = null;
        return;
      }
      const nextReason = queuedReason;
      queuedReason = null;
      if (isEligible()) void run(nextReason);
    });
    return promise;
  }

  function pauseForIneligibility(): void {
    if (flight.isActive) cyclePaused = true;
    clearTimer();
    clearWriteTimer();
  }

  function handleOnline(): void {
    if (disposed) return;
    if (isEligible()) void run('online');
    else pauseForIneligibility();
  }

  function handleOffline(): void {
    if (disposed) return;
    if (flight.isActive) cyclePaused = true;
    clearTimer();
    clearWriteTimer();
  }

  function handleVisibilityChange(): void {
    if (disposed) return;
    if (isEligible()) void run('foreground');
    else pauseForIneligibility();
  }

  return {
    get isRunning(): boolean {
      return flight.isActive;
    },
    get isStarted(): boolean {
      return started && !disposed;
    },
    get isEligible(): boolean {
      return started && !disposed && isEligible();
    },
    get intervalMs(): number {
      return intervalMs;
    },
    get mode(): TriggerSyncMode {
      return mode;
    },

    start(): void {
      if (started || disposed) return;
      started = true;
      unsubscribers = [
        environment.onOnline(handleOnline),
        environment.onOffline(handleOffline),
        environment.onVisibilityChange(handleVisibilityChange)
      ];
      if (isEligible()) void run('launch');
      else clearTimer();
    },

    setMode(nextMode: TriggerSyncMode): void {
      assertMode(nextMode);
      if (disposed || nextMode === mode) return;
      mode = nextMode;
      if (!started) return;
      if (!isEligible()) {
        pauseForIneligibility();
        return;
      }
      void run('mode');
    },

    refreshNow(): Promise<TriggerCycleResult | null> {
      return run('manual');
    },

    notifyLocalWrite(): void {
      if (disposed || !started || !isEligible()) return;
      scheduleWriteTimer();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      started = false;
      cyclePaused = false;
      queuedReason = null;
      clearTimer();
      clearWriteTimer();
      const subscriptions = unsubscribers;
      unsubscribers = [];
      for (const unsubscribe of subscriptions) {
        try {
          unsubscribe();
        } catch {
          // Already-removed listeners are harmless.
        }
      }
    }
  };
}
