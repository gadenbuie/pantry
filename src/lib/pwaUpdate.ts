/**
 * Small, testable coordinator for keeping an installed PWA on the current
 * build. It registers the service worker without HTTP caching, asks for an
 * update when the app launches or returns to the foreground, and reloads once
 * when a newly activated worker takes control (never on the first install).
 *
 * All browser APIs are injected so this module stays pure and Node-testable.
 */
export interface ServiceWorkerRegistrationLike {
  update?(): Promise<unknown>;
}

export interface ServiceWorkerContainerLike {
  readonly controller: unknown;
  register(
    scriptURL: string,
    options?: { updateViaCache?: 'all' | 'imports' | 'none' }
  ): Promise<ServiceWorkerRegistrationLike>;
  addEventListener(type: 'controllerchange', listener: () => void): void;
  removeEventListener(type: 'controllerchange', listener: () => void): void;
}

export interface PwaUpdateEnvironment {
  serviceWorker: ServiceWorkerContainerLike;
  isVisible(): boolean;
  onVisibilityChange(listener: () => void): () => void;
  onFocus(listener: () => void): () => void;
  reload(): void;
  scriptUrl?: string;
}

export interface PwaUpdateController {
  start(): Promise<void>;
  dispose(): void;
}

export function createPwaUpdateController(
  environment: PwaUpdateEnvironment
): PwaUpdateController {
  const scriptUrl = environment.scriptUrl ?? '/sw.js';
  let registration: ServiceWorkerRegistrationLike | null = null;
  let hadController = Boolean(environment.serviceWorker.controller);
  let reloaded = false;
  let reloadPending = false;
  let disposed = false;
  let started = false;
  let offVisibility: (() => void) | null = null;
  let offFocus: (() => void) | null = null;

  function reloadOnce(): void {
    if (disposed || !hadController || reloaded) return;
    if (!environment.isVisible()) {
      reloadPending = true;
      return;
    }
    reloaded = true;
    reloadPending = false;
    environment.reload();
  }

  function onControllerChange(): void {
    if (disposed) return;
    if (!hadController) {
      // The first install claims the page; no reload is needed or wanted.
      hadController = true;
      return;
    }
    reloadOnce();
  }

  function checkForUpdate(): void {
    if (disposed || !registration || typeof registration.update !== 'function') return;
    if (!environment.isVisible()) return;
    try {
      const pending = registration.update();
      if (pending && typeof pending.catch === 'function') pending.catch(() => undefined);
    } catch {
      // Update checks are best-effort and must never break local operation.
    }
  }

  function onForeground(): void {
    if (disposed || !environment.isVisible()) return;
    if (reloadPending) {
      reloadOnce();
      return;
    }
    checkForUpdate();
  }

  return {
    async start(): Promise<void> {
      if (disposed || started) return;
      started = true;
      hadController = Boolean(environment.serviceWorker.controller);
      environment.serviceWorker.addEventListener('controllerchange', onControllerChange);
      offVisibility = environment.onVisibilityChange(onForeground);
      offFocus = environment.onFocus(onForeground);
      try {
        registration = await environment.serviceWorker.register(scriptUrl, {
          updateViaCache: 'none'
        });
      } catch (error) {
        this.dispose();
        throw error;
      }
      checkForUpdate();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      environment.serviceWorker.removeEventListener('controllerchange', onControllerChange);
      offVisibility?.();
      offVisibility = null;
      offFocus?.();
      offFocus = null;
      registration = null;
    }
  };
}
