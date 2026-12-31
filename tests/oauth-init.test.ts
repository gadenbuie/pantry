import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  clearSavedAuthDid,
  createLaunchAuthInit,
  detectOAuthCallback,
  getAppLaunchAuth,
  isRetryableRestoreError,
  readSavedAuthDid,
  readSavedSignInIdentifier,
  restoreRetryDelayMs,
  saveAuthDid,
  saveSignInIdentifier,
  startAppLaunchAuth,
  stripOAuthCallbackUrl,
  type AuthStorageLike,
  type LaunchAuthLogEntry,
  type OAuthCallbackHistory,
  type OAuthCallbackLocation
} from '../src/lib/atproto/init.ts';
import {
  AuthError,
  type AuthCallbackResult,
  type AuthInitResult,
  type AuthSessionProfile,
  type AuthSessionService,
  type RestoreOptions
} from '../src/lib/atproto/oauth.ts';
import { PANTRY_PUBLIC_ORIGIN } from '../src/lib/atproto/config.ts';
import { STORAGE_KEYS } from '../src/lib/profile.ts';

const DID = 'did:plc:pantriinituser1234567890';
const REPO_ROOT = resolve(import.meta.dirname, '..');

interface ServiceCall {
  method: string;
  args: unknown[];
}

function makeProfile(did = DID, overrides: Partial<AuthSessionProfile> = {}): AuthSessionProfile {
  return {
    did,
    sub: did,
    issuer: 'https://bsky.social',
    audience: 'https://pds.example',
    scope: 'atproto space:xyz.grrrck.pantry.space?authority=*&manage=create',
    hasPantryScope: true,
    expiresAt: Date.now() + 60_000,
    expired: false,
    ...overrides
  };
}

class FakeAuthService implements AuthSessionService {
  calls: ServiceCall[] = [];
  activeDidValue: string | null = null;
  callbackResult: AuthCallbackResult = { session: makeProfile(), state: 'saved-state' };
  callbackError: unknown = null;
  restoreResult: AuthSessionProfile = makeProfile();
  restoreError: unknown = null;

  get activeDid(): string | null {
    return this.activeDidValue;
  }

  async initialize(): Promise<AuthInitResult> {
    this.calls.push({ method: 'initialize', args: [] });
    return { status: 'signed-out' };
  }

  async handleCallback(params?: URLSearchParams | null): Promise<AuthCallbackResult> {
    this.calls.push({ method: 'handleCallback', args: [params] });
    if (this.callbackError !== null) throw this.callbackError;
    return this.callbackResult;
  }

  async restore(did: string, options?: RestoreOptions): Promise<AuthSessionProfile> {
    this.calls.push({ method: 'restore', args: [did, options] });
    if (this.restoreError !== null) throw this.restoreError;
    return this.restoreResult;
  }

  async signIn(): Promise<never> {
    this.calls.push({ method: 'signIn', args: [] });
    throw new Error('signIn should not be called during launch init');
  }

  async getSessionProfile(): Promise<AuthSessionProfile | null> {
    this.calls.push({ method: 'getSessionProfile', args: [] });
    return null;
  }

  async refreshSession(): Promise<AuthSessionProfile | null> {
    this.calls.push({ method: 'refreshSession', args: [] });
    return null;
  }

  async fetch(): Promise<Response> {
    this.calls.push({ method: 'fetch', args: [] });
    throw new Error('fetch should not be called during launch init');
  }

  async signOut(): Promise<void> {
    this.calls.push({ method: 'signOut', args: [] });
  }
}

function createStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  const calls: Array<{ op: 'get' | 'set' | 'remove'; key: string; value?: string }> = [];
  const storage: AuthStorageLike = {
    getItem(key) {
      calls.push({ op: 'get', key });
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key, value) {
      calls.push({ op: 'set', key, value });
      map.set(key, value);
    },
    removeItem(key) {
      calls.push({ op: 'remove', key });
      map.delete(key);
    }
  };
  return { storage, map, calls };
}

function createContext(location: Partial<OAuthCallbackLocation> = {}) {
  const loc: OAuthCallbackLocation = {
    origin: PANTRY_PUBLIC_ORIGIN,
    pathname: '/',
    search: '',
    hash: '',
    ...location
  };
  const historyCalls: Array<{ url: string | URL | null | undefined }> = [];
  const history: OAuthCallbackHistory = {
    replaceState(_data, _unused, url) {
      historyCalls.push({ url });
    }
  };
  return { location: loc, history, historyCalls };
}

function captureLogger() {
  const entries: LaunchAuthLogEntry[] = [];
  return { entries, logger: (entry: LaunchAuthLogEntry) => entries.push(entry) };
}

function callbackError(error = 'access_denied', description = 'secret-description-value'): Error {
  return Object.assign(new Error(description), {
    params: new URLSearchParams({ state: 's1', error, error_description: description }),
    state: 's1'
  });
}

test('local-only launch makes no auth calls, loads no service, and touches no stored session', async () => {
  const service = new FakeAuthService();
  const storage = createStorage();
  const ctx = createContext();
  let loadCalls = 0;

  const handle = createLaunchAuthInit({
    location: ctx.location,
    history: ctx.history,
    storage: storage.storage,
    loadService: () => {
      loadCalls += 1;
      return service;
    }
  });

  assert.deepEqual(handle.getState(), {
    phase: 'local-only',
    source: null,
    session: null,
    error: null,
    did: null
  });
  const result = await handle.ready;
  assert.deepEqual(result, { status: 'local-only', source: null, session: null, error: null });
  assert.equal(service.calls.length, 0);
  assert.equal(loadCalls, 0);
  assert.equal(ctx.historyCalls.length, 0);
  assert.deepEqual(
    storage.calls.filter((call) => call.op !== 'get'),
    [],
    'local-only launch must not write or remove auth storage'
  );
  assert.equal(storage.calls.some((call) => call.key === STORAGE_KEYS.authSession), true);
  assert.equal(handle.getState().phase, 'local-only');

  // The service is only created when a later UI flow explicitly asks for it.
  const first = handle.getService();
  const second = handle.getService();
  assert.equal(first, service);
  assert.equal(second, service);
  assert.equal(loadCalls, 1);
  assert.equal(service.calls.length, 0);
});

test('fragment callback is handled on the exact public origin, strips OAuth params, and preserves the app route', async () => {
  const service = new FakeAuthService();
  const storage = createStorage();
  const ctx = createContext({
    pathname: '/',
    search: '?view=pantry&filter=low',
    hash: '#state=s1&code=code-1&keep=hash'
  });

  const handle = createLaunchAuthInit({
    location: ctx.location,
    history: ctx.history,
    storage: storage.storage,
    service
  });

  assert.equal(handle.getState().phase, 'initializing');
  assert.equal(handle.getState().source, 'callback');
  assert.equal(ctx.historyCalls.length, 1);
  assert.equal(ctx.historyCalls[0].url, '/?view=pantry&filter=low#keep=hash');

  const seen: string[] = [];
  const unsubscribe = handle.subscribe((state) => seen.push(state.phase));
  const result = await handle.ready;
  unsubscribe();

  assert.equal(result.status, 'signed-in');
  assert.equal(result.source, 'callback');
  assert.equal(result.session?.did, DID);
  assert.equal(result.error, null);
  assert.equal(service.calls.length, 1);
  assert.equal(service.calls[0].method, 'handleCallback');
  const params = service.calls[0].args[0] as URLSearchParams;
  assert.deepEqual([...params.entries()], [
    ['state', 's1'],
    ['code', 'code-1']
  ]);
  assert.equal(storage.map.get(STORAGE_KEYS.authSession), DID);
  assert.equal(handle.getState().phase, 'signed-in');
  assert.equal(handle.getState().did, DID);
  assert.deepEqual(seen, ['initializing', 'signed-in']);
});

test('query callback handling filters OAuth params and preserves unrelated hash and path', async () => {
  const service = new FakeAuthService();
  const storage = createStorage();
  const ctx = createContext({
    pathname: '/',
    search: '?state=s2&code=code-2&route=insights&extra=1',
    hash: '#section'
  });

  const handle = createLaunchAuthInit({
    location: ctx.location,
    history: ctx.history,
    storage: storage.storage,
    service
  });

  assert.equal(ctx.historyCalls[0].url, '/?route=insights&extra=1#section');
  const result = await handle.ready;
  assert.equal(result.status, 'signed-in');
  const params = service.calls[0].args[0] as URLSearchParams;
  assert.deepEqual([...params.entries()], [
    ['state', 's2'],
    ['code', 'code-2']
  ]);
  assert.equal(storage.map.get(STORAGE_KEYS.authSession), DID);
});

test('detectOAuthCallback recognizes query/hash callbacks and ignores unrelated params', () => {
  assert.equal(detectOAuthCallback({ search: '', hash: '' }), null);
  assert.equal(detectOAuthCallback({ search: '?view=pantry', hash: '#section' }), null);
  assert.equal(detectOAuthCallback({ search: '?state=only', hash: '' }), null);

  const hash = detectOAuthCallback({
    search: '?utm=1',
    hash: '#keep=1&state=s1&error=access_denied&error_description=Nope'
  });
  assert.equal(hash?.source, 'hash');
  assert.deepEqual([...(hash?.params.entries() ?? [])], [
    ['state', 's1'],
    ['error', 'access_denied'],
    ['error_description', 'Nope']
  ]);

  const query = detectOAuthCallback({ search: '?state=s2&code=c2&scope=atproto', hash: '' });
  assert.equal(query?.source, 'query');
  assert.deepEqual([...(query?.params.entries() ?? [])], [
    ['state', 's2'],
    ['code', 'c2']
  ]);

  assert.equal(
    stripOAuthCallbackUrl({ pathname: '/', search: '?a=1&state=s&code=c', hash: '#b=2' }, 'query'),
    '/?a=1#b=2'
  );
  assert.equal(
    stripOAuthCallbackUrl({ pathname: '/', search: '?a=1', hash: '#b=2&state=s&error=e' }, 'hash'),
    '/?a=1#b=2'
  );
});

test('saved DID restores the session without a callback and keeps the marker', async () => {
  const service = new FakeAuthService();
  const storage = createStorage({ [STORAGE_KEYS.authSession]: DID });
  const ctx = createContext();

  const handle = createLaunchAuthInit({
    location: ctx.location,
    history: ctx.history,
    storage: storage.storage,
    service
  });

  assert.equal(handle.getState().phase, 'initializing');
  assert.equal(handle.getState().source, 'restore');
  assert.equal(ctx.historyCalls.length, 0);

  const result = await handle.ready;
  assert.equal(result.status, 'signed-in');
  assert.equal(result.source, 'restore');
  assert.equal(result.session?.did, DID);
  assert.equal(service.calls.length, 1);
  assert.equal(service.calls[0].method, 'restore');
  assert.deepEqual(service.calls[0].args, [DID, { refresh: 'auto' }]);
  assert.equal(storage.map.get(STORAGE_KEYS.authSession), DID);
  assert.equal(handle.getState().phase, 'signed-in');
});

test('restore failures fall back to local-only; session errors clear the marker and transient errors keep it', async () => {
  const sessionStorage = createStorage({ [STORAGE_KEYS.authSession]: DID });
  const sessionService = new FakeAuthService();
  sessionService.restoreError = new AuthError({
    kind: 'session',
    code: 'TokenRevokedError',
    expectedSession: true,
    retryable: false,
    message: 'secret-session-message'
  });
  const sessionLog = captureLogger();
  const sessionCtx = createContext();

  const sessionHandle = createLaunchAuthInit({
    location: sessionCtx.location,
    history: sessionCtx.history,
    storage: sessionStorage.storage,
    service: sessionService,
    logger: sessionLog.logger
  });
  const sessionResult = await sessionHandle.ready;
  assert.equal(sessionResult.status, 'failed');
  assert.equal(sessionResult.source, 'restore');
  assert.equal(sessionResult.error?.kind, 'session');
  assert.equal(sessionHandle.getState().phase, 'failed');
  assert.equal(sessionStorage.map.has(STORAGE_KEYS.authSession), false);
  assert.equal(sessionStorage.calls.some((call) => call.op === 'remove'), true);
  assert.deepEqual(sessionLog.entries, [
    {
      event: 'restore-failed',
      kind: 'session',
      code: 'TokenRevokedError',
      retryable: false,
      expectedSession: true
    }
  ]);
  assert.equal(JSON.stringify(sessionLog.entries).includes('secret-session-message'), false);

  const transientStorage = createStorage({ [STORAGE_KEYS.authSession]: DID });
  const transientService = new FakeAuthService();
  transientService.restoreError = new TypeError('Failed to fetch');
  const transientLog = captureLogger();
  const transientCtx = createContext();
  const transientHandle = createLaunchAuthInit({
    location: transientCtx.location,
    history: transientCtx.history,
    storage: transientStorage.storage,
    service: transientService,
    logger: transientLog.logger
  });
  const transientResult = await transientHandle.ready;
  assert.equal(transientResult.status, 'failed');
  assert.equal(transientResult.source, 'restore');
  assert.equal(transientResult.error?.kind, 'transient');
  assert.equal(transientResult.error?.retryable, true);
  assert.equal(transientResult.session, null);
  assert.equal(transientStorage.map.get(STORAGE_KEYS.authSession), DID);
  assert.equal(transientHandle.getState().phase, 'failed');
  assert.equal(transientHandle.getState().source, 'restore');
  assert.equal(transientHandle.getState().error?.kind, 'transient');
  assert.equal(transientHandle.getState().did, DID);
  assert.equal(transientLog.entries[0].kind, 'transient');
  assert.equal(transientLog.entries[0].event, 'restore-failed');

  // A subsequent launch retries the preserved marker.
  const retryService = new FakeAuthService();
  const retryHandle = createLaunchAuthInit({
    location: createContext().location,
    history: createContext().history,
    storage: transientStorage.storage,
    service: retryService
  });
  assert.equal((await retryHandle.ready).status, 'signed-in');
  assert.equal(retryService.calls[0].method, 'restore');
});

test('transient restore failures can retry from the saved DID when back online', async () => {
  const storage = createStorage({ [STORAGE_KEYS.authSession]: DID });
  const service = new FakeAuthService();
  service.restoreError = new TypeError('Failed to fetch');
  const ctx = createContext();
  const handle = createLaunchAuthInit({
    location: ctx.location,
    history: ctx.history,
    storage: storage.storage,
    service
  });
  const failed = await handle.ready;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error?.kind, 'transient');
  assert.equal(handle.getState().did, DID);

  service.restoreError = null;
  const retried = await handle.retryRestore();
  assert.equal(retried?.status, 'signed-in');
  assert.equal(retried?.source, 'restore');
  assert.equal(retried?.session?.did, DID);
  assert.equal(handle.getState().phase, 'signed-in');
  assert.equal(handle.getState().session?.did, DID);
  assert.equal(storage.map.get(STORAGE_KEYS.authSession), DID);
  assert.equal(service.calls.filter((call) => call.method === 'restore').length, 2);
  // Once signed in there is no failed restore left to retry.
  assert.equal(await handle.retryRestore(), null);

  const configStorage = createStorage({ [STORAGE_KEYS.authSession]: DID });
  const configService = new FakeAuthService();
  configService.restoreError = new AuthError({
    kind: 'config',
    code: 'invalid_scope',
    retryable: false,
    message: 'invalid_scope'
  });
  const configHandle = createLaunchAuthInit({
    location: createContext().location,
    history: createContext().history,
    storage: configStorage.storage,
    service: configService
  });
  const configResult = await configHandle.ready;
  assert.equal(configResult.status, 'failed');
  assert.equal(configResult.error?.kind, 'config');
  assert.equal(configResult.error?.code, 'invalid_scope');
  assert.equal(configHandle.getState().did, DID);
  assert.equal(configStorage.map.get(STORAGE_KEYS.authSession), DID);
  assert.equal(await configHandle.retryRestore(), null, 'config failures wait for setup repair');
});

test('unexpected restore failures keep the saved DID and can retry without re-entering the account', async () => {
  const storage = createStorage({ [STORAGE_KEYS.authSession]: DID });
  const service = new FakeAuthService();
  service.restoreError = new Error('identity resolver hiccup');
  const ctx = createContext();
  const handle = createLaunchAuthInit({
    location: ctx.location,
    history: ctx.history,
    storage: storage.storage,
    service
  });
  const failed = await handle.ready;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error?.kind, 'unexpected');
  assert.equal(handle.getState().did, DID);
  assert.equal(storage.map.get(STORAGE_KEYS.authSession), DID);
  assert.equal(isRetryableRestoreError(failed.error), true);

  service.restoreError = null;
  const retried = await handle.retryRestore();
  assert.equal(retried?.status, 'signed-in');
  assert.equal(retried?.session?.did, DID);
  assert.equal(service.calls.filter((call) => call.method === 'restore').length, 2);
});

test('restore retry backoff is bounded and failures stay non-retryable for session/config errors', () => {
  assert.equal(restoreRetryDelayMs(0), 1500);
  assert.equal(restoreRetryDelayMs(4), 60000);
  assert.equal(restoreRetryDelayMs(5), null);
  assert.equal(restoreRetryDelayMs(-1), null);
  assert.equal(restoreRetryDelayMs(Number.NaN), null);

  const sessionError = new AuthError({
    kind: 'session',
    code: 'invalid_grant',
    expectedSession: true,
    message: 'Session expired'
  });
  const configError = new AuthError({
    kind: 'config',
    code: 'missing_pantry_scope',
    message: 'Missing scope'
  });
  const transientError = new AuthError({
    kind: 'transient',
    code: 'http_503',
    retryable: true,
    message: 'Unavailable'
  });
  assert.equal(isRetryableRestoreError(sessionError), false);
  assert.equal(isRetryableRestoreError(configError), false);
  assert.equal(isRetryableRestoreError(transientError), true);
  assert.equal(isRetryableRestoreError(null), false);
});

test('last sign-in identifier is remembered for prefill and validated', () => {
  const storage = createStorage();
  assert.equal(readSavedSignInIdentifier(storage.storage), null);
  assert.equal(saveSignInIdentifier('alice.bsky.social', storage.storage), true);
  assert.equal(readSavedSignInIdentifier(storage.storage), 'alice.bsky.social');
  assert.equal(saveSignInIdentifier('  bob.bsky.social  ', storage.storage), false);
  assert.equal(saveSignInIdentifier('did:plc:abc123', storage.storage), true);
  assert.equal(readSavedSignInIdentifier(storage.storage), 'did:plc:abc123');
  assert.equal(saveSignInIdentifier('has spaces', storage.storage), false);
  assert.equal(saveSignInIdentifier('', storage.storage), false);
  assert.equal(readSavedSignInIdentifier(storage.storage), 'did:plc:abc123');

  storage.storage.setItem(STORAGE_KEYS.lastAccount, '  carol.bsky.social  ');
  assert.equal(readSavedSignInIdentifier(storage.storage), 'carol.bsky.social');
  storage.storage.setItem(STORAGE_KEYS.lastAccount, 'bad handle');
  assert.equal(readSavedSignInIdentifier(storage.storage), null);
});

test('callback and restore sessions without the Pantry Space scope fail as config and clear the DID marker', async () => {
  const noScopeProfile = makeProfile(DID, {
    scope: 'atproto',
    hasPantryScope: false
  });

  const callbackService = new FakeAuthService();
  callbackService.callbackResult = { session: noScopeProfile, state: 's1' };
  const callbackStorage = createStorage({ [STORAGE_KEYS.authSession]: DID });
  const callbackCtx = createContext({ hash: '#state=s1&code=c1' });
  const callbackLog = captureLogger();
  const callbackHandle = createLaunchAuthInit({
    location: callbackCtx.location,
    history: callbackCtx.history,
    storage: callbackStorage.storage,
    service: callbackService,
    logger: callbackLog.logger
  });
  const callbackResult = await callbackHandle.ready;
  assert.equal(callbackResult.status, 'failed');
  assert.equal(callbackResult.source, 'callback');
  assert.equal(callbackResult.error?.kind, 'config');
  assert.equal(callbackResult.error?.code, 'missing_pantry_scope');
  assert.equal(callbackResult.session, null);
  assert.equal(callbackHandle.getState().phase, 'failed');
  assert.equal(callbackHandle.getState().session, null);
  assert.equal(callbackStorage.map.has(STORAGE_KEYS.authSession), false);
  assert.equal(callbackStorage.calls.some((call) => call.op === 'set'), false);
  assert.equal(callbackLog.entries[0]?.code, 'missing_pantry_scope');

  const restoreService = new FakeAuthService();
  restoreService.restoreResult = noScopeProfile;
  const restoreStorage = createStorage({ [STORAGE_KEYS.authSession]: DID });
  const restoreCtx = createContext();
  const restoreLog = captureLogger();
  const restoreHandle = createLaunchAuthInit({
    location: restoreCtx.location,
    history: restoreCtx.history,
    storage: restoreStorage.storage,
    service: restoreService,
    logger: restoreLog.logger
  });
  const restoreResult = await restoreHandle.ready;
  assert.equal(restoreResult.status, 'failed');
  assert.equal(restoreResult.source, 'restore');
  assert.equal(restoreResult.error?.kind, 'config');
  assert.equal(restoreResult.error?.code, 'missing_pantry_scope');
  assert.equal(restoreHandle.getState().phase, 'failed');
  assert.equal(restoreStorage.map.has(STORAGE_KEYS.authSession), false);
  assert.equal(restoreStorage.calls.some((call) => call.op === 'remove'), true);
  assert.equal(restoreLog.entries[0]?.event, 'restore-failed');
  assert.equal(restoreLog.entries[0]?.code, 'missing_pantry_scope');
});

test('callback failure cleans the URL, logs safely, stores nothing, and continues local-only', async () => {
  const service = new FakeAuthService();
  service.callbackError = callbackError();
  const storage = createStorage();
  const ctx = createContext({ search: '', hash: '#state=s1&code=c1&extra=keep' });
  const log = captureLogger();

  const handle = createLaunchAuthInit({
    location: ctx.location,
    history: ctx.history,
    storage: storage.storage,
    service,
    logger: log.logger
  });

  assert.equal(ctx.historyCalls[0].url, '/#extra=keep');
  const result = await handle.ready;
  assert.equal(result.status, 'failed');
  assert.equal(result.source, 'callback');
  assert.equal(result.error?.kind, 'callback');
  assert.equal(result.error?.code, 'access_denied');
  assert.equal(handle.getState().phase, 'failed');
  assert.equal(handle.getState().session, null);
  assert.equal(storage.calls.some((call) => call.op === 'set'), false);
  assert.deepEqual(log.entries, [
    {
      event: 'callback-failed',
      kind: 'callback',
      code: 'access_denied',
      retryable: false,
      expectedSession: false
    }
  ]);
  const logged = JSON.stringify(log.entries);
  assert.equal(logged.includes('secret-description-value'), false);
  assert.equal(logged.includes('c1'), false);
  assert.equal(logged.includes('s1'), false);
});

test('non-public origins ignore callbacks and saved sessions entirely', async () => {
  const origins = [
    'http://pantry.grrrck.xyz',
    'https://pantry.grrrck.xyz:8443',
    'https://pantry.grrrck.xyz.example',
    'https://pantry.grrrck.xyz.evil.test',
    'http://localhost:5174',
    'https://pantry.grrrck.xyz/'
  ];
  for (const origin of origins) {
    const service = new FakeAuthService();
    const storage = createStorage({ [STORAGE_KEYS.authSession]: DID });
    const ctx = createContext({
      origin,
      search: '?state=s1&code=c1',
      hash: '#state=s1&code=c1'
    });
    let loadCalls = 0;
    const handle = createLaunchAuthInit({
      location: ctx.location,
      history: ctx.history,
      storage: storage.storage,
      service,
      loadService: () => {
        loadCalls += 1;
        return service;
      }
    });
    const result = await handle.ready;
    assert.equal(result.status, 'local-only', origin);
    assert.equal(handle.getState().phase, 'local-only', origin);
    assert.equal(service.calls.length, 0, origin);
    assert.equal(loadCalls, 0, origin);
    assert.equal(ctx.historyCalls.length, 0, origin);
    assert.deepEqual(
      storage.calls.filter((call) => call.op !== 'get'),
      [],
      origin
    );
  }
});

test('invalid saved DID values are ignored without loading a service', async () => {
  for (const invalid of ['', '   ', 'alice.test', 'did:plc:has spaces', 'https://pds.example', 'x'.repeat(3000)]) {
    const service = new FakeAuthService();
    const storage = createStorage({ [STORAGE_KEYS.authSession]: invalid });
    let loadCalls = 0;
    const ctx = createContext();
    const handle = createLaunchAuthInit({
      location: ctx.location,
      history: ctx.history,
      storage: storage.storage,
      loadService: () => {
        loadCalls += 1;
        return service;
      }
    });
    const result = await handle.ready;
    assert.equal(result.status, 'local-only');
    assert.equal(loadCalls, 0);
    assert.equal(service.calls.length, 0);
  }
  assert.equal(readSavedAuthDid(null), null);
});

test('saved DID storage helpers validate, persist, and clear only the auth marker', () => {
  const storage = createStorage({ [STORAGE_KEYS.data]: '{"version":1}' });
  assert.equal(readSavedAuthDid(storage.storage), null);
  assert.equal(saveAuthDid('not-a-did', storage.storage), false);
  assert.equal(storage.map.has(STORAGE_KEYS.authSession), false);

  assert.equal(saveAuthDid(DID, storage.storage), true);
  assert.equal(readSavedAuthDid(storage.storage), DID);
  assert.equal(storage.map.has(STORAGE_KEYS.data), true);

  clearSavedAuthDid(storage.storage);
  assert.equal(readSavedAuthDid(storage.storage), null);
  assert.equal(storage.map.has(STORAGE_KEYS.data), true, 'pantry data is never touched');

  // Storage failures degrade to local-only instead of throwing.
  const throwing: AuthStorageLike = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
    removeItem() {
      throw new Error('blocked');
    }
  };
  assert.equal(readSavedAuthDid(throwing), null);
  assert.equal(saveAuthDid(DID, throwing), false);
  clearSavedAuthDid(throwing);
});

test('launch auth handle adopts interactive sessions, rejects missing scope, and clears sign-out state', async () => {
  const service = new FakeAuthService();
  const storage = createStorage();
  const ctx = createContext();
  const handle = createLaunchAuthInit({
    location: ctx.location,
    history: ctx.history,
    storage: storage.storage,
    service
  });
  assert.equal((await handle.ready).status, 'local-only');
  const phases: string[] = [];
  const unsubscribe = handle.subscribe((state) => phases.push(state.phase));

  assert.equal(handle.adoptSignedInSession(makeProfile(), 'restore'), true);
  assert.equal(handle.getState().phase, 'signed-in');
  assert.equal(handle.getState().source, 'restore');
  assert.equal(handle.getState().session?.did, DID);
  assert.equal(handle.getState().did, DID);
  assert.equal(storage.map.get(STORAGE_KEYS.authSession), DID);

  assert.equal(
    handle.adoptSignedInSession(
      makeProfile(DID, { scope: 'atproto', hasPantryScope: false }),
      'callback'
    ),
    false
  );
  assert.equal(handle.getState().phase, 'failed');
  assert.equal(handle.getState().source, 'callback');
  assert.equal(handle.getState().session, null);
  assert.equal(handle.getState().error?.kind, 'config');
  assert.equal(handle.getState().error?.code, 'missing_pantry_scope');
  assert.equal(storage.map.has(STORAGE_KEYS.authSession), false);

  assert.equal(handle.adoptSignedInSession(makeProfile(), 'callback'), true);
  assert.equal(storage.map.get(STORAGE_KEYS.authSession), DID);
  handle.clearSignedInSession();
  assert.equal(handle.getState().phase, 'local-only');
  assert.equal(handle.getState().session, null);
  assert.equal(handle.getState().did, null);
  assert.equal(storage.map.has(STORAGE_KEYS.authSession), false);
  assert.deepEqual(phases, ['local-only', 'signed-in', 'failed', 'signed-in', 'local-only']);
  unsubscribe();
});

test('a null location (non-browser environment) resolves local-only', async () => {
  const service = new FakeAuthService();
  let loadCalls = 0;
  const handle = createLaunchAuthInit({
    location: null,
    history: null,
    storage: createStorage({ [STORAGE_KEYS.authSession]: DID }).storage,
    service,
    loadService: () => {
      loadCalls += 1;
      return service;
    }
  });
  assert.equal((await handle.ready).status, 'local-only');
  assert.equal(service.calls.length, 0);
  assert.equal(loadCalls, 0);
});

test('startAppLaunchAuth caches the shared handle for Settings UI', async () => {
  assert.equal(getAppLaunchAuth(), null);
  const service = new FakeAuthService();
  const ctx = createContext();
  const storage = createStorage();
  const first = startAppLaunchAuth({
    location: ctx.location,
    history: ctx.history,
    storage: storage.storage,
    service
  });
  const second = startAppLaunchAuth({
    location: ctx.location,
    history: ctx.history,
    storage: storage.storage,
    service
  });
  assert.equal(first, second);
  assert.equal(getAppLaunchAuth(), first);
  assert.equal((await first.ready).status, 'local-only');
  assert.equal(first.getState().phase, 'local-only');
});

test('PWA manifest keeps root scope and service worker precaches the build asset manifest', () => {
  const manifest = JSON.parse(
    readFileSync(resolve(REPO_ROOT, 'public/manifest.webmanifest'), 'utf8')
  ) as { start_url?: string; scope?: string };
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');

  const sw = readFileSync(resolve(REPO_ROOT, 'public/sw.js'), 'utf8');
  assert.match(sw, /fetch\('\/precache-assets\.json'\)/);
  assert.match(sw, /url\.origin !== self\.location\.origin/);
});
