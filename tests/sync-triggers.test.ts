import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createSyncTriggers,
  DEFAULT_TRIGGER_INTERVAL_MS,
  DEFAULT_WRITE_DEBOUNCE_MS,
  type SyncTriggers,
  type TriggerCycleResult,
  type TriggerEnvironment,
  type TriggerOptions,
  type TriggerReason,
  type TriggerSyncMode
} from '../src/lib/sync/triggers.ts';

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type FakeListener = () => void;

/** Deterministic timer + event environment; no Node/global timers involved. */
class FakeEnvironment implements TriggerEnvironment {
  online = true;
  visible = true;
  now = 0;
  private nextTimerId = 1;
  private timers = new Map<number, { callback: () => void; due: number }>();
  private listeners = new Map<'online' | 'offline' | 'visibility', Set<FakeListener>>([
    ['online', new Set()],
    ['offline', new Set()],
    ['visibility', new Set()]
  ]);
  addCalls = 0;
  removeCalls = 0;

  isOnline(): boolean {
    return this.online;
  }

  isVisible(): boolean {
    return this.visible;
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextTimerId;
    this.nextTimerId += 1;
    this.timers.set(id, { callback, due: this.now + delayMs });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  onOnline(listener: FakeListener): () => void {
    return this.subscribe('online', listener);
  }

  onOffline(listener: FakeListener): () => void {
    return this.subscribe('offline', listener);
  }

  onVisibilityChange(listener: FakeListener): () => void {
    return this.subscribe('visibility', listener);
  }

  get timerCount(): number {
    return this.timers.size;
  }

  get listenerCount(): number {
    return [...this.listeners.values()].reduce((count, set) => count + set.size, 0);
  }

  nextDue(): number | null {
    let due: number | null = null;
    for (const timer of this.timers.values()) {
      if (due === null || timer.due < due) due = timer.due;
    }
    return due;
  }

  goOffline(): void {
    this.online = false;
    this.emit('offline');
  }

  goOnline(): void {
    this.online = true;
    this.emit('online');
  }

  hide(): void {
    this.visible = false;
    this.emit('visibility');
  }

  show(): void {
    this.visible = true;
    this.emit('visibility');
  }

  emit(kind: 'online' | 'offline' | 'visibility'): void {
    for (const listener of [...this.listeners.get(kind)!]) listener();
  }

  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextDue = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && timer.due < nextDue) {
          nextDue = timer.due;
          nextId = id;
        }
      }
      if (nextId === null) {
        this.now = target;
        return;
      }
      this.now = nextDue;
      const timer = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      timer.callback();
      await settle();
    }
  }

  private subscribe(kind: 'online' | 'offline' | 'visibility', listener: FakeListener): () => void {
    this.addCalls += 1;
    const set = this.listeners.get(kind)!;
    set.add(listener);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this.removeCalls += 1;
      set.delete(listener);
    };
  }
}

interface HarnessOptions extends Partial<Omit<TriggerOptions, 'environment'>> {
  env?: FakeEnvironment;
  flushImpl?: () => unknown | Promise<unknown>;
  pullImpl?: () => unknown | Promise<unknown>;
}

function harness(options: HarnessOptions = {}) {
  const env = options.env ?? new FakeEnvironment();
  const calls: string[] = [];
  const flushReasons: TriggerReason[] = [];
  const errors: Array<{ error: unknown; phase: string }> = [];
  const flush =
    options.flush ??
    ((reason: TriggerReason) => {
      flushReasons.push(reason);
      calls.push('flush');
      return options.flushImpl ? options.flushImpl() : 'flushed';
    });
  const pull =
    options.pull ??
    (() => {
      calls.push('pull');
      return options.pullImpl ? options.pullImpl() : 'pulled';
    });
  const triggers = createSyncTriggers({
    environment: env,
    mode: options.mode ?? 'shared',
    flush,
    pull,
    ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
    ...(options.writeDebounceMs !== undefined
      ? { writeDebounceMs: options.writeDebounceMs }
      : {}),
    onError: (error, phase) => {
      errors.push({ error, phase });
      options.onError?.(error, phase);
    }
  });
  return { env, calls, flushReasons, errors, triggers };
}

test('construction is inert and default mode is paused signed-out', async () => {
  const env = new FakeEnvironment();
  const calls: string[] = [];
  const triggers = createSyncTriggers({
    environment: env,
    flush: () => calls.push('flush'),
    pull: () => calls.push('pull')
  });
  assert.equal(triggers.mode, 'signed-out');
  assert.equal(triggers.isStarted, false);
  assert.equal(triggers.isEligible, false);
  assert.equal(triggers.intervalMs, DEFAULT_TRIGGER_INTERVAL_MS);
  assert.equal(DEFAULT_TRIGGER_INTERVAL_MS, 45_000);
  assert.equal(DEFAULT_WRITE_DEBOUNCE_MS, 250);
  assert.equal(env.listenerCount, 0);
  assert.equal(env.timerCount, 0);
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(await triggers.refreshNow(), null);
  assert.deepEqual(calls, []);
});

test('launch runs flush then pull once and arms the interval timer', async () => {
  const { env, calls, triggers } = harness({ intervalMs: 1000 });
  triggers.start();
  await settle();
  assert.deepEqual(calls, ['flush', 'pull']);
  assert.equal(triggers.isRunning, false);
  assert.equal(triggers.isStarted, true);
  assert.equal(triggers.isEligible, true);
  assert.equal(env.listenerCount, 3);
  assert.equal(env.addCalls, 3);
  assert.equal(env.timerCount, 1);
  assert.equal(env.nextDue(), 1000);
});

test('start is idempotent and does not duplicate listeners or cycles', async () => {
  const { env, calls, triggers } = harness();
  triggers.start();
  triggers.start();
  await settle();
  assert.deepEqual(calls, ['flush', 'pull']);
  assert.equal(env.addCalls, 3);
  assert.equal(env.listenerCount, 3);
  assert.equal(env.timerCount, 1);
});

test('foreground/visibilitychange to visible runs a cycle; hidden cancels the timer', async () => {
  const { env, calls, triggers } = harness({ intervalMs: 1000 });
  triggers.start();
  await settle();
  assert.deepEqual(calls, ['flush', 'pull']);

  env.hide();
  await settle();
  assert.deepEqual(calls, ['flush', 'pull']);
  assert.equal(triggers.isEligible, false);
  assert.equal(env.timerCount, 0);
  await env.advance(5000);
  assert.deepEqual(calls, ['flush', 'pull']);

  env.show();
  await settle();
  assert.deepEqual(calls, ['flush', 'pull', 'flush', 'pull']);
  assert.equal(triggers.isEligible, true);
  assert.equal(env.timerCount, 1);
  assert.equal(env.nextDue(), env.now + 1000);
});

test('online event resumes polling and offline cancels the timer', async () => {
  const { env, calls, triggers } = harness({ intervalMs: 1000 });
  triggers.start();
  await settle();

  env.goOffline();
  await settle();
  assert.equal(triggers.isEligible, false);
  assert.equal(env.timerCount, 0);
  await env.advance(5000);
  assert.deepEqual(calls, ['flush', 'pull']);

  env.goOnline();
  await settle();
  assert.deepEqual(calls, ['flush', 'pull', 'flush', 'pull']);
  assert.equal(triggers.isEligible, true);
  assert.equal(env.timerCount, 1);
  assert.equal(env.nextDue(), env.now + 1000);
});

test('interval fires repeatedly only while visible, online, and shared', async () => {
  const { env, calls, triggers } = harness({ intervalMs: 1000 });
  triggers.start();
  await settle();
  assert.deepEqual(calls, ['flush', 'pull']);

  await env.advance(999);
  assert.deepEqual(calls, ['flush', 'pull']);
  await env.advance(1);
  assert.deepEqual(calls, ['flush', 'pull', 'flush', 'pull']);
  await env.advance(2000);
  assert.equal(calls.filter((call) => call === 'flush').length, 4);
  assert.equal(calls.filter((call) => call === 'pull').length, 4);
});

test('default interval is a gentle 45 seconds', async () => {
  const { env, calls, triggers } = harness();
  triggers.start();
  await settle();
  assert.equal(triggers.intervalMs, 45_000);
  assert.equal(env.nextDue(), 45_000);
  await env.advance(44_999);
  assert.deepEqual(calls, ['flush', 'pull']);
  await env.advance(1);
  assert.deepEqual(calls, ['flush', 'pull', 'flush', 'pull']);
  assert.equal(env.nextDue(), 90_000);
});

test('no timers or cycles while local-only, signed-out, offline, or hidden', async () => {
  for (const mode of ['local-only', 'signed-out'] as TriggerSyncMode[]) {
    const { env, calls, triggers } = harness({ mode });
    triggers.start();
    await settle();
    assert.deepEqual(calls, []);
    assert.equal(env.timerCount, 0, `${mode} must not schedule timers`);
    assert.equal(triggers.isEligible, false);
    await env.advance(120_000);
    assert.deepEqual(calls, []);
    assert.equal(await triggers.refreshNow(), null);
    assert.deepEqual(calls, []);
    triggers.dispose();
  }

  for (const state of ['hidden', 'offline'] as const) {
    const env = new FakeEnvironment();
    if (state === 'hidden') env.visible = false;
    else env.online = false;
    const { calls, triggers } = harness({ env });
    triggers.start();
    await settle();
    assert.deepEqual(calls, []);
    assert.equal(env.timerCount, 0, `${state} must not schedule timers`);
    assert.equal(triggers.isEligible, false);
    await env.advance(120_000);
    assert.deepEqual(calls, []);
    assert.equal(await triggers.refreshNow(), null);
    assert.deepEqual(calls, []);
    triggers.dispose();
  }
});

test('reactive pause and resume through mode changes', async () => {
  const { env, calls, triggers } = harness({ intervalMs: 1000, mode: 'local-only' });
  triggers.start();
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(env.timerCount, 0);

  triggers.setMode('shared');
  await settle();
  assert.deepEqual(calls, ['flush', 'pull']);
  assert.equal(triggers.isEligible, true);
  assert.equal(env.timerCount, 1);

  triggers.setMode('signed-out');
  await settle();
  assert.equal(triggers.isEligible, false);
  assert.equal(env.timerCount, 0);
  await env.advance(5000);
  assert.deepEqual(calls, ['flush', 'pull']);

  triggers.setMode('shared');
  await settle();
  assert.deepEqual(calls, ['flush', 'pull', 'flush', 'pull']);
  assert.equal(env.timerCount, 1);

  triggers.setMode('local-only');
  await settle();
  assert.equal(env.timerCount, 0);
  await env.advance(5000);
  assert.deepEqual(calls, ['flush', 'pull', 'flush', 'pull']);

  // Repeating the same mode is a no-op.
  triggers.setMode('local-only');
  await settle();
  assert.deepEqual(calls, ['flush', 'pull', 'flush', 'pull']);
});

test('manual refreshNow runs a cycle and resets the foreground timer', async () => {
  const { env, calls, triggers } = harness({ intervalMs: 1000 });
  triggers.start();
  await settle();
  await env.advance(600);
  const before = env.now;
  const result = await triggers.refreshNow();
  assert.equal(result?.reason, 'manual');
  assert.deepEqual(calls, ['flush', 'pull', 'flush', 'pull']);
  assert.equal(env.nextDue(), before + 1000);
});

test('refreshNow returns null when paused or after dispose', async () => {
  const { env, calls, triggers } = harness({ intervalMs: 1000 });
  triggers.start();
  await settle();
  env.hide();
  assert.equal(await triggers.refreshNow(), null);
  env.show();
  await settle();
  const countAfterShow = calls.length;

  triggers.dispose();
  assert.equal(await triggers.refreshNow(), null);
  assert.equal(calls.length, countAfterShow);
});

test('overlapping triggers share one single-flight cycle', async () => {
  const env = new FakeEnvironment();
  const flushGate = deferred();
  let flushCalls = 0;
  let pullCalls = 0;
  const triggers = createSyncTriggers({
    environment: env,
    mode: 'shared',
    intervalMs: 1000,
    flush: async () => {
      flushCalls += 1;
      await flushGate.promise;
      return 'flushed';
    },
    pull: () => {
      pullCalls += 1;
      return 'pulled';
    }
  });

  triggers.start();
  await settle();
  assert.equal(triggers.isRunning, true);
  assert.equal(flushCalls, 1);
  assert.equal(pullCalls, 0);
  assert.equal(env.timerCount, 0, 'timer waits for the in-flight cycle to settle');

  env.emit('online');
  env.emit('visibility');
  const first = triggers.refreshNow();
  const second = triggers.refreshNow();
  assert.equal(first, second, 'overlapping manual calls share the in-flight promise');
  assert.equal(flushCalls, 1);
  assert.equal(pullCalls, 0);
  assert.equal(env.timerCount, 0);

  flushGate.resolve();
  const result: TriggerCycleResult | null = await first;
  assert.equal(result?.reason, 'launch');
  assert.equal(result?.flush?.ok, true);
  assert.equal(result?.pull?.ok, true);
  assert.equal(flushCalls, 1);
  assert.equal(pullCalls, 1);
  assert.equal(triggers.isRunning, false);
  assert.equal(env.timerCount, 1);
  assert.equal(env.nextDue(), env.now + 1000);
});

test('a deferred pull keeps subsequent triggers coalesced', async () => {
  const env = new FakeEnvironment();
  const pullGate = deferred();
  let flushCalls = 0;
  let pullCalls = 0;
  const triggers = createSyncTriggers({
    environment: env,
    mode: 'shared',
    intervalMs: 1000,
    flush: () => {
      flushCalls += 1;
    },
    pull: async () => {
      pullCalls += 1;
      await pullGate.promise;
    }
  });
  triggers.start();
  await settle();
  assert.equal(flushCalls, 1);
  assert.equal(pullCalls, 1);
  env.emit('online');
  triggers.refreshNow();
  await settle();
  assert.equal(flushCalls, 1);
  assert.equal(pullCalls, 1);
  pullGate.resolve();
  await settle();
  assert.equal(env.timerCount, 1);
});

test('pausing mid-cycle during flush skips pull for signed-out, local-only, hidden, and offline', async () => {
  for (const pause of ['signed-out', 'local-only', 'hidden', 'offline'] as const) {
    const env = new FakeEnvironment();
    const flushGate = deferred();
    const calls: string[] = [];
    const triggers = createSyncTriggers({
      environment: env,
      mode: 'shared',
      intervalMs: 1000,
      flush: async () => {
        calls.push('flush');
        await flushGate.promise;
      },
      pull: () => {
        calls.push('pull');
      }
    });
    triggers.start();
    await settle();
    assert.deepEqual(calls, ['flush']);
    assert.equal(triggers.isRunning, true);

    if (pause === 'hidden') env.hide();
    else if (pause === 'offline') env.goOffline();
    else triggers.setMode(pause);
    assert.equal(triggers.isEligible, false);

    flushGate.resolve();
    const result = await triggers.refreshNow();
    await settle();
    assert.equal(result, null, `${pause}: refreshNow is paused`);
    assert.deepEqual(calls, ['flush'], `${pause}: pull must not run after the pause`);
    assert.equal(env.timerCount, 0, `${pause}: no timer while paused`);
    assert.equal(triggers.isRunning, false);

    // The in-flight launch cycle itself also resolves without a pull.
    await env.advance(5000);
    assert.deepEqual(calls, ['flush']);
    triggers.dispose();
  }
});

test('cycle paused during flush resolves with pull:null and does not arm a timer', async () => {
  const env = new FakeEnvironment();
  const flushGate = deferred();
  let flushCalls = 0;
  let pullCalls = 0;
  const triggers = createSyncTriggers({
    environment: env,
    mode: 'shared',
    intervalMs: 1000,
    flush: async () => {
      flushCalls += 1;
      await flushGate.promise;
    },
    pull: () => {
      pullCalls += 1;
    }
  });
  triggers.start();
  await settle();
  const cycle = triggers.refreshNow();
  triggers.setMode('signed-out');
  flushGate.resolve();
  const result = await cycle;
  await settle();
  assert.equal(result?.flush?.ok, true);
  assert.equal(result?.pull, null);
  assert.equal(flushCalls, 1);
  assert.equal(pullCalls, 0);
  assert.equal(triggers.isRunning, false);
  assert.equal(env.timerCount, 0);
});

test('foreground or setMode(shared) returning during a paused in-flight cycle runs a follow-up cycle', async () => {
  for (const resume of ['foreground', 'mode'] as const) {
    const env = new FakeEnvironment();
    const pullGate = deferred();
    let flushCalls = 0;
    let pullCalls = 0;
    const triggers = createSyncTriggers({
      environment: env,
      mode: 'shared',
      intervalMs: 1000,
      flush: () => {
        flushCalls += 1;
      },
      pull: async () => {
        pullCalls += 1;
        if (pullCalls === 1) await pullGate.promise;
      }
    });
    triggers.start();
    await settle();
    assert.equal(flushCalls, 1);
    assert.equal(pullCalls, 1);

    if (resume === 'foreground') {
      env.hide();
      env.show();
    } else {
      triggers.setMode('signed-out');
      triggers.setMode('shared');
    }
    assert.equal(flushCalls, 1, 'overlapping trigger is coalesced into the in-flight cycle');

    pullGate.resolve();
    await settle();
    await settle();
    assert.equal(flushCalls, 2, `${resume}: follow-up cycle runs after the in-flight cycle`);
    assert.equal(pullCalls, 2);
    assert.equal(triggers.isRunning, false);
    assert.equal(env.timerCount, 1);
    assert.equal(env.nextDue(), env.now + 1000);
    triggers.dispose();
  }
});

test('flush errors are captured, still allow pull, and keep polling scheduled', async () => {
  const errors: Array<{ error: unknown; phase: string }> = [];
  const flushError = new Error('flush blew up');
  const { env, calls, triggers } = harness({
    intervalMs: 1000,
    flushImpl: () => {
      throw flushError;
    },
    onError: (error, phase) => errors.push({ error, phase })
  });
  triggers.start();
  await settle();
  assert.deepEqual(calls, ['flush', 'pull']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error, flushError);
  assert.equal(errors[0].phase, 'flush');
  assert.equal(env.timerCount, 1);

  const result = await triggers.refreshNow();
  assert.equal(result?.flush?.ok, false);
  if (result?.flush && !result.flush.ok) assert.equal(result.flush.error, flushError);
  assert.equal(result?.pull?.ok, true);
});

test('pull rejection is captured and reported without breaking the timer', async () => {
  const errors: Array<{ error: unknown; phase: string }> = [];
  const pullError = new Error('pull failed');
  const { env, triggers } = harness({
    intervalMs: 1000,
    pullImpl: () => Promise.reject(pullError),
    onError: (error, phase) => errors.push({ error, phase })
  });
  triggers.start();
  await settle();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error, pullError);
  assert.equal(errors[0].phase, 'pull');
  assert.equal(env.timerCount, 1);
  const result = await triggers.refreshNow();
  assert.equal(result?.flush?.ok, true);
  assert.equal(result?.pull?.ok, false);
});

test('a throwing onError observer does not stop scheduling', async () => {
  const { env, triggers } = harness({
    intervalMs: 1000,
    flushImpl: () => {
      throw new Error('boom');
    },
    onError: () => {
      throw new Error('observer boom');
    }
  });
  triggers.start();
  await settle();
  assert.equal(env.timerCount, 1);
  assert.equal(triggers.isEligible, true);
});

test('dispose removes listeners and timers, ignores later triggers, and is idempotent', async () => {
  const { env, calls, triggers } = harness({ intervalMs: 1000 });
  triggers.start();
  await settle();
  assert.equal(env.listenerCount, 3);
  assert.equal(env.timerCount, 1);

  triggers.dispose();
  assert.equal(env.listenerCount, 0);
  assert.equal(env.removeCalls, 3);
  assert.equal(env.timerCount, 0);
  assert.equal(triggers.isStarted, false);
  assert.equal(triggers.isEligible, false);

  triggers.dispose();
  assert.equal(env.removeCalls, 3);

  triggers.start();
  triggers.setMode('shared');
  env.emit('online');
  env.emit('visibility');
  await settle();
  await env.advance(10_000);
  assert.equal(triggers.isStarted, false);
  assert.deepEqual(calls, ['flush', 'pull']);
  assert.equal(env.timerCount, 0);
});

test('dispose during an in-flight cycle prevents rescheduling', async () => {
  const env = new FakeEnvironment();
  const gate = deferred();
  let flushCalls = 0;
  const triggers = createSyncTriggers({
    environment: env,
    mode: 'shared',
    intervalMs: 1000,
    flush: async () => {
      flushCalls += 1;
      await gate.promise;
    },
    pull: () => undefined
  });
  triggers.start();
  await settle();
  triggers.dispose();
  gate.resolve();
  await settle();
  assert.equal(flushCalls, 1);
  assert.equal(env.timerCount, 0);
  assert.equal(triggers.isRunning, false);
});

test('rejects invalid interval and mode values', () => {
  const env = new FakeEnvironment();
  assert.throws(
    () => createSyncTriggers({ environment: env, intervalMs: 0 }),
    /Invalid trigger interval/
  );
  assert.throws(
    () => createSyncTriggers({ environment: env, intervalMs: Number.NaN }),
    /Invalid trigger interval/
  );
  assert.throws(
    () => createSyncTriggers({ environment: env, writeDebounceMs: 0 }),
    /Invalid trigger write debounce/
  );
  assert.throws(
    () => createSyncTriggers({ environment: env, writeDebounceMs: Number.NaN }),
    /Invalid trigger write debounce/
  );
  const triggers = createSyncTriggers({ environment: env });
  assert.throws(
    () => triggers.setMode('bogus' as TriggerSyncMode),
    /Invalid trigger sync mode/
  );
});

test('works with default no-op flush and pull callbacks', async () => {
  const env = new FakeEnvironment();
  const triggers = createSyncTriggers({ environment: env, mode: 'shared', intervalMs: 1000 });
  triggers.start();
  await settle();
  const result = await triggers.refreshNow();
  assert.equal(result?.reason, 'manual');
  assert.equal(result?.flush, null);
  assert.equal(result?.pull, null);
  assert.equal(env.timerCount, 1);
});

test('recovery triggers requeue recoverable entries before flush while interval keeps backoff', async () => {
  const env = new FakeEnvironment();
  const calls: string[] = [];
  const flushReasons: string[] = [];
  const triggers = createSyncTriggers({
    environment: env,
    mode: 'shared',
    intervalMs: 1000,
    requeueRecoverable: () => {
      calls.push('requeue');
      return 'requeued';
    },
    flush: (reason) => {
      calls.push('flush');
      flushReasons.push(reason);
      return 'flushed';
    },
    pull: () => {
      calls.push('pull');
      return 'pulled';
    }
  });
  triggers.start();
  await settle();
  assert.deepEqual(calls, ['requeue', 'flush', 'pull']);
  assert.deepEqual(flushReasons, ['launch']);

  calls.length = 0;
  await env.advance(1000);
  await settle();
  assert.deepEqual(calls, ['flush', 'pull'], 'interval poll preserves retry backoff');
  assert.deepEqual(flushReasons, ['launch', 'interval']);

  calls.length = 0;
  env.goOnline();
  await settle();
  assert.deepEqual(calls, ['requeue', 'flush', 'pull']);
  assert.equal(flushReasons.at(-1), 'online');

  calls.length = 0;
  await triggers.refreshNow();
  assert.deepEqual(calls, ['requeue', 'flush', 'pull']);
  assert.equal(flushReasons.at(-1), 'manual');

  calls.length = 0;
  env.show();
  await settle();
  assert.deepEqual(calls, ['requeue', 'flush', 'pull']);
  assert.equal(flushReasons.at(-1), 'foreground');
  triggers.dispose();
});

test('write notifications run one trailing-debounced write cycle', async () => {
  const { env, calls, flushReasons, triggers } = harness({ intervalMs: 1000, writeDebounceMs: 200 });
  triggers.start();
  await settle();
  assert.deepEqual(calls, ['flush', 'pull']);
  calls.length = 0;
  flushReasons.length = 0;

  triggers.notifyLocalWrite();
  assert.equal(env.timerCount, 2, 'write debounce is separate from the poll timer');
  await env.advance(100);
  triggers.notifyLocalWrite();
  assert.equal(env.nextDue(), 300, 'a later write resets the trailing debounce');
  await env.advance(150);
  assert.deepEqual(calls, [], 'nothing runs before the debounce settles');
  await env.advance(50);
  await settle();
  assert.deepEqual(calls, ['flush', 'pull']);
  assert.deepEqual(flushReasons, ['write']);
  assert.equal(env.timerCount, 1);
  assert.equal(env.nextDue(), env.now + 1000, 'the foreground poll timer is rearmed after the write cycle');
  triggers.dispose();
});

test('write bursts coalesce into one cycle and a write during an in-flight cycle runs one follow-up', async () => {
  const env = new FakeEnvironment();
  const flushGate = deferred();
  const flushReasons: TriggerReason[] = [];
  let flushCalls = 0;
  let pullCalls = 0;
  let requeueCalls = 0;
  const triggers = createSyncTriggers({
    environment: env,
    mode: 'shared',
    intervalMs: 1000,
    writeDebounceMs: 200,
    requeueRecoverable: () => {
      requeueCalls += 1;
    },
    flush: async (reason) => {
      flushCalls += 1;
      flushReasons.push(reason);
      if (flushCalls === 1) await flushGate.promise;
    },
    pull: () => {
      pullCalls += 1;
    }
  });
  triggers.start();
  await settle();
  assert.equal(flushCalls, 1);
  assert.equal(pullCalls, 0);
  assert.equal(requeueCalls, 1, 'launch recovery requeued before the launch flush');

  // Two rapid writes while the launch flush is still in flight coalesce into
  // one queued follow-up cycle.
  triggers.notifyLocalWrite();
  await env.advance(100);
  triggers.notifyLocalWrite();
  await env.advance(200);
  assert.equal(flushCalls, 1, 'writes during a cycle do not start overlapping cycles');
  assert.equal(pullCalls, 0);

  flushGate.resolve();
  for (let i = 0; i < 5; i += 1) await settle();
  assert.equal(flushCalls, 2);
  assert.equal(pullCalls, 2);
  assert.deepEqual(flushReasons, ['launch', 'write']);
  assert.equal(requeueCalls, 1, 'write-triggered flushes preserve recoverable backoff');
  assert.equal(triggers.isRunning, false);
  assert.equal(env.timerCount, 1);

  flushReasons.length = 0;
  for (let i = 0; i < 5; i += 1) triggers.notifyLocalWrite();
  await env.advance(199);
  assert.equal(flushReasons.length, 0);
  await env.advance(1);
  await settle();
  assert.deepEqual(flushReasons, ['write'], 'a burst of writes runs one coalesced cycle');
  assert.equal(flushCalls, 3);
  assert.equal(pullCalls, 3);
  triggers.dispose();
});

test('a write follow-up during a paused and resumed in-flight cycle preserves the recovery reason', async () => {
  const env = new FakeEnvironment();
  const flushGate = deferred();
  const flushReasons: TriggerReason[] = [];
  const calls: string[] = [];
  let flushCalls = 0;
  let requeueCalls = 0;
  const triggers = createSyncTriggers({
    environment: env,
    mode: 'shared',
    intervalMs: 1000,
    writeDebounceMs: 200,
    requeueRecoverable: () => {
      requeueCalls += 1;
      calls.push('requeue');
    },
    flush: async (reason) => {
      flushCalls += 1;
      flushReasons.push(reason);
      calls.push(`flush:${reason}`);
      if (flushCalls === 1) await flushGate.promise;
    },
    pull: () => {
      calls.push('pull');
    }
  });
  triggers.start();
  await settle();
  assert.equal(flushCalls, 1);
  assert.equal(requeueCalls, 1, 'launch recovery requeued before the launch flush');

  // Pause then resume while the launch flush is still in flight: the resume
  // queues a recovery follow-up ('foreground').
  env.hide();
  env.show();
  // A write debounce fires before the in-flight cycle settles; it must not
  // replace the queued recovery reason.
  triggers.notifyLocalWrite();
  await env.advance(200);
  assert.equal(flushCalls, 1, 'no overlapping cycle while launch flush is in flight');

  flushGate.resolve();
  for (let i = 0; i < 5; i += 1) await settle();
  assert.deepEqual(flushReasons, ['launch', 'foreground']);
  assert.equal(requeueCalls, 2, 'the follow-up recovery cycle still requeues recoverable entries');
  assert.deepEqual(calls, [
    'requeue',
    'flush:launch',
    'pull',
    'requeue',
    'flush:foreground',
    'pull'
  ]);
  assert.equal(triggers.isRunning, false);
  triggers.dispose();
});

test('write notifications stay inert while ineligible and pending debounce cancels on pause or dispose', async () => {
  for (const mode of ['local-only', 'signed-out'] as TriggerSyncMode[]) {
    const { env, calls, triggers } = harness({ mode, intervalMs: 1000, writeDebounceMs: 200 });
    triggers.start();
    await settle();
    triggers.notifyLocalWrite();
    assert.equal(env.timerCount, 0);
    await env.advance(5000);
    assert.deepEqual(calls, []);
    triggers.dispose();
  }

  for (const state of ['hidden', 'offline'] as const) {
    const env = new FakeEnvironment();
    if (state === 'hidden') env.visible = false;
    else env.online = false;
    const { calls, triggers } = harness({ env, intervalMs: 1000, writeDebounceMs: 200 });
    triggers.start();
    await settle();
    triggers.notifyLocalWrite();
    assert.equal(env.timerCount, 0);
    await env.advance(5000);
    assert.deepEqual(calls, []);
    triggers.dispose();
  }

  const { env, calls, triggers } = harness({ intervalMs: 1000, writeDebounceMs: 200 });
  triggers.start();
  await settle();
  calls.length = 0;
  triggers.notifyLocalWrite();
  env.hide();
  assert.equal(env.timerCount, 0, 'hiding cancels a pending write debounce');
  await env.advance(5000);
  assert.deepEqual(calls, []);
  env.show();
  await settle();
  assert.deepEqual(calls, ['flush', 'pull'], 'foreground resumes with its normal cycle, not a stale write');

  calls.length = 0;
  triggers.notifyLocalWrite();
  triggers.setMode('signed-out');
  assert.equal(env.timerCount, 0, 'leaving shared cancels a pending write debounce');
  await env.advance(5000);
  assert.deepEqual(calls, []);

  triggers.setMode('shared');
  await settle();
  calls.length = 0;
  triggers.notifyLocalWrite();
  triggers.dispose();
  assert.equal(env.timerCount, 0, 'dispose cancels a pending write debounce');
  await env.advance(5000);
  assert.deepEqual(calls, []);
});

test('a foreground cycle absorbs a pending write debounce and write errors report without breaking polling', async () => {
  const env = new FakeEnvironment();
  const calls: string[] = [];
  const errors: Array<{ error: unknown; phase: string }> = [];
  const writeError = new Error('write flush failed');
  let failWrite = false;
  const triggers = createSyncTriggers({
    environment: env,
    mode: 'shared',
    intervalMs: 1000,
    writeDebounceMs: 200,
    flush: (reason) => {
      calls.push(`flush:${reason}`);
      if (failWrite && reason === 'write') throw writeError;
    },
    pull: () => {
      calls.push('pull');
    },
    onError: (error, phase) => errors.push({ error, phase })
  });
  triggers.start();
  await settle();
  calls.length = 0;

  triggers.notifyLocalWrite();
  await triggers.refreshNow();
  await settle();
  assert.deepEqual(calls, ['flush:manual', 'pull']);
  assert.equal(env.timerCount, 1, 'the manual cycle cleared the pending write timer');
  await env.advance(200);
  assert.deepEqual(calls, ['flush:manual', 'pull'], 'no duplicate write cycle follows');

  calls.length = 0;
  failWrite = true;
  triggers.notifyLocalWrite();
  await env.advance(200);
  await settle();
  assert.deepEqual(calls, ['flush:write', 'pull']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error, writeError);
  assert.equal(errors[0].phase, 'flush');
  assert.equal(env.timerCount, 1, 'polling remains scheduled after a write flush error');
  triggers.dispose();
});

test('module has no DOM globals or background/realtime mechanisms', () => {
  const source = readFileSync(new URL('../src/lib/sync/triggers.ts', import.meta.url), 'utf8');
  for (const forbidden of [
    'window',
    'document',
    'navigator',
    'WebSocket',
    'EventSource',
    'PushManager',
    'serviceWorker',
    'ServiceWorker',
    'setInterval',
    'fetch(',
    'addEventListener'
  ]) {
    assert.equal(source.includes(forbidden), false, `triggers.ts must not reference ${forbidden}`);
  }
  assert.match(source, /import \{ createSingleFlight, type SingleFlight \} from '\.\/outbox\.ts';/);
});
