import type { AuthSessionService } from '../atproto/oauth.ts';
import type { SpaceAgentLike, SpaceTransport } from '../atproto/transport.ts';
import { normalizeTransportError, type TransportError } from '../atproto/transport.ts';
import type { SyncScope } from './namespaces.ts';
import {
  createSingleFlight,
  type Outbox,
  type OutboxEntry,
  type SingleFlight
} from './outbox.ts';

/**
 * Why a flush stopped before draining every ready entry. A stopped flush is
 * never an error for the caller: all unacknowledged entries remain durable in
 * the outbox, and the next external flush trigger resumes from them.
 */
export type OutboxFlushStopReason =
  | 'signed-out'
  | 'auth'
  | 'transient'
  | 'rate-limit'
  | 'canceled';

export interface OutboxFlushResult {
  /** Entries acknowledged and removed from the outbox. */
  acked: number;
  /** Entries transitioned to failed/queued-for-retry by this flush. */
  failed: number;
  /** Null when the ready snapshot drained or only permanent failures remained. */
  stopped: OutboxFlushStopReason | null;
}

/** Derive the authenticated transport agent from the auth session boundary. */
export type OutboxAgentGetter = (
  auth: AuthSessionService
) => SpaceAgentLike | null | undefined | Promise<SpaceAgentLike | null | undefined>;

export interface OutboxFlusherOptions {
  scope: SyncScope;
  outbox: Outbox;
  transport: SpaceTransport;
  auth: AuthSessionService;
  /**
   * Optional adapter from the injected AuthSessionService to the transport's
   * agent shape. Defaults to wrapping the active DID plus `auth.fetch`.
   */
  getAgent?: OutboxAgentGetter;
}

export interface OutboxFlushOptions {
  /**
   * Reset failed recoverable entries' retry budget/backoff before draining, so
   * a re-auth, online, or manual-refresh trigger retries promptly instead of
   * waiting out the remaining backoff.
   */
  requeueRecoverable?: boolean;
}

export interface OutboxFlusher {
  /**
   * Flush ready outbox entries in deterministic enqueue order. Concurrent
   * calls share one active flush (SingleFlight); after `cancel()`, a new flush
   * waits for the canceled drain to settle and then starts a fresh drain under
   * the new cancellation version. Never schedules timers or background work;
   * the caller owns sync triggers.
   */
  flush(options?: OutboxFlushOptions): Promise<OutboxFlushResult>;
  /**
   * Reset failed recoverable entries to pending with a fresh retry budget and
   * return how many were requeued. Permanent failures stay permanently failed.
   */
  requeueRecoverable(): Promise<number>;
  /** Cancel the active flush (for sign-out), aborting the in-flight request. */
  cancel(): void;
  readonly isFlushing: boolean;
}

type RefreshOutcome =
  | { ok: true; agent: SpaceAgentLike }
  | { ok: false; error: Error; canceled: boolean };

function defaultAgentGetter(auth: AuthSessionService): SpaceAgentLike | null {
  const did = auth.activeDid;
  if (!did) return null;
  return {
    did,
    fetchHandler: (path, init) => auth.fetch(path, init)
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'Outbox flush failed';
}

function classifyError(error: unknown): TransportError {
  return normalizeTransportError(error);
}

/**
 * Foreground outbox flusher over the durable outbox, Space transport, and
 * OAuth session boundary. Construction is inert and never touches the network
 * or a timer.
 *
 * Failure policy:
 * - Signed-out/mismatched session: stop before attempting entries; entries
 *   stay pending untouched.
 * - Auth/expected session expiry: try `auth.refreshSession()` once, then retry
 *   the identical operation once. If refresh or the retry fails, or a later
 *   auth error occurs, mark the entry failed as recoverable and stop the
 *   drain; the entry stays in the outbox and never exhausts its retry budget.
 * - Transient and rate-limit errors: mark the entry failed as recoverable
 *   with bounded outbox backoff and stop the drain so offline/throttled runs
 *   do not burn attempts on the rest of the queue. The entry stays eligible
 *   after backoff and can be requeued immediately on online/manual/reauth.
 * - Permanent/conflict errors: mark the entry failed permanently with bounded
 *   outbox backoff (exhausted entries remain stored for inspection and stay
 *   permanently failed) and continue with later entries; never ack/drop
 *   silently and never hot-loop.
 * - `cancel()` aborts the in-flight transport signal and stops further work.
 *   The in-flight entry is marked failed as recoverable rather than acked.
 */
export function createOutboxFlusher(options: OutboxFlusherOptions): OutboxFlusher {
  const { scope, outbox, transport, auth } = options;
  const getAgent = options.getAgent ?? defaultAgentGetter;
  const flight: SingleFlight = createSingleFlight();

  let cancelVersion = 0;
  let activeController: AbortController | null = null;
  let activeFlush: { version: number; promise: Promise<OutboxFlushResult> } | null = null;

  async function resolveAgent(): Promise<SpaceAgentLike | null> {
    try {
      const agent = await getAgent(auth);
      if (!agent) return null;
      if (agent.did !== scope.accountDid) return null;
      return agent;
    } catch {
      return null;
    }
  }

  async function send(
    agent: SpaceAgentLike,
    entry: OutboxEntry,
    signal: AbortSignal
  ): Promise<void> {
    if (entry.operation === 'put') {
      await transport.putRecord(agent, scope.spaceUri, {
        collection: entry.collection,
        recordKey: entry.recordKey,
        record: entry.record,
        signal
      });
      return;
    }
    await transport.deleteRecord(agent, scope.spaceUri, {
      collection: entry.collection,
      recordKey: entry.recordKey,
      signal
    });
  }

  async function refresh(version: number): Promise<RefreshOutcome> {
    if (cancelVersion !== version) {
      return { ok: false, error: new Error('Outbox flush canceled'), canceled: true };
    }
    try {
      const profile = await auth.refreshSession();
      if (cancelVersion !== version) {
        return { ok: false, error: new Error('Outbox flush canceled'), canceled: true };
      }
      if (!profile || profile.did !== scope.accountDid) {
        return {
          ok: false,
          error: new Error('Session refresh did not restore the signed-in account'),
          canceled: false
        };
      }
      const agent = await resolveAgent();
      if (cancelVersion !== version) {
        return { ok: false, error: new Error('Outbox flush canceled'), canceled: true };
      }
      if (!agent) {
        return {
          ok: false,
          error: new Error('Session refresh did not provide an authenticated agent'),
          canceled: false
        };
      }
      return { ok: true, agent };
    } catch (error) {
      if (cancelVersion !== version) {
        return { ok: false, error: new Error('Outbox flush canceled'), canceled: true };
      }
      return { ok: false, error: error instanceof Error ? error : new Error(errorMessage(error)), canceled: false };
    }
  }

  function markCanceled(entryId: string): Promise<OutboxEntry> {
    return outbox.markFailed(scope, entryId, new Error('Outbox flush canceled'), undefined, {
      recoverable: true
    });
  }

  async function drain(
    version: number,
    options: OutboxFlushOptions
  ): Promise<OutboxFlushResult> {
    const result: OutboxFlushResult = { acked: 0, failed: 0, stopped: null };

    if (cancelVersion !== version) {
      result.stopped = 'canceled';
      return result;
    }
    if (auth.activeDid !== scope.accountDid) {
      result.stopped = 'signed-out';
      return result;
    }
    if (options.requeueRecoverable) {
      await outbox.requeueRecoverable(scope);
    }

    const ready = await outbox.listReady(scope);

    for (const candidate of ready) {
      if (cancelVersion !== version) {
        result.stopped = 'canceled';
        break;
      }
      if (auth.activeDid !== scope.accountDid) {
        result.stopped = 'signed-out';
        break;
      }
      const agent = await resolveAgent();
      if (cancelVersion !== version) {
        result.stopped = 'canceled';
        break;
      }
      if (!agent) {
        result.stopped = 'signed-out';
        break;
      }

      let entry: OutboxEntry;
      try {
        entry = await outbox.markInFlight(scope, candidate.id);
      } catch {
        // Another actor acked or changed the entry after the snapshot.
        continue;
      }
      if (cancelVersion !== version) {
        await markCanceled(entry.id);
        result.failed += 1;
        result.stopped = 'canceled';
        break;
      }

      const controller = new AbortController();
      activeController = controller;
      try {
        if (cancelVersion !== version || controller.signal.aborted) {
          await markCanceled(entry.id);
          result.failed += 1;
          result.stopped = 'canceled';
          break;
        }

        let failure: TransportError | null = null;
        try {
          await send(agent, entry, controller.signal);
        } catch (error) {
          failure = classifyError(error);
        }

        if (!failure) {
          if (cancelVersion !== version || controller.signal.aborted) {
            await markCanceled(entry.id);
            result.failed += 1;
            result.stopped = 'canceled';
            break;
          }
          await outbox.ack(scope, entry.id);
          result.acked += 1;
          continue;
        }

        if (failure.kind === 'auth') {
          if (cancelVersion !== version) {
            await markCanceled(entry.id);
            result.failed += 1;
            result.stopped = 'canceled';
            break;
          }
          const refreshed = await refresh(version);
          if (!refreshed.ok) {
            const detail = new Error(`${failure.message} (${refreshed.error.message})`, {
              cause: refreshed.error
            });
            await outbox.markFailed(scope, entry.id, detail, undefined, { recoverable: true });
            result.failed += 1;
            result.stopped = refreshed.canceled ? 'canceled' : 'auth';
            break;
          }
          if (cancelVersion !== version || controller.signal.aborted) {
            await markCanceled(entry.id);
            result.failed += 1;
            result.stopped = 'canceled';
            break;
          }

          failure = null;
          try {
            await send(refreshed.agent, entry, controller.signal);
          } catch (retryError) {
            failure = classifyError(retryError);
          }
          if (!failure) {
            if (cancelVersion !== version || controller.signal.aborted) {
              await markCanceled(entry.id);
              result.failed += 1;
              result.stopped = 'canceled';
              break;
            }
            await outbox.ack(scope, entry.id);
            result.acked += 1;
            continue;
          }
        }

        const recoverable =
          failure.kind === 'auth' ||
          failure.kind === 'transient' ||
          failure.kind === 'rate-limit';
        await outbox.markFailed(scope, entry.id, failure, undefined, { recoverable });
        result.failed += 1;

        if (cancelVersion !== version) {
          result.stopped = 'canceled';
          break;
        }
        if (failure.kind === 'auth') {
          result.stopped = 'auth';
          break;
        }
        if (failure.kind === 'transient' || failure.kind === 'rate-limit') {
          result.stopped = failure.kind;
          break;
        }
        // Permanent/conflict failure: entry stays failed for bounded retry;
        // continue with later entries instead of spinning on this one.
      } finally {
        if (activeController === controller) activeController = null;
      }
    }

    return result;
  }

  function flush(options: OutboxFlushOptions = {}): Promise<OutboxFlushResult> {
    const version = cancelVersion;
    if (activeFlush) {
      if (activeFlush.version === version) return activeFlush.promise;
      // A canceled drain is still settling. Wait for it to release the
      // single-flight slot, then start or join a drain for this version.
      return activeFlush.promise.then(
        () => flush(options),
        () => flush(options)
      );
    }
    const promise = flight.run(() => drain(version, options));
    const tracked = promise.finally(() => {
      if (activeFlush?.promise === tracked) activeFlush = null;
    });
    activeFlush = { version, promise: tracked };
    return tracked;
  }

  async function requeueRecoverable(): Promise<number> {
    const requeued = await outbox.requeueRecoverable(scope);
    return requeued.length;
  }

  return {
    get isFlushing(): boolean {
      return flight.isActive;
    },

    flush,

    requeueRecoverable,

    cancel(): void {
      cancelVersion += 1;
      activeController?.abort(new Error('Outbox flush canceled'));
    }
  };
}
