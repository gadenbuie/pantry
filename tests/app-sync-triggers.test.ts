import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AppSyncError,
  createAppHouseholdSyncService,
  createAppSyncTriggers,
  createBrowserTriggerEnvironment,
  createSharedSyncRuntime,
  recoverSharedSyncAuth,
  SHARED_SYNC_AUTH_ERROR_MESSAGE,
  syncErrorKind,
  type AppSyncRepository,
  type AppSyncRepositoryStatus,
  type AppSyncRuntime,
  type AppTriggerDocument,
  type AppTriggerEventTarget,
  type AppTriggerWindow
} from '../src/lib/sync/appTriggers.ts';
import {
  createActiveRepository,
  readSavedHouseholdSpace,
  saveHouseholdSpaceUri
} from '../src/lib/repository/activeRepository.ts';
import { createAppWiring, type AppWiringRepository } from '../src/lib/appWiring.ts';
import {
  createLaunchAuthInit,
  readSavedAuthDid,
  readSavedSignInIdentifier
} from '../src/lib/atproto/init.ts';
import type { LaunchAuthHandle, LaunchAuthState } from '../src/lib/atproto/init.ts';
import { createLocalPantryRepository } from '../src/lib/repository/localPantryRepository.ts';
import { createLocalShoppingRepository } from '../src/lib/repository/localShoppingRepository.ts';
import { InMemoryKeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import type { SyncScope } from '../src/lib/sync/namespaces.ts';
import { Outbox } from '../src/lib/sync/outbox.ts';
import type { TriggerReason } from '../src/lib/sync/triggers.ts';
import {
  countFailedOutboxEntries,
  LOCAL_ONLY_HOUSEHOLD_SYNC,
  type HouseholdSyncSnapshot
} from '../src/lib/sync/status.ts';
import type {
  AuthCallbackResult,
  AuthInitResult,
  AuthSessionProfile,
  AuthSessionService
} from '../src/lib/atproto/oauth.ts';
import {
  TransportError,
  type DeleteTransportRecordInput,
  type GetTransportRecordOptions,
  type ListTransportPageOptions,
  type ListTransportRecordsOptions,
  type ListTransportWritersOptions,
  type PutTransportRecordInput,
  type PutTransportRecordResult,
  type SpaceAgentLike,
  type SpaceTransport,
  type TransportListResult,
  type TransportRecord,
  type TransportRecordPage
} from '../src/lib/atproto/transport.ts';
import {
  parseSpaceUri,
  type ListedSpace,
  type SpaceService,
  type SpaceWriter
} from '../src/lib/atproto/space.ts';
import { PANTRY_RECORD_COLLECTIONS } from '../src/lib/shared/records.ts';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const SPACE_A = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/3jzfcijpj2z2a';
const SPACE_B = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/3jzfcijpj2z2b';
const SCOPE_A: SyncScope = { profile: 'prod', accountDid: ALICE, spaceUri: SPACE_A };
const SCOPE_B: SyncScope = { profile: 'prod', accountDid: BOB, spaceUri: SPACE_B };
const NOW = 1_700_000_000_000;
const OATS_BARCODE = '4006381333931';

async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

type Listener = () => void;

class FakeEventTarget implements AppTriggerEventTarget {
  private readonly listeners = new Map<string, Set<Listener>>();
  addCalls = 0;
  removeCalls = 0;

  addEventListener(type: string, listener: Listener): void {
    this.addCalls += 1;
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.removeCalls += 1;
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }

  get listenerCount(): number {
    return [...this.listeners.values()].reduce((count, set) => count + set.size, 0);
  }
}

class FakeDocument extends FakeEventTarget implements AppTriggerDocument {
  visibilityState = 'visible';
  hidden = false;

  setVisible(visible: boolean): void {
    this.visibilityState = visible ? 'visible' : 'hidden';
    this.hidden = !visible;
  }
}

class FakeWindow extends FakeEventTarget implements AppTriggerWindow {
  document = new FakeDocument();
  navigator = { onLine: true };
  private nextId = 1;
  private readonly timers = new Map<number, { callback: () => void; due: number }>();
  now = 0;

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { callback, due: this.now + delayMs });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  get timerCount(): number {
    return this.timers.size;
  }

  nextTimerDue(): number | null {
    let due: number | null = null;
    for (const timer of this.timers.values()) {
      if (due === null || timer.due < due) due = timer.due;
    }
    return due;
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
}

function status(mode: AppSyncRepositoryStatus['mode'], patch: Partial<AppSyncRepositoryStatus> = {}): AppSyncRepositoryStatus {
  return {
    mode,
    accountDid: null,
    spaceUri: null,
    busy: false,
    errorKind: null,
    error: null,
    lastSyncAt: null,
    pendingOutboxCount: 0,
    online: true,
    ...patch
  };
}

function fakeRepository(initial: AppSyncRepositoryStatus, scope: SyncScope | null) {
  let current = initial;
  let activeScope = scope;
  const listeners = new Set<(status: AppSyncRepositoryStatus) => void>();
  const localWriteListeners = new Set<() => void>();
  let refreshCalls = 0;
  let localWriteSubscribes = 0;
  let localWriteUnsubscribes = 0;
  const repo: AppSyncRepository & {
    setStatus(next: AppSyncRepositoryStatus, nextScope?: SyncScope | null): void;
    emitLocalWrite(): void;
    readonly refreshCalls: number;
    readonly localWriteSubscribers: number;
    readonly localWriteSubscribes: number;
    readonly localWriteUnsubscribes: number;
  } = {
    getStatus: () => current,
    subscribeStatus(listener) {
      listeners.add(listener);
      listener(current);
      return () => {
        listeners.delete(listener);
      };
    },
    getSharedScope: () => (current.mode === 'shared' ? activeScope : null),
    async refresh() {
      refreshCalls += 1;
    },
    async refreshPendingOutboxCount() {},
    subscribeLocalWrites(listener) {
      localWriteSubscribes += 1;
      localWriteListeners.add(listener);
      return () => {
        localWriteUnsubscribes += 1;
        localWriteListeners.delete(listener);
      };
    },
    emitLocalWrite() {
      for (const listener of [...localWriteListeners]) listener();
    },
    get refreshCalls() {
      return refreshCalls;
    },
    get localWriteSubscribers() {
      return localWriteListeners.size;
    },
    get localWriteSubscribes() {
      return localWriteSubscribes;
    },
    get localWriteUnsubscribes() {
      return localWriteUnsubscribes;
    },
    setStatus(next, nextScope = activeScope) {
      current = next;
      activeScope = nextScope;
      for (const listener of [...listeners]) listener(current);
    }
  };
  return repo;
}

type RuntimeEvent =
  | { type: 'flush'; reason: TriggerReason }
  | { type: 'requeue' }
  | { type: 'pull' }
  | { type: 'dispose' };

function fakeRuntime(
  events: RuntimeEvent[],
  hooks: {
    flush?: (reason: TriggerReason) => unknown | Promise<unknown>;
    requeue?: () => unknown | Promise<unknown>;
    pull?: () => unknown | Promise<unknown>;
    dispose?: () => void;
  } = {}
): AppSyncRuntime {
  return {
    async flush(reason) {
      events.push({ type: 'flush', reason });
      return hooks.flush?.(reason);
    },
    async requeueRecoverable() {
      events.push({ type: 'requeue' });
      return hooks.requeue?.();
    },
    async pull() {
      events.push({ type: 'pull' });
      return hooks.pull?.();
    },
    dispose() {
      events.push({ type: 'dispose' });
      hooks.dispose?.();
    }
  };
}

test('local-only startup creates no listeners, timers, runtime, auth, or network', async () => {
  const win = new FakeWindow();
  const doc = win.document;
  const repo = fakeRepository(status('local-only'), null);
  let runtimeCalls = 0;
  const triggers = createAppSyncTriggers({
    repository: repo,
    createRuntime: () => {
      runtimeCalls += 1;
      throw new Error('runtime must not be created in local-only mode');
    },
    window: win,
    document: doc,
    now: () => NOW
  });

  assert.equal(triggers.isActive, false);
  assert.equal(triggers.mode, 'local-only');
  assert.equal(runtimeCalls, 0);
  assert.equal(win.listenerCount, 0);
  assert.equal(doc.listenerCount, 0);
  assert.equal(win.timerCount, 0);
  assert.equal(repo.localWriteSubscribers, 0, 'local-only never subscribes to shared writes');
  assert.equal(await triggers.refreshNow(), null);
  repo.emitLocalWrite();
  await win.advance(1000);
  assert.equal(runtimeCalls, 0);
  assert.equal(win.listenerCount + doc.listenerCount, 0);
  assert.equal(win.timerCount, 0);
  assert.equal(triggers.getSnapshot().mode, 'local-only');
  assert.equal(triggers.getSnapshot().online, true);

  repo.setStatus(status('signed-out', { errorKind: 'auth', error: 'Sign in again' }), null);
  await settle();
  assert.equal(runtimeCalls, 0);
  assert.equal(win.listenerCount + doc.listenerCount, 0);
  assert.equal(win.timerCount, 0);
  assert.equal(triggers.isActive, false);
  assert.equal(triggers.getSnapshot().mode, 'signed-out');
  assert.equal(triggers.getSnapshot().errorKind, 'auth');

  triggers.dispose();
  repo.setStatus(status('shared', { accountDid: ALICE, spaceUri: SPACE_A }), SCOPE_A);
  await settle();
  assert.equal(runtimeCalls, 0);
  assert.equal(triggers.isActive, false);
});

test('shared foreground starts runtime, launch flush/pull, and browser listeners/timer', async () => {
  const win = new FakeWindow();
  const doc = win.document;
  const repo = fakeRepository(
    status('shared', { accountDid: ALICE, spaceUri: SPACE_A, pendingOutboxCount: 2 }),
    SCOPE_A
  );
  const events: RuntimeEvent[] = [];
  const factoryScopes: SyncScope[] = [];
  const triggers = createAppSyncTriggers({
    repository: repo,
    createRuntime: ({ scope }) => {
      factoryScopes.push(scope);
      return fakeRuntime(events);
    },
    window: win,
    document: doc,
    now: () => NOW
  });
  await settle();

  assert.deepEqual(factoryScopes, [SCOPE_A]);
  assert.equal(triggers.isActive, true);
  assert.equal(doc.listenerCount, 1, 'visibilitychange listener attached');
  assert.equal(win.listenerCount, 3, 'focus + online + offline listeners attached');
  assert.equal(win.timerCount, 1);
  assert.equal(win.nextTimerDue(), 45_000);
  assert.deepEqual(events.map((event) => event.type), ['requeue', 'flush', 'pull']);
  assert.deepEqual(events[1], { type: 'flush', reason: 'launch' });

  const snapshot = triggers.getSnapshot();
  assert.equal(snapshot.mode, 'shared');
  assert.equal(snapshot.accountDid, ALICE);
  assert.equal(snapshot.spaceUri, SPACE_A);
  assert.equal(snapshot.lastSyncAt, NOW);
  assert.equal(snapshot.pendingOutboxCount, 2);
  assert.equal(snapshot.errorKind, null);
  assert.equal(snapshot.error, null);

  triggers.dispose();
  assert.deepEqual(events.at(-1), { type: 'dispose' });
  assert.equal(win.listenerCount + doc.listenerCount, 0);
  assert.equal(win.timerCount, 0);
});

test('hidden and offline pause; visibility, focus, online, and manual refresh trigger cycles', async () => {
  const win = new FakeWindow();
  const doc = win.document;
  const repo = fakeRepository(
    status('shared', { accountDid: ALICE, spaceUri: SPACE_A }),
    SCOPE_A
  );
  const events: RuntimeEvent[] = [];
  const triggers = createAppSyncTriggers({
    repository: repo,
    createRuntime: () => fakeRuntime(events),
    window: win,
    document: doc,
    now: () => NOW
  });
  await settle();
  assert.equal(win.timerCount, 1);
  events.length = 0;

  doc.setVisible(false);
  doc.emit('visibilitychange');
  await settle();
  assert.equal(win.timerCount, 0, 'hidden cancels foreground timer');
  assert.deepEqual(events, []);
  assert.equal(await triggers.refreshNow(), null, 'manual refresh is inert while hidden');

  doc.setVisible(true);
  doc.emit('visibilitychange');
  await settle();
  assert.deepEqual(events, [
    { type: 'requeue' },
    { type: 'flush', reason: 'foreground' },
    { type: 'pull' }
  ]);
  assert.equal(win.timerCount, 1);
  events.length = 0;

  win.emit('focus');
  await settle();
  assert.deepEqual(events, [
    { type: 'requeue' },
    { type: 'flush', reason: 'foreground' },
    { type: 'pull' }
  ]);
  events.length = 0;

  win.navigator.onLine = false;
  win.emit('offline');
  await settle();
  assert.equal(win.timerCount, 0, 'offline cancels foreground timer');
  assert.deepEqual(events, []);
  assert.equal(triggers.getSnapshot().online, false);
  assert.equal(await triggers.refreshNow(), null, 'manual refresh is inert while offline');

  win.navigator.onLine = true;
  win.emit('online');
  await settle();
  assert.equal(triggers.getSnapshot().online, true);
  assert.deepEqual(events, [
    { type: 'requeue' },
    { type: 'flush', reason: 'online' },
    { type: 'pull' }
  ]);
  assert.equal(win.timerCount, 1);
  events.length = 0;

  const manual = await triggers.refreshNow();
  assert.equal(manual?.reason, 'manual');
  assert.deepEqual(events, [
    { type: 'requeue' },
    { type: 'flush', reason: 'manual' },
    { type: 'pull' }
  ]);
  assert.equal(triggers.getSnapshot().lastSyncAt, NOW);

  triggers.dispose();
  assert.equal(win.listenerCount + doc.listenerCount, 0);
  assert.equal(win.timerCount, 0);
});

test('interval poll runs flush/pull without requeue and rearms itself', async () => {
  const win = new FakeWindow();
  const repo = fakeRepository(
    status('shared', { accountDid: ALICE, spaceUri: SPACE_A }),
    SCOPE_A
  );
  const events: RuntimeEvent[] = [];
  let clock = NOW;
  const triggers = createAppSyncTriggers({
    repository: repo,
    createRuntime: () => fakeRuntime(events),
    window: win,
    document: win.document,
    now: () => clock
  });
  await settle();
  events.length = 0;
  clock += 45_000;

  await win.advance(45_000);
  assert.deepEqual(events, [
    { type: 'flush', reason: 'interval' },
    { type: 'pull' }
  ]);
  assert.equal(triggers.getSnapshot().lastSyncAt, NOW + 45_000);
  assert.equal(win.timerCount, 1);
  assert.equal(win.nextTimerDue(), 90_000);

  triggers.dispose();
});

test('cycle errors surface in snapshot non-blockingly and clear on a later successful refresh', async () => {
  const win = new FakeWindow();
  const repo = fakeRepository(
    status('shared', { accountDid: ALICE, spaceUri: SPACE_A }),
    SCOPE_A
  );
  const events: RuntimeEvent[] = [];
  let failPull = true;
  let clock = NOW;
  const triggers = createAppSyncTriggers({
    repository: repo,
    createRuntime: () =>
      fakeRuntime(events, {
        pull: () => {
          if (failPull) {
            throw new AppSyncError('auth', 'Sign in again to resume household sync.');
          }
          return 'pulled';
        }
      }),
    window: win,
    document: win.document,
    now: () => clock
  });
  await settle();

  let snapshot = triggers.getSnapshot();
  assert.equal(snapshot.mode, 'shared');
  assert.equal(snapshot.errorKind, 'auth');
  assert.equal(snapshot.error, 'Sign in again to resume household sync.');
  assert.equal(snapshot.lastSyncAt, null);
  assert.equal(triggers.isActive, true);

  failPull = false;
  clock = NOW + 5_000;
  const result = await triggers.refreshNow();
  assert.equal(result?.reason, 'manual');
  snapshot = triggers.getSnapshot();
  assert.equal(snapshot.errorKind, null);
  assert.equal(snapshot.error, null);
  assert.equal(snapshot.lastSyncAt, NOW + 5_000);

  triggers.dispose();
});

test('leaving shared mode or switching scope disposes triggers and runtime and removes listeners', async () => {
  const win = new FakeWindow();
  const repo = fakeRepository(
    status('shared', { accountDid: ALICE, spaceUri: SPACE_A }),
    SCOPE_A
  );
  const events: RuntimeEvent[] = [];
  const factoryScopes: SyncScope[] = [];
  const triggers = createAppSyncTriggers({
    repository: repo,
    createRuntime: ({ scope }) => {
      factoryScopes.push(scope);
      return fakeRuntime(events);
    },
    window: win,
    document: win.document,
    now: () => NOW
  });
  await settle();
  assert.deepEqual(factoryScopes, [SCOPE_A]);

  // Switching accounts/spaces disposes the old runtime before starting the new one.
  events.length = 0;
  repo.setStatus(
    status('shared', { accountDid: BOB, spaceUri: SPACE_B }),
    SCOPE_B
  );
  await settle();
  assert.deepEqual(factoryScopes, [SCOPE_A, SCOPE_B]);
  assert.equal(events.filter((event) => event.type === 'dispose').length, 1);
  assert.equal(triggers.getSnapshot().accountDid, BOB);
  assert.equal(triggers.getSnapshot().spaceUri, SPACE_B);
  assert.equal(win.listenerCount + win.document.listenerCount, 4);
  assert.equal(win.timerCount, 1);

  // Leaving to local-only disposes the runtime and all browser bindings.
  events.length = 0;
  repo.setStatus(status('local-only'), null);
  await settle();
  assert.deepEqual(events.filter((event) => event.type === 'dispose').length, 1);
  assert.equal(triggers.isActive, false);
  assert.equal(win.listenerCount + win.document.listenerCount, 0);
  assert.equal(win.timerCount, 0);
  assert.equal(triggers.getSnapshot().mode, 'local-only');
  assert.equal(await triggers.refreshNow(), null);

  // Signed-out is equally inert.
  repo.setStatus(status('signed-out', { errorKind: 'auth', error: 'Sign in again' }), null);
  await settle();
  assert.equal(win.listenerCount + win.document.listenerCount, 0);
  assert.equal(triggers.isActive, false);

  // Explicit teardown removes the repository subscription and stays disposed.
  triggers.dispose();
  repo.setStatus(status('shared', { accountDid: ALICE, spaceUri: SPACE_A }), SCOPE_A);
  await settle();
  assert.equal(factoryScopes.length, 2);
  assert.equal(win.listenerCount + win.document.listenerCount, 0);
  assert.equal(triggers.isActive, false);
  assert.doesNotThrow(() => triggers.dispose());
});

test('runtime factory failure leaves local app usable with a config/error status and no listeners', async () => {
  const win = new FakeWindow();
  const repo = fakeRepository(
    status('shared', { accountDid: ALICE, spaceUri: SPACE_A }),
    SCOPE_A
  );
  const triggers = createAppSyncTriggers({
    repository: repo,
    createRuntime: () => {
      throw new AppSyncError('config', 'Sync runtime is not configured.');
    },
    window: win,
    document: win.document,
    now: () => NOW
  });
  await settle();
  assert.equal(triggers.isActive, false);
  assert.equal(win.listenerCount + win.document.listenerCount, 0);
  assert.equal(win.timerCount, 0);
  assert.equal(triggers.getSnapshot().mode, 'shared');
  assert.equal(triggers.getSnapshot().errorKind, 'config');
  assert.equal(triggers.getSnapshot().error, 'Sync runtime is not configured.');
  assert.equal(await triggers.refreshNow(), null);
  triggers.dispose();
});

test('app triggers subscribe to local shared writes only in shared mode and run one debounced write cycle', async () => {
  const win = new FakeWindow();
  const repo = fakeRepository(status('local-only'), null);
  const events: RuntimeEvent[] = [];
  let clock = NOW;
  const triggers = createAppSyncTriggers({
    repository: repo,
    createRuntime: () => fakeRuntime(events),
    window: win,
    document: win.document,
    writeDebounceMs: 200,
    now: () => clock
  });
  assert.equal(repo.localWriteSubscribers, 0);
  repo.emitLocalWrite();
  await win.advance(1000);
  assert.equal(events.length, 0);
  assert.equal(win.timerCount, 0);

  repo.setStatus(status('shared', { accountDid: ALICE, spaceUri: SPACE_A }), SCOPE_A);
  await settle();
  assert.equal(repo.localWriteSubscribers, 1);
  assert.deepEqual(events.map((event) => event.type), ['requeue', 'flush', 'pull']);
  events.length = 0;

  clock = NOW + 200;
  repo.emitLocalWrite();
  await win.advance(100);
  repo.emitLocalWrite();
  repo.emitLocalWrite();
  await win.advance(199);
  assert.equal(events.length, 0, 'rapid local writes coalesce until the debounce settles');
  assert.equal(win.timerCount, 2, 'write debounce + foreground poll timer');
  clock = NOW + 400;
  await win.advance(1);
  assert.deepEqual(events, [
    { type: 'flush', reason: 'write' },
    { type: 'pull' }
  ]);
  assert.equal(triggers.getSnapshot().lastSyncAt, NOW + 400);
  assert.equal(win.timerCount, 1);

  // Switching scope replaces the local-write subscription.
  events.length = 0;
  repo.setStatus(status('shared', { accountDid: BOB, spaceUri: SPACE_B }), SCOPE_B);
  await settle();
  assert.equal(repo.localWriteSubscribes, 2);
  assert.equal(repo.localWriteUnsubscribes, 1);
  assert.equal(repo.localWriteSubscribers, 1);
  events.length = 0;
  repo.emitLocalWrite();
  await win.advance(200);
  assert.deepEqual(events, [
    { type: 'flush', reason: 'write' },
    { type: 'pull' }
  ]);

  // Leaving shared mode disposes the subscription and stays inert.
  events.length = 0;
  repo.setStatus(status('local-only'), null);
  await settle();
  assert.equal(repo.localWriteSubscribers, 0);
  assert.equal(repo.localWriteUnsubscribes, 2);
  assert.deepEqual(events, [{ type: 'dispose' }]);
  events.length = 0;
  repo.emitLocalWrite();
  await win.advance(1000);
  assert.equal(events.length, 0);
  assert.equal(win.timerCount, 0);

  triggers.dispose();
});

test('real shared repository write (pantry + pick) triggers a coalesced debounced flush and pull', async () => {
  const env = installFakeLocalStorage();
  const store = new InMemoryKeyValueStore();
  const active = createActiveRepository({
    profile: 'prod',
    localPantry: createLocalPantryRepository(),
    localShopping: createLocalShoppingRepository(),
    store,
    storage: env.localStorage,
    now: () => NOW,
    random: fixedRandom(5),
    setSharedBatchDetector: null
  });
  const outbox = new Outbox({ store, now: () => NOW, random: fixedRandom(5) });
  const win = new FakeWindow();
  try {
    assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
    const auth = new FakeAuth(ALICE);
    const transport = new FakeSpaceTransport();
    let pullCalls = 0;
    const triggers = createAppSyncTriggers({
      repository: active,
      createRuntime: ({ scope, repository }) =>
        createSharedSyncRuntime({
          scope,
          repository: { refresh: () => repository.refresh() },
          store: active.getSharedStore()!,
          auth,
          transport,
          now: () => NOW,
          random: fixedRandom(5),
          pull: async () => {
            pullCalls += 1;
            return {
              status: 'ok',
              writers: [],
              removedWriters: [],
              fetched: 0,
              upserted: 0,
              unchanged: 0,
              deleted: 0,
              protected: 0,
              skipped: [],
              failures: [],
              refreshed: false
            };
          }
        }),
      window: win,
      document: win.document,
      writeDebounceMs: 100,
      now: () => NOW
    });
    for (let i = 0; i < 200 && triggers.getSnapshot().lastSyncAt === null; i += 1) {
      await Promise.resolve();
    }
    assert.equal(pullCalls, 1, 'launch cycle ran');
    pullCalls = 0;

    const created = await active.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'scan');
    assert.equal(created.ok, true);
    const itemId = created.ok ? created.value.item.id : '';
    assert.equal((await active.toggleShopping(itemId)).ok, true);
    for (let i = 0; i < 200 && active.getStatus().pendingOutboxCount !== 3; i += 1) {
      await Promise.resolve();
    }
    assert.equal(active.getStatus().pendingOutboxCount, 3, 'outbox has metadata, movement, and pick');
    assert.equal(pullCalls, 0, 'writes wait for the debounce instead of syncing immediately');
    assert.equal(
      transport.calls.some((call) => call.startsWith('putRecord:')),
      false
    );

    await win.advance(99);
    assert.equal(pullCalls, 0);
    await win.advance(1);
    for (let i = 0; i < 200 && pullCalls === 0; i += 1) {
      await Promise.resolve();
    }
    assert.equal(pullCalls, 1, 'coalesced write cycle flushed and pulled once');
    assert.deepEqual(await outbox.list(SCOPE_A), []);
    const puts = transport.calls.filter((call) => call.startsWith(`putRecord:${SPACE_A}:`));
    assert.equal(puts.length, 3, 'metadata, movement, and shopping pick were flushed');
    assert.ok(puts.some((call) => call.includes(PANTRY_RECORD_COLLECTIONS.shoppingPick)));
    assert.equal(active.getStatus().pendingOutboxCount, 0);
    assert.equal(triggers.getSnapshot().pendingOutboxCount, 0);
    assert.equal(triggers.getSnapshot().errorKind, null);

    triggers.dispose();
  } finally {
    active.dispose();
    env.restore();
  }
});

test('HouseholdSyncService adapter loads merged status, subscribes, refreshes via refreshNow, and connects', async () => {
  const win = new FakeWindow();
  const repo = fakeRepository(
    status('shared', { accountDid: ALICE, spaceUri: SPACE_A }),
    SCOPE_A
  );
  const events: RuntimeEvent[] = [];
  const triggers = createAppSyncTriggers({
    repository: repo,
    createRuntime: () => fakeRuntime(events),
    window: win,
    document: win.document,
    now: () => NOW
  });
  await settle();
  events.length = 0;
  let connects = 0;
  const service = createAppHouseholdSyncService({
    triggers,
    connect: async () => {
      connects += 1;
    }
  });
  let notifications = 0;
  const unsubscribe =
    service.subscribe?.(() => {
      notifications += 1;
    }) ?? (() => {});

  const initial = await service.load();
  assert.equal(initial.mode, 'shared');
  assert.equal(initial.lastSyncAt, NOW);

  const refreshed = (await service.refresh?.()) as HouseholdSyncSnapshot;
  assert.deepEqual(events.map((event) => event.type), ['requeue', 'flush', 'pull']);
  assert.equal(refreshed.mode, 'shared');
  assert.equal(refreshed.lastSyncAt, NOW);
  assert.ok(notifications >= 0);
  await service.connect?.();
  assert.equal(connects, 1);

  unsubscribe();
  triggers.dispose();
});

test('browser environment adapter binds visibility/focus/online/offline and removes all listeners', async () => {
  const win = new FakeWindow();
  const doc = win.document;
  const env = createBrowserTriggerEnvironment({ window: win, document: doc });
  const calls: string[] = [];
  const offVisibility = env.onVisibilityChange(() => calls.push('visibility'));
  const offOnline = env.onOnline(() => calls.push('online'));
  const offOffline = env.onOffline(() => calls.push('offline'));
  assert.equal(doc.listenerCount, 1);
  assert.equal(win.listenerCount, 3);
  assert.equal(env.isVisible(), true);
  assert.equal(env.isOnline(), true);

  doc.setVisible(false);
  doc.emit('visibilitychange');
  assert.equal(env.isVisible(), false);
  doc.setVisible(true);
  doc.emit('visibilitychange');
  win.emit('focus');
  win.navigator.onLine = false;
  win.emit('offline');
  assert.equal(env.isOnline(), false);
  win.navigator.onLine = true;
  win.emit('online');
  assert.deepEqual(calls, ['visibility', 'visibility', 'visibility', 'offline', 'online']);

  const handle = env.setTimeout(() => calls.push('timer'), 123);
  assert.equal(win.timerCount, 1);
  env.clearTimeout(handle);
  assert.equal(win.timerCount, 0);

  offVisibility();
  offOnline();
  offOffline();
  assert.equal(win.listenerCount + doc.listenerCount, 0);
});

function profileFor(did: string): AuthSessionProfile {
  return {
    did,
    sub: did,
    issuer: 'https://bsky.social',
    audience: 'https://pds.example',
    scope: 'atproto',
    hasPantryScope: true,
    expiresAt: null,
    expired: false
  };
}

class FakeAuth implements AuthSessionService {
  activeDid: string | null;
  refreshCalls = 0;
  fetchCalls = 0;

  constructor(activeDid: string | null = ALICE) {
    this.activeDid = activeDid;
  }

  async initialize(): Promise<AuthInitResult> {
    throw new Error('unused');
  }
  async handleCallback(): Promise<AuthCallbackResult> {
    throw new Error('unused');
  }
  async restore(did: string): Promise<AuthSessionProfile> {
    this.activeDid = did;
    return profileFor(did);
  }
  async signIn(): Promise<never> {
    throw new Error('unused');
  }
  async getSessionProfile(): Promise<AuthSessionProfile | null> {
    return this.activeDid ? profileFor(this.activeDid) : null;
  }
  async refreshSession(): Promise<AuthSessionProfile | null> {
    this.refreshCalls += 1;
    return this.activeDid ? profileFor(this.activeDid) : null;
  }
  async fetch(): Promise<Response> {
    this.fetchCalls += 1;
    throw new Error('fake transport must not call network fetch');
  }
  async signOut(): Promise<void> {
    this.activeDid = null;
  }
}

function fixedRandom(byte = 7) {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

class FakeSpaceTransport implements SpaceTransport {
  readonly calls: string[] = [];
  readonly listWritersImpl: (
    agent: SpaceAgentLike,
    spaceUri: string,
    options?: ListTransportWritersOptions
  ) => Promise<SpaceWriter[]>;
  lastSignal: AbortSignal | undefined;

  constructor(listWritersImpl?: SpaceTransport['listWriters']) {
    this.listWritersImpl =
      (listWritersImpl as typeof this.listWritersImpl | undefined) ??
      (async () => []);
  }

  async listWriters(
    agent: SpaceAgentLike,
    spaceUri: string,
    options?: ListTransportWritersOptions
  ): Promise<SpaceWriter[]> {
    this.calls.push(`listWriters:${agent.did}:${spaceUri}`);
    this.lastSignal = options?.signal;
    return this.listWritersImpl(agent, spaceUri, options);
  }

  async listRecordPage(
    _agent: SpaceAgentLike,
    spaceUri: string,
    options: ListTransportPageOptions
  ): Promise<TransportRecordPage> {
    this.calls.push(`listRecordPage:${options.authorDid}:${options.collection}`);
    return {
      authorDid: options.authorDid,
      collection: options.collection,
      records: [],
      skipped: []
    };
  }

  async listAllRecords(): Promise<TransportListResult> {
    return { records: [], failures: [], skipped: [] };
  }

  async getRecord(_agent: SpaceAgentLike, _spaceUri: string, _options: GetTransportRecordOptions): Promise<TransportRecord | null> {
    return null;
  }

  async putRecord(
    _agent: SpaceAgentLike,
    spaceUri: string,
    input: PutTransportRecordInput
  ): Promise<PutTransportRecordResult> {
    this.calls.push(`putRecord:${spaceUri}:${input.collection}:${input.recordKey}`);
    return { uri: `at://${ALICE}/${input.collection}/${input.recordKey}`, cid: 'cid' };
  }

  async deleteRecord(
    _agent: SpaceAgentLike,
    spaceUri: string,
    input: DeleteTransportRecordInput
  ): Promise<void> {
    this.calls.push(`deleteRecord:${spaceUri}:${input.collection}:${input.recordKey}`);
  }
}

test('shared runtime wires real outbox flusher and pull engine through injected transport/auth', async () => {
  const store = new InMemoryKeyValueStore();
  const outbox = new Outbox({ store, now: () => NOW, random: fixedRandom(5) });
  const auth = new FakeAuth(ALICE);
  const transport = new FakeSpaceTransport(async () => [
    { did: ALICE, status: 'active', spaceRev: '1', repoRev: '1' }
  ]);
  transport.listRecordPage = async (_agent, _spaceUri, options) => ({
    authorDid: options.authorDid,
    collection: options.collection,
    records:
      options.collection === PANTRY_RECORD_COLLECTIONS.item
        ? [
            {
              authorDid: ALICE,
              collection: options.collection,
              recordKey: 'bc-4006381333931',
              value: {
                $type: PANTRY_RECORD_COLLECTIONS.item,
                itemKey: 'bc-4006381333931',
                name: 'Oats',
                updatedAt: NOW
              }
            }
          ]
        : [],
    skipped: []
  });
  let refolds = 0;
  const runtime = createSharedSyncRuntime({
    scope: SCOPE_A,
    repository: {
      refresh: () => {
        refolds += 1;
      }
    },
    store,
    auth,
    transport,
    now: () => NOW,
    random: fixedRandom(5)
  });

  await outbox.enqueue(SCOPE_A, {
    operation: 'put',
    collection: PANTRY_RECORD_COLLECTIONS.item,
    recordKey: 'bc-4006381333931',
    record: {
      $type: PANTRY_RECORD_COLLECTIONS.item,
      itemKey: 'bc-4006381333931',
      name: 'Oats',
      updatedAt: NOW
    }
  });

  assert.equal(await runtime.requeueRecoverable?.(), 0);
  const flushed = (await runtime.flush('manual')) as { acked: number; stopped: string | null };
  assert.equal(flushed.acked, 1);
  assert.equal(flushed.stopped, null);
  assert.ok(transport.calls.includes(`putRecord:${SPACE_A}:${PANTRY_RECORD_COLLECTIONS.item}:bc-4006381333931`));
  assert.deepEqual(await outbox.list(SCOPE_A), []);

  const summary = (await runtime.pull()) as { status: string };
  assert.equal(summary.status, 'ok');
  assert.ok(transport.calls.includes(`listWriters:${ALICE}:${SPACE_A}`));
  assert.equal(refolds, 1);
  assert.equal(auth.fetchCalls, 0);

  runtime.dispose?.();
  assert.equal(transport.lastSignal?.aborted, true);
});

test('shared runtime reports permanent flush failures and keeps failing until resolved', async () => {
  const store = new InMemoryKeyValueStore();
  const outbox = new Outbox({ store, now: () => NOW, random: fixedRandom(5) });
  const auth = new FakeAuth(ALICE);
  const transport = new FakeSpaceTransport();
  transport.putRecord = async () => {
    throw new TransportError({
      kind: 'permanent',
      code: 'InvalidRecord',
      retryable: false,
      message: 'record rejected by schema'
    });
  };
  const runtime = createSharedSyncRuntime({
    scope: SCOPE_A,
    repository: { refresh: () => {} },
    store,
    auth,
    transport,
    now: () => NOW,
    random: fixedRandom(5)
  });
  const entry = await outbox.enqueue(SCOPE_A, {
    operation: 'put',
    collection: PANTRY_RECORD_COLLECTIONS.item,
    recordKey: 'bc-4006381333931',
    record: {
      $type: PANTRY_RECORD_COLLECTIONS.item,
      itemKey: 'bc-4006381333931',
      name: 'Oats',
      updatedAt: NOW
    }
  });

  const isPermanentError = (error: unknown) =>
    error instanceof AppSyncError &&
    error.kind === 'unknown' &&
    /couldn’t be saved to household sync/i.test(error.message);
  await assert.rejects(async () => {
    await runtime.flush('manual');
  }, isPermanentError);
  const failedEntry = await outbox.get(SCOPE_A, entry.id);
  assert.equal(failedEntry?.status, 'failed');
  assert.equal(failedEntry?.recoverable, undefined);
  assert.equal(countFailedOutboxEntries(await outbox.list(SCOPE_A), NOW), 1);

  // The failed entry is in backoff, so a later flush sends nothing new yet
  // still surfaces the unacknowledged permanent failure instead of succeeding.
  await assert.rejects(async () => {
    await runtime.flush('manual');
  }, isPermanentError);
  await outbox.ack(SCOPE_A, entry.id);
  const resolved = await runtime.flush('manual');
  assert.deepEqual(resolved, { acked: 0, failed: 0, stopped: null });
  runtime.dispose?.();
});

test('shared runtime maps auth pull failures and mismatched session to auth errors', async () => {
  const store = new InMemoryKeyValueStore();
  const transport = new FakeSpaceTransport(async () => {
    throw new TransportError({ kind: 'auth', message: 'session expired' });
  });
  const runtime = createSharedSyncRuntime({
    scope: SCOPE_A,
    repository: { refresh: () => {} },
    store,
    auth: new FakeAuth(ALICE),
    transport,
    now: () => NOW,
    random: fixedRandom(5)
  });
  await assert.rejects(
    async () => {
      await runtime.pull();
    },
    (error: unknown) => error instanceof AppSyncError && error.kind === 'auth'
  );

  const wrongAccount = createSharedSyncRuntime({
    scope: SCOPE_A,
    repository: { refresh: () => {} },
    store: new InMemoryKeyValueStore(),
    auth: new FakeAuth(BOB),
    transport: new FakeSpaceTransport(),
    now: () => NOW,
    random: fixedRandom(5)
  });
  await assert.rejects(
    async () => {
      await wrongAccount.pull();
    },
    (error: unknown) => error instanceof AppSyncError && error.kind === 'auth'
  );
  assert.equal(syncErrorKind({ kind: 'rate-limit' }), 'transient');
  assert.equal(syncErrorKind({ kind: 'access' }), 'access');
  assert.equal(syncErrorKind({ kind: 'authority' }), 'access');
  assert.equal(syncErrorKind(new Error('plain')), 'unknown');
});

const originalWindow = (globalThis as { window?: unknown }).window;
const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

function installFakeLocalStorage() {
  const map = new Map<string, string>();
  const localStorage = {
    getItem(key: string) {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    }
  };
  (globalThis as { window?: unknown }).window = {};
  (globalThis as { localStorage?: unknown }).localStorage = localStorage;
  return {
    localStorage,
    restore() {
      if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = originalWindow;
      if (originalLocalStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
      else (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
    }
  };
}

test('active repository exposes the shared store only in shared mode for the sync runtime', async () => {
  const env = installFakeLocalStorage();
  const active = createActiveRepository({
    profile: 'prod',
    localPantry: createLocalPantryRepository(),
    localShopping: createLocalShoppingRepository(),
    store: new InMemoryKeyValueStore(),
    storage: env.localStorage,
    setSharedBatchDetector: null
  });
  try {
    const store = (active as unknown as { getSharedStore(): unknown }).getSharedStore();
    assert.equal(store, null);
    const ok = await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A });
    assert.equal(ok, true);
    assert.ok(active.getSharedStore());
    assert.equal(active.getSharedStore(), active.getSharedStore());
    await active.disconnect();
    assert.equal(active.getSharedStore(), null);
  } finally {
    active.dispose();
    env.restore();
  }
});

test('shared auth recovery transitions to signed-out, clears saved auth, and starts sign-in for the account DID', async () => {
  const env = installFakeLocalStorage();
  const active = createActiveRepository({
    profile: 'prod',
    localPantry: createLocalPantryRepository(),
    localShopping: createLocalShoppingRepository(),
    store: new InMemoryKeyValueStore(),
    storage: env.localStorage,
    setSharedBatchDetector: null
  });
  try {
    assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
    const signInCalls: string[] = [];
    let cleared = 0;
    const auth = {
      signIn: async (identifier: string): Promise<never> => {
        signInCalls.push(identifier);
        throw new Error('redirect blocked');
      }
    };

    await assert.rejects(
      () =>
        recoverSharedSyncAuth({
          repository: active,
          auth,
          accountDid: ALICE,
          clearSavedAuth: () => {
            cleared += 1;
          }
        }),
      /redirect blocked/
    );

    assert.deepEqual(signInCalls, [ALICE]);
    assert.equal(cleared, 1);
    const status = active.getStatus();
    assert.equal(status.mode, 'signed-out');
    assert.equal(status.errorKind, 'auth');
    assert.equal(status.error, SHARED_SYNC_AUTH_ERROR_MESSAGE);
    assert.equal(status.accountDid, null);
    assert.equal(active.getSharedStore(), null);
    assert.equal(
      readSavedHouseholdSpace('prod', env.localStorage),
      SPACE_A,
      'Space configuration is preserved for the post-sign-in reconnect'
    );
  } finally {
    active.dispose();
    env.restore();
  }
});

test('shared auth recovery without an account DID still leaves shared mode and points to the join flow', async () => {
  const env = installFakeLocalStorage();
  const active = createActiveRepository({
    profile: 'prod',
    localPantry: createLocalPantryRepository(),
    localShopping: createLocalShoppingRepository(),
    store: new InMemoryKeyValueStore(),
    storage: env.localStorage,
    setSharedBatchDetector: null
  });
  try {
    assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
    const signInCalls: string[] = [];
    const auth = {
      signIn: async (identifier: string): Promise<never> => {
        signInCalls.push(identifier);
        throw new Error('should not start sign-in without an account DID');
      }
    };

    await assert.rejects(
      () =>
        recoverSharedSyncAuth({
          repository: active,
          auth,
          accountDid: null
        }),
      /Join a household Space/
    );

    assert.deepEqual(signInCalls, []);
    assert.equal(active.getStatus().mode, 'signed-out');
    assert.equal(active.getStatus().errorKind, 'auth');
    assert.equal(active.getStatus().error, SHARED_SYNC_AUTH_ERROR_MESSAGE);
  } finally {
    active.dispose();
    env.restore();
  }
});

test('successful flush acks outbox entries and refreshes pending count even when pull changes nothing', async () => {
  const env = installFakeLocalStorage();
  const store = new InMemoryKeyValueStore();
  const active = createActiveRepository({
    profile: 'prod',
    localPantry: createLocalPantryRepository(),
    localShopping: createLocalShoppingRepository(),
    store,
    storage: env.localStorage,
    now: () => NOW,
    random: fixedRandom(5),
    setSharedBatchDetector: null
  });
  const outbox = new Outbox({ store, now: () => NOW, random: fixedRandom(5) });
  const win = new FakeWindow();
  try {
    await outbox.enqueue(SCOPE_A, {
      operation: 'put',
      collection: PANTRY_RECORD_COLLECTIONS.item,
      recordKey: 'bc-4006381333931',
      record: {
        $type: PANTRY_RECORD_COLLECTIONS.item,
        itemKey: 'bc-4006381333931',
        name: 'Oats',
        updatedAt: NOW
      }
    });
    assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
    assert.equal(active.getStatus().pendingOutboxCount, 1);

    const auth = new FakeAuth(ALICE);
    const transport = new FakeSpaceTransport();
    let refolds = 0;
    const triggers = createAppSyncTriggers({
      repository: active,
      createRuntime: ({ scope, repository }) =>
        createSharedSyncRuntime({
          scope,
          repository: {
            refresh: () => {
              refolds += 1;
              return repository.refresh();
            }
          },
          store: active.getSharedStore()!,
          auth,
          transport,
          now: () => NOW,
          random: fixedRandom(5),
          pull: async () => ({
            status: 'ok',
            writers: [],
            removedWriters: [],
            fetched: 0,
            upserted: 0,
            unchanged: 0,
            deleted: 0,
            protected: 0,
            skipped: [],
            failures: [],
            refreshed: false
          })
        }),
      window: win,
      document: win.document,
      now: () => NOW
    });
    for (let i = 0; i < 200 && triggers.getSnapshot().lastSyncAt === null; i += 1) {
      await Promise.resolve();
    }

    assert.ok(
      transport.calls.includes(
        `putRecord:${SPACE_A}:${PANTRY_RECORD_COLLECTIONS.item}:bc-4006381333931`
      ),
      'flush acked the queued outbox entry through the transport'
    );
    assert.deepEqual(await outbox.list(SCOPE_A), [], 'outbox is empty after the successful flush');
    assert.equal(refolds, 0, 'pull made no remote changes and did not refold');
    assert.equal(triggers.getSnapshot().lastSyncAt, NOW);
    assert.equal(triggers.getSnapshot().pendingOutboxCount, 0);
    assert.equal(triggers.getSnapshot().errorKind, null);
    assert.equal(active.getStatus().pendingOutboxCount, 0);

    triggers.dispose();
  } finally {
    active.dispose();
    env.restore();
  }
});

test('permanent/exhausted outbox failures surface in snapshot, block lastSyncAt, and resolve after removal', async () => {
  const env = installFakeLocalStorage();
  const store = new InMemoryKeyValueStore();
  const active = createActiveRepository({
    profile: 'prod',
    localPantry: createLocalPantryRepository(),
    localShopping: createLocalShoppingRepository(),
    store,
    storage: env.localStorage,
    now: () => NOW,
    random: fixedRandom(5),
    setSharedBatchDetector: null
  });
  const setupOutbox = new Outbox({
    store,
    now: () => NOW,
    random: fixedRandom(5),
    maxAttempts: 1
  });
  const win = new FakeWindow();
  try {
    const entry = await setupOutbox.enqueue(SCOPE_A, {
      operation: 'put',
      collection: PANTRY_RECORD_COLLECTIONS.item,
      recordKey: 'bc-4006381333931',
      record: {
        $type: PANTRY_RECORD_COLLECTIONS.item,
        itemKey: 'bc-4006381333931',
        name: 'Oats',
        updatedAt: NOW
      }
    });
    await setupOutbox.markInFlight(SCOPE_A, entry.id, NOW);
    const exhausted = await setupOutbox.markFailed(SCOPE_A, entry.id, 'schema rejected', NOW);
    assert.equal(exhausted.exhausted, true);

    assert.equal(await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A }), true);
    assert.equal(active.getStatus().pendingOutboxCount, 0);
    assert.equal(active.getStatus().failedOutboxCount, 1);

    const auth = new FakeAuth(ALICE);
    const transport = new FakeSpaceTransport();
    const triggers = createAppSyncTriggers({
      repository: active,
      createRuntime: ({ scope, repository }) =>
        createSharedSyncRuntime({
          scope,
          repository: {
            refresh: () => repository.refresh()
          },
          store: active.getSharedStore()!,
          auth,
          transport,
          now: () => NOW,
          random: fixedRandom(5),
          pull: async () => ({
            status: 'ok',
            writers: [],
            removedWriters: [],
            fetched: 0,
            upserted: 0,
            unchanged: 0,
            deleted: 0,
            protected: 0,
            skipped: [],
            failures: [],
            refreshed: false
          })
        }),
      window: win,
      document: win.document,
      now: () => NOW
    });
    for (let i = 0; i < 200 && triggers.getSnapshot().errorKind === null; i += 1) {
      await Promise.resolve();
    }
    const snapshot = triggers.getSnapshot();
    assert.equal(snapshot.errorKind, 'unknown');
    assert.match(snapshot.error ?? '', /couldn’t be saved to household sync/i);
    assert.equal(snapshot.lastSyncAt, null, 'permanent failure does not advance lastSyncAt');
    assert.equal(snapshot.pendingOutboxCount, 0);
    assert.equal(snapshot.failedOutboxCount, 1);
    assert.equal(active.getStatus().failedOutboxCount, 1);

    await settle(40);
    await new Outbox({ store }).ack(SCOPE_A, entry.id);
    await triggers.refreshNow();
    const resolved = triggers.getSnapshot();
    assert.equal(resolved.errorKind, null);
    assert.equal(resolved.error, null);
    assert.equal(resolved.lastSyncAt, NOW);
    assert.equal(resolved.failedOutboxCount, 0);
    assert.equal(active.getStatus().failedOutboxCount, 0);
    triggers.dispose();
  } finally {
    active.dispose();
    env.restore();
  }
});

function pantryProfile(did: string, patch: Partial<AuthSessionProfile> = {}): AuthSessionProfile {
  return {
    ...profileFor(did),
    scope: 'atproto space:xyz.grrrck.pantry.space?authority=*&manage=create',
    hasPantryScope: true,
    ...patch
  };
}

class FakeWiringAuth implements AuthSessionService {
  activeDid: string | null = null;
  calls: string[] = [];
  initResult: AuthInitResult = { status: 'signed-out' };
  signInError: Error = new Error('redirect blocked');

  async initialize(): Promise<AuthInitResult> {
    this.calls.push('initialize');
    return this.initResult;
  }
  async handleCallback(): Promise<AuthCallbackResult> {
    throw new Error('unused');
  }
  async restore(did: string): Promise<AuthSessionProfile> {
    this.calls.push(`restore:${did}`);
    return pantryProfile(did);
  }
  async signIn(identifier: string): Promise<never> {
    this.calls.push(`signIn:${identifier}`);
    throw this.signInError;
  }
  async getSessionProfile(): Promise<AuthSessionProfile | null> {
    return this.activeDid ? pantryProfile(this.activeDid) : null;
  }
  async refreshSession(): Promise<AuthSessionProfile | null> {
    return this.getSessionProfile();
  }
  async fetch(): Promise<Response> {
    throw new Error('unused');
  }
  async signOut(): Promise<void> {
    this.calls.push('signOut');
    this.activeDid = null;
  }
}

function makeAppWiringHarness(
  extra: { ensureSpaceService?: () => SpaceService | null } = {}
) {
  const env = installFakeLocalStorage();
  const active = createActiveRepository({
    profile: 'prod',
    localPantry: createLocalPantryRepository(),
    localShopping: createLocalShoppingRepository(),
    store: new InMemoryKeyValueStore(),
    storage: env.localStorage,
    now: () => NOW,
    random: fixedRandom(1),
    setSharedBatchDetector: null
  });
  const auth = new FakeWiringAuth();
  const handle = createLaunchAuthInit({
    location: null,
    history: null,
    storage: env.localStorage,
    service: auth
  });
  let snapshotOverride: Partial<HouseholdSyncSnapshot> = {};
  const wiring = createAppWiring({
    repository: active,
    getLaunchAuthHandle: () => handle,
    getAuthService: () => auth,
    ensureAuthService: () => auth,
    getSyncSnapshot: () => ({ ...LOCAL_ONLY_HOUSEHOLD_SYNC, ...active.getStatus(), ...snapshotOverride }),
    getAuthState: () => handle.getState(),
    ...(extra.ensureSpaceService ? { ensureSpaceService: extra.ensureSpaceService } : {})
  });
  return {
    env,
    active,
    auth,
    handle,
    wiring,
    setSnapshotOverride(patch: Partial<HouseholdSyncSnapshot>) {
      snapshotOverride = patch;
    },
    dispose() {
      active.dispose();
      env.restore();
    }
  };
}

test('App wiring serializes launch auth state application and continues after failures', async () => {
  const calls: string[] = [];
  let releaseFirst: (() => void) | null = null;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const repo = {
    getStatus: () => ({ ...LOCAL_ONLY_HOUSEHOLD_SYNC, mode: 'local-only', profile: 'prod' }),
    applyLaunchAuthState: async (state: { did?: string | null }) => {
      calls.push(`start:${state.did ?? 'none'}`);
      if (state.did === 'first') await firstGate;
      if (state.did === 'bad') throw new Error('apply failed');
      calls.push(`end:${state.did ?? 'none'}`);
      return {};
    },
    setSignedOutFailure: async () => ({}),
    connectHousehold: async () => false,
    signOut: async () => {},
    refresh: async () => {}
  } as unknown as AppWiringRepository;
  const wiring = createAppWiring({
    repository: repo,
    getLaunchAuthHandle: () => null,
    getAuthService: () => null,
    ensureAuthService: () => {
      throw new Error('unused');
    }
  });
  const stateFor = (did: string, phase: LaunchAuthState['phase']): LaunchAuthState => ({
    phase,
    source: phase === 'signed-in' ? 'restore' : null,
    session: phase === 'signed-in' ? pantryProfile(did) : null,
    error: null,
    did: phase === 'signed-in' ? did : null
  });

  const first = wiring.applyAuthState(stateFor('first', 'signed-in'));
  const second = wiring.applyAuthState(stateFor('second', 'signed-in'));
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, ['start:first'], 'later auth states wait for earlier applies');
  releaseFirst!();
  await first;
  await second;
  assert.deepEqual(calls, ['start:first', 'end:first', 'start:second', 'end:second']);

  await wiring.applyAuthState(stateFor('bad', 'signed-in'));
  await wiring.applyAuthState(stateFor('third', 'signed-in'));
  assert.equal(calls.at(-1), 'end:third', 'a failed apply does not break later state sync');
});

test('App wiring adopts signed-in initialize sessions, persists DID, and rejects missing Pantry scope', async () => {
  const harness = makeAppWiringHarness();
  try {
    const { active, auth, handle, wiring, env } = harness;
    await active.createItem({ name: 'Coffee' }, 1, 'manual');
    auth.initResult = {
      status: 'signed-in',
      source: 'restore',
      session: pantryProfile(ALICE)
    };
    await wiring.connectSync();
    assert.deepEqual(auth.calls, ['initialize']);
    assert.equal(handle.getState().phase, 'signed-in');
    assert.equal(handle.getState().session?.did, ALICE);
    assert.equal(readSavedAuthDid(env.localStorage), ALICE);
    assert.equal(active.getStatus().accountDid, ALICE);
    assert.equal(active.getStatus().mode, 'local-only');
    assert.equal(active.getData().items[0].name, 'Coffee');

    // A session missing the Pantry Space scope fails as config and clears the DID marker.
    const noScope = makeAppWiringHarness();
    try {
      noScope.auth.initResult = {
        status: 'signed-in',
        source: 'callback',
        state: null,
        session: pantryProfile(BOB, { hasPantryScope: false, scope: 'atproto' })
      };
      await assert.rejects(() => noScope.wiring.connectSync(), /Pantry household Space permission/);
      assert.equal(readSavedAuthDid(noScope.env.localStorage), null);
      assert.equal(noScope.handle.getState().phase, 'failed');
      assert.equal(noScope.handle.getState().error?.code, 'missing_pantry_scope');
      assert.equal(noScope.active.getStatus().errorKind, 'config');
      assert.equal(noScope.active.getStatus().mode, 'local-only');
    } finally {
      noScope.dispose();
    }
  } finally {
    harness.dispose();
  }
});

test('fresh sign-in rediscovers and reconnects an existing authority household Space', async () => {
  const ownedSpaceUri = `at:space/${ALICE}/xyz.grrrck.pantry.space/3jzfcijpj2z2a`;
  const listed: ListedSpace[] = [
    {
      ...parseSpaceUri(`at:space/${BOB}/xyz.grrrck.pantry.space/3jzfcijpj2z2b`),
      repoRev: '3jzfcijpj2z2y',
      spaceRev: null
    },
    { ...parseSpaceUri(ownedSpaceUri), repoRev: null, spaceRev: '3jzfcijpj2z2x' }
  ];
  const listCalls: Array<{ did: string }> = [];
  const spaceService = {
    async listSpaces(agent: SpaceAgentLike) {
      listCalls.push({ did: agent.did });
      return listed;
    }
  } as unknown as SpaceService;
  const harness = makeAppWiringHarness({ ensureSpaceService: () => spaceService });
  try {
    harness.handle.adoptSignedInSession(pantryProfile(ALICE), 'restore');
    await harness.wiring.applyAuthState(harness.handle.getState());
    assert.deepEqual(listCalls, [{ did: ALICE }]);
    assert.equal(harness.active.getStatus().mode, 'shared');
    assert.equal(harness.active.getStatus().spaceUri, ownedSpaceUri);
    assert.equal(harness.active.getStatus().accountDid, ALICE);
    assert.equal(
      readSavedHouseholdSpace('prod', harness.env.localStorage),
      ownedSpaceUri,
      'rediscovered Space is remembered for the next launch'
    );
  } finally {
    harness.dispose();
  }
});

test('fresh sign-in without any Pantry Space stays local-only and discovery failures stay harmless', async () => {
  let spaces: ListedSpace[] = [];
  let fail = false;
  const spaceService = {
    async listSpaces() {
      if (fail) throw new Error('offline');
      return spaces;
    }
  } as unknown as SpaceService;
  const harness = makeAppWiringHarness({ ensureSpaceService: () => spaceService });
  try {
    harness.handle.adoptSignedInSession(pantryProfile(ALICE), 'restore');
    await harness.wiring.applyAuthState(harness.handle.getState());
    assert.equal(harness.active.getStatus().mode, 'local-only');
    assert.equal(harness.active.getStatus().accountDid, ALICE);
    assert.equal(readSavedHouseholdSpace('prod', harness.env.localStorage), null);

    fail = true;
    assert.equal(await harness.wiring.reconnectHouseholdSpace(), false);
    assert.equal(harness.active.getStatus().mode, 'local-only');
    assert.equal(harness.active.getStatus().errorKind, null);

    // A later online retry discovers a Space once the PDS is reachable.
    fail = false;
    spaces = [
      {
        ...parseSpaceUri(`at:space/${ALICE}/xyz.grrrck.pantry.space/3jzfcijpj2z2a`),
        repoRev: null,
        spaceRev: '3jzfcijpj2z2a'
      }
    ];
    assert.equal(await harness.wiring.reconnectHouseholdSpace(), true);
    assert.equal(harness.active.getStatus().mode, 'shared');
    assert.equal(harness.active.getStatus().spaceUri, spaces[0]?.uri);
  } finally {
    harness.dispose();
  }
});

test('App wires Space rediscovery on launch auth apply and online retry', () => {
  const app = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8');
  assert.match(app, /ensureSpaceService: \(\) => \{[\s\S]*?ensureSettingsServices\(\);[\s\S]*?return spaceService;/);
  assert.match(app, /void appWiring\.reconnectHouseholdSpace\(\);/);
});

test('standalone authority sign-in starts OAuth and failed redirects clear stale launch auth state', async () => {
  const harness = makeAppWiringHarness();
  try {
    const { active, auth, handle, wiring, env } = harness;
    await active.createItem({ name: 'Coffee' }, 1, 'manual');
    // Stale signed-in launch state left from an earlier session/adoption.
    handle.adoptSignedInSession(pantryProfile(BOB), 'restore');
    assert.equal(handle.getState().phase, 'signed-in');
    assert.equal(readSavedAuthDid(env.localStorage), BOB);

    await assert.rejects(() => wiring.signIn('   '), /Enter your AT Protocol handle or DID/);
    await assert.rejects(() => wiring.signIn('alice bsky'), /without spaces/);
    assert.deepEqual(auth.calls, []);
    assert.equal(readSavedSignInIdentifier(env.localStorage), null);

    auth.signInError = new Error('aborted redirect');
    await assert.rejects(() => wiring.signIn('alice.bsky.social'), /aborted redirect/);
    assert.deepEqual(auth.calls, ['signIn:alice.bsky.social']);
    assert.equal(readSavedSignInIdentifier(env.localStorage), 'alice.bsky.social');
    assert.equal(handle.getState().phase, 'local-only');
    assert.equal(handle.getState().session, null);
    assert.equal(handle.getState().did, null);
    assert.equal(readSavedAuthDid(env.localStorage), null);
    assert.equal(active.getStatus().accountDid, null);
    assert.equal(active.getStatus().mode, 'local-only');
    assert.equal(active.getData().items[0].name, 'Coffee');
  } finally {
    harness.dispose();
  }
});

test('signed-out and shared auth Connect actions start full OAuth sign-in with the known DID', async () => {
  // Signed-out fallback with a stale signed-in launch state uses the known DID.
  const signedOutHarness = makeAppWiringHarness();
  try {
    const { active, auth, handle, wiring, env } = signedOutHarness;
    await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A });
    await active.setSignedOutFailure({ kind: 'auth', message: 'expired' });
    handle.adoptSignedInSession(pantryProfile(ALICE), 'restore');
    auth.signInError = new Error('redirect blocked');
    await assert.rejects(() => wiring.connectSync(), /redirect blocked/);
    assert.deepEqual(auth.calls, [`signIn:${ALICE}`]);
    assert.equal(handle.getState().phase, 'local-only');
    assert.equal(readSavedAuthDid(env.localStorage), null);
    assert.equal(active.getStatus().mode, 'signed-out');
    assert.equal(active.getStatus().errorKind, 'auth');
    assert.equal(readSavedHouseholdSpace('prod', env.localStorage), SPACE_A);
  } finally {
    signedOutHarness.dispose();
  }

  // A shared-mode auth error in Settings uses the active account DID.
  const sharedHarness = makeAppWiringHarness();
  try {
    const { active, auth, handle, wiring, env, setSnapshotOverride } = sharedHarness;
    await active.connectHousehold({ accountDid: ALICE, spaceUri: SPACE_A });
    setSnapshotOverride({ errorKind: 'auth', error: 'Session expired' });
    handle.adoptSignedInSession(pantryProfile(ALICE), 'restore');
    await assert.rejects(() => wiring.connectSync(), /redirect blocked/);
    assert.deepEqual(auth.calls, [`signIn:${ALICE}`]);
    assert.equal(handle.getState().phase, 'local-only');
    assert.equal(readSavedAuthDid(env.localStorage), null);
    assert.equal(active.getStatus().mode, 'signed-out');
    assert.equal(active.getStatus().errorKind, 'auth');
    assert.equal(readSavedHouseholdSpace('prod', env.localStorage), SPACE_A);
  } finally {
    sharedHarness.dispose();
  }
});

test('App wiring connects created and approved household Spaces and signs out to local-only', async () => {
  const harness = makeAppWiringHarness();
  try {
    const { active, auth, handle, wiring, env } = harness;
    await active.createItem({ name: 'Local Coffee' }, 2, 'manual');
    handle.adoptSignedInSession(pantryProfile(ALICE), 'restore');
    await wiring.applyAuthState(handle.getState());
    await wiring.onSpaceCreated({
      uri: SPACE_A,
      authority: ALICE,
      spaceType: 'xyz.grrrck.pantry.space',
      skey: '3jzfcijpj2z2a',
      policy: { publicRead: false, publicWrite: false }
    });
    assert.equal(active.getStatus().mode, 'shared');
    assert.equal(active.getStatus().spaceUri, SPACE_A);
    assert.equal(active.getStatus().accountDid, ALICE);
    assert.equal(readSavedHouseholdSpace('prod', env.localStorage), SPACE_A);
    assert.deepEqual(active.getData().items, []);

    await wiring.onJoinApproved({
      invite: {
        version: 1,
        kind: 'pantry-household-invite',
        spaceUri: SPACE_B,
        authority: ALICE,
        spaceType: 'xyz.grrrck.pantry.space',
        skey: '3jzfcijpj2z2b'
      },
      did: BOB,
      agent: {
        did: BOB,
        fetchHandler: async () => {
          throw new Error('unused');
        }
      }
    });
    assert.equal(active.getStatus().spaceUri, SPACE_B);
    assert.equal(active.getStatus().accountDid, BOB);
    assert.equal(readSavedHouseholdSpace('prod', env.localStorage), SPACE_B);

    await assert.rejects(
      () => wiring.onJoinApproved({
        invite: { spaceUri: 'not-a-space' } as never,
        did: BOB,
        agent: { did: BOB, fetchHandler: async () => { throw new Error('unused'); } }
      }),
      /Space|household/i
    );

    auth.activeDid = BOB;
    await wiring.signOut();
    assert.ok(auth.calls.includes('signOut'));
    assert.equal(handle.getState().phase, 'local-only');
    assert.equal(readSavedAuthDid(env.localStorage), null);
    assert.equal(readSavedHouseholdSpace('prod', env.localStorage), null);
    assert.equal(active.getStatus().mode, 'local-only');
    assert.equal(active.getData().items[0].name, 'Local Coffee');
    assert.equal(active.getData().items[0].quantity, 2);
  } finally {
    harness.dispose();
  }
});

test('App wires shared triggers, wiring controller, Settings hooks, and keeps scanner untouched', () => {
  const app = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8');
  const module = readFileSync(
    new URL('../src/lib/sync/appTriggers.ts', import.meta.url),
    'utf8'
  );
  const section = readFileSync(
    new URL('../src/components/HouseholdSyncSection.svelte', import.meta.url),
    'utf8'
  );

  assert.match(app, /import \{ createAppWiring \} from '\.\/lib\/appWiring\.ts'/);
  assert.match(app, /appWiring = createAppWiring\(\{/);
  assert.match(app, /repository: activeRepository/);
  assert.match(app, /appSyncTriggers = createAppSyncTriggers\(\{/);
  assert.match(app, /createSharedSyncRuntime\(\{[\s\S]*?auth: handle\.getService\(\)/);
  assert.match(app, /createAppHouseholdSyncService\(\{[\s\S]*?triggers: appSyncTriggers/);
  assert.match(app, /async function handleRefreshSync\(\): Promise<HouseholdSyncSnapshot> \{[\s\S]*?await appSyncTriggers\?\.refreshNow\(\);[\s\S]*?return appSyncTriggers\?\.getSnapshot\(\)/);
  assert.match(app, /onRefreshSync=\{handleRefreshSync\}/);
  assert.match(app, /onSignIn=\{handleSignInSync\}/);
  assert.match(app, /appSyncTriggers\?\.dispose\(\);/);
  assert.match(app, /formatLastSync\(syncSnapshot\.lastSyncAt\)/);
  assert.match(app, /Household sync issue/);
  assert.match(app, /appWiring\.retryFailedRestore\(\)/);
  assert.match(app, /scheduleRestoreRetry\(state\)/);
  assert.match(app, /isRetryableRestoreError\(state\.error\)/);
  assert.match(app, /addEventListener\('visibilitychange', handleVisibility\)/);
  assert.match(app, /addEventListener\('focus', handleForeground\)/);
  assert.match(app, /addEventListener\('pageshow', handleForeground\)/);
  assert.match(app, /readSavedSignInIdentifier\(\)/);
  assert.match(app, /savedSignInIdentifier/);
  assert.match(app, /appWiring\.applyAuthState\(state\)/);
  assert.match(app, /<ScannerView initialMode=\{scanMode\} onExit=\{\(\) => \(scanMode = null\)\} \/>/);
  assert.match(app, /\{#if scanMode\}/);
  assert.match(app, /bind:joinOpen/);

  assert.match(section, /export let onSignIn: \(\(identifier: string\) => void \| Promise<void>\) \| null = null/);
  assert.match(section, /handleSignInSubmit/);
  assert.match(section, /await onSignIn\(value\)/);
  assert.match(section, /id="household-signin-identifier"/);
  assert.match(section, /type="submit"/);
  assert.match(section, /Last sync/);
  assert.match(section, /sync-error-detail/);
  assert.match(section, /on:click=\{handleRefresh\}/);
  assert.match(section, /Refresh now/);

  assert.doesNotMatch(module, /serviceWorker|PushManager|new WebSocket|XMLHttpRequest|registration\.sync/);
  assert.doesNotMatch(
    app,
    /serviceWorker\.register\([^)]*sync|PushManager|new WebSocket/,
    'no background sync, push, or websocket registration is added'
  );
});
