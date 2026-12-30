import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createPwaUpdateController,
  type PwaUpdateEnvironment,
  type ServiceWorkerContainerLike,
  type ServiceWorkerRegistrationLike
} from '../src/lib/pwaUpdate.ts';

class FakeServiceWorker implements ServiceWorkerContainerLike {
  controller: unknown = { id: 'old' };
  readonly listeners = new Map<string, Set<() => void>>();
  registerCalls: Array<{ scriptURL: string; options?: { updateViaCache?: string } }> = [];
  updateCalls = 0;
  updateError: unknown = undefined;
  registration: ServiceWorkerRegistrationLike = {
    update: async () => {
      this.updateCalls += 1;
      if (this.updateError !== undefined) throw this.updateError;
    }
  };

  async register(scriptURL: string, options?: { updateViaCache?: 'all' | 'imports' | 'none' }) {
    this.registerCalls.push({ scriptURL, options });
    return this.registration;
  }

  addEventListener(type: 'controllerchange', listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: 'controllerchange', listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
}

function makeEnvironment(overrides: Partial<PwaUpdateEnvironment> = {}) {
  const sw = new FakeServiceWorker();
  const visibilityListeners = new Set<() => void>();
  const focusListeners = new Set<() => void>();
  let visible = true;
  let reloads = 0;
  const env: PwaUpdateEnvironment = {
    serviceWorker: sw,
    isVisible: () => visible,
    onVisibilityChange: (listener) => {
      visibilityListeners.add(listener);
      return () => visibilityListeners.delete(listener);
    },
    onFocus: (listener) => {
      focusListeners.add(listener);
      return () => focusListeners.delete(listener);
    },
    reload: () => {
      reloads += 1;
    },
    ...overrides
  };
  return {
    env,
    sw,
    get reloads() {
      return reloads;
    },
    setVisible(next: boolean) {
      visible = next;
    },
    fireVisibility() {
      for (const listener of [...visibilityListeners]) listener();
    },
    fireFocus() {
      for (const listener of [...focusListeners]) listener();
    },
    listenerCounts() {
      return { visibility: visibilityListeners.size, focus: focusListeners.size };
    }
  };
}

test('registers the service worker with updateViaCache none and checks on start', async () => {
  const harness = makeEnvironment();
  const controller = createPwaUpdateController(harness.env);
  await controller.start();
  assert.deepEqual(harness.sw.registerCalls, [
    { scriptURL: '/sw.js', options: { updateViaCache: 'none' } }
  ]);
  assert.equal(harness.sw.updateCalls, 1);
  assert.equal(harness.reloads, 0);
});

test('does not reload on first install, then reloads once when an updated worker takes control', async () => {
  const harness = makeEnvironment();
  harness.sw.controller = null;
  const controller = createPwaUpdateController(harness.env);
  await controller.start();
  harness.sw.emit('controllerchange');
  assert.equal(harness.reloads, 0, 'first install must not trigger reload');
  harness.sw.emit('controllerchange');
  assert.equal(harness.reloads, 1, 'a later controller change reloads once');
  harness.sw.emit('controllerchange');
  assert.equal(harness.reloads, 1, 'repeated controller change does not reload again');
});

test('foreground visibility and focus check for updates only while visible; errors are swallowed', async () => {
  const harness = makeEnvironment();
  const controller = createPwaUpdateController(harness.env);
  await controller.start();
  assert.equal(harness.sw.updateCalls, 1);

  harness.fireVisibility();
  harness.fireFocus();
  assert.equal(harness.sw.updateCalls, 3);

  harness.setVisible(false);
  harness.fireVisibility();
  harness.fireFocus();
  assert.equal(harness.sw.updateCalls, 3);

  harness.setVisible(true);
  harness.sw.updateError = new Error('offline');
  harness.fireFocus();
  assert.equal(harness.sw.updateCalls, 4);

  controller.dispose();
  harness.fireVisibility();
  harness.fireFocus();
  assert.equal(harness.sw.updateCalls, 4);
  assert.deepEqual(harness.listenerCounts(), { visibility: 0, focus: 0 });
  assert.equal(harness.sw.listeners.get('controllerchange')?.size ?? 0, 0);
});

test('a controller change while hidden reloads when the app becomes visible', async () => {
  const harness = makeEnvironment();
  const controller = createPwaUpdateController(harness.env);
  await controller.start();
  harness.setVisible(false);
  harness.sw.emit('controllerchange');
  assert.equal(harness.reloads, 0);
  harness.setVisible(true);
  harness.fireVisibility();
  assert.equal(harness.reloads, 1);
  harness.fireFocus();
  assert.equal(harness.reloads, 1);
  controller.dispose();
});

test('registration failure disposes listeners and propagates to caller', async () => {
  const harness = makeEnvironment();
  let attempts = 0;
  harness.sw.register = async () => {
    attempts += 1;
    throw new Error('registration blocked');
  };
  const controller = createPwaUpdateController(harness.env);
  await assert.rejects(() => controller.start(), /registration blocked/);
  assert.deepEqual(harness.listenerCounts(), { visibility: 0, focus: 0 });
  await controller.start();
  assert.equal(attempts, 1);
});

test('main.ts uses the update controller only in production service-worker environments', () => {
  const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.match(source, /import \{ createPwaUpdateController \} from '\.\/lib\/pwaUpdate'/);
  assert.match(source, /'serviceWorker' in navigator && import\.meta\.env\.PROD/);
  assert.match(source, /createPwaUpdateController\(\{/);
  const moduleSource = readFileSync(new URL('../src/lib/pwaUpdate.ts', import.meta.url), 'utf8');
  assert.match(moduleSource, /updateViaCache: 'none'/);
  assert.match(moduleSource, /controllerchange/);
});
