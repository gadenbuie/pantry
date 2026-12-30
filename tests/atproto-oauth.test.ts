import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AuthError,
  PANTRY_DOH_ENDPOINT,
  createBrowserOAuthSessionService,
  hasPantryScope,
  isAuthError,
  normalizeAuthError,
  type AuthInitResult,
  type CreateOAuthSessionServiceOptions,
  type OAuthClientLike,
  type OAuthSdkBindings,
  type OAuthSessionLike,
  type OfficialBrowserOAuthClientOptions,
  type RawOAuthAuthorizeOptions,
  type RawOAuthCallbackResult,
  type RawOAuthInitResult,
  type SignInOptions,
  type TokenInfoLike
} from '../src/lib/atproto/oauth.ts';
import {
  PANTRY_CLIENT_METADATA,
  PANTRY_CLIENT_SCOPE,
  buildPantryScope
} from '../src/lib/atproto/config.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const OAUTH_SOURCE = readFileSync(resolve(REPO_ROOT, 'src/lib/atproto/oauth.ts'), 'utf8');
const DID = 'did:plc:pantritestuser1234567890';

interface CallRecord {
  method: string;
  args: unknown[];
}

function namedError(name: string, message: string, extra: Record<string, unknown> = {}): Error {
  const error = new Error(message);
  error.name = name;
  return Object.assign(error, extra);
}

// SDK error classes extend Error without setting `.name`, and carry their
// documented own properties. These fakes mirror the installed package shapes.
class TokenRefreshError extends Error {
  readonly sub: string;
  constructor(sub: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.sub = sub;
  }
}

class TokenRevokedError extends Error {
  readonly sub: string;
  constructor(sub: string, message = `The session for "${sub}" was successfully revoked`) {
    super(message);
    this.sub = sub;
  }
}

class TokenInvalidError extends Error {
  readonly sub: string;
  constructor(sub: string, message = `The session for "${sub}" is invalid`) {
    super(message);
    this.sub = sub;
  }
}

class AuthMethodUnsatisfiableError extends Error {}

class OAuthCallbackError extends Error {
  readonly params: URLSearchParams;
  readonly state?: string;
  constructor(params: URLSearchParams, message?: string, state?: string, cause?: unknown) {
    super(
      message ?? params.get('error_description') ?? 'OAuth callback error',
      cause !== undefined ? { cause } : undefined
    );
    this.params = params;
    this.state = state;
  }
}

class OAuthResponseError extends Error {
  readonly response: Response;
  readonly payload?: Record<string, unknown>;
  readonly error?: string;
  readonly errorDescription?: string;
  constructor(response: Response, payload?: Record<string, unknown>) {
    const error = typeof payload?.error === 'string' ? payload.error : undefined;
    const errorDescription =
      typeof payload?.error_description === 'string' ? payload.error_description : undefined;
    super(`OAuth ${error ? `"${error}"` : 'unknown'} error${errorDescription ? `: ${errorDescription}` : ''}`);
    this.response = response;
    this.payload = payload;
    this.error = error;
    this.errorDescription = errorDescription;
  }
  get status(): number {
    return this.response.status;
  }
  get headers(): Headers {
    return this.response.headers;
  }
}

class FetchError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.statusCode = statusCode;
  }
}

class FetchRequestError extends FetchError {
  readonly request: Request;
  constructor(request: Request, statusCode: number, message: string, options?: ErrorOptions) {
    super(statusCode, message, options);
    this.request = request;
  }
}

class FetchResponseError extends FetchError {
  readonly response: Response;
  constructor(response: Response, statusCode: number, message: string, options?: ErrorOptions) {
    super(statusCode, message, options);
    this.response = response;
  }
}

function fetchRequestError(message: string, statusCode = 502): FetchRequestError {
  return new FetchRequestError(new Request('https://pds.example/xrpc'), statusCode, message);
}

function createTokenInfo(overrides: Partial<TokenInfoLike> = {}): TokenInfoLike {
  return {
    expiresAt: new Date('2027-01-01T00:00:00Z'),
    expired: false,
    scope: buildPantryScope(),
    iss: 'https://bsky.social',
    aud: 'https://pds.example',
    sub: DID,
    ...overrides
  };
}

class FakeSession implements OAuthSessionLike {
  readonly did: string;
  readonly sub: string;
  tokenInfoCalls: Array<boolean | 'auto' | undefined> = [];
  tokenInfoResults: Array<TokenInfoLike | Error>;
  fetchCalls: Array<{ path: string; init?: RequestInit }> = [];
  fetchResult: Response | Error;
  signOutCalls = 0;

  constructor(
    did = DID,
    tokenInfoResults: Array<TokenInfoLike | Error> = [createTokenInfo({ sub: did })]
  ) {
    this.did = did;
    this.sub = did;
    this.tokenInfoResults = [...tokenInfoResults];
    this.fetchResult = new Response('{}', { status: 200 });
  }

  async getTokenInfo(refresh?: boolean | 'auto'): Promise<TokenInfoLike> {
    this.tokenInfoCalls.push(refresh);
    const next =
      this.tokenInfoResults.length > 1 ? this.tokenInfoResults.shift() : this.tokenInfoResults[0];
    if (next instanceof Error) throw next;
    if (!next) throw new Error('No token info configured for fake session');
    return next;
  }

  async fetchHandler(path: `/${string}`, init?: RequestInit): Promise<Response> {
    this.fetchCalls.push({ path, init });
    if (this.fetchResult instanceof Error) throw this.fetchResult;
    return this.fetchResult;
  }

  async signOut(): Promise<void> {
    this.signOutCalls += 1;
  }
}

class FakeOAuthClient implements OAuthClientLike {
  calls: CallRecord[] = [];
  initResult: RawOAuthInitResult | undefined = undefined;
  initError: unknown = undefined;
  initCallbackResult: RawOAuthCallbackResult | null = null;
  initCallbackError: unknown = undefined;
  initRestoreResult: { session: OAuthSessionLike } | undefined = undefined;
  initRestoreError: unknown = undefined;
  restoreResult: OAuthSessionLike | null = null;
  restoreError: unknown = undefined;
  signInRedirectError: unknown = new Error('User navigated back');
  revokeError: unknown = undefined;

  async init(refresh?: boolean): Promise<RawOAuthInitResult | undefined> {
    this.calls.push({ method: 'init', args: [refresh] });
    if (this.initError !== undefined) throw this.initError;
    return this.initResult;
  }

  async initCallback(
    params?: URLSearchParams | null,
    redirectUri?: string
  ): Promise<RawOAuthCallbackResult> {
    this.calls.push({ method: 'initCallback', args: [params, redirectUri] });
    if (this.initCallbackError !== undefined) throw this.initCallbackError;
    if (!this.initCallbackResult) throw new Error('No initCallbackResult configured');
    return this.initCallbackResult;
  }

  async initRestore(refresh?: boolean): Promise<{ session: OAuthSessionLike } | undefined> {
    this.calls.push({ method: 'initRestore', args: [refresh] });
    if (this.initRestoreError !== undefined) throw this.initRestoreError;
    return this.initRestoreResult;
  }

  async restore(did: string, refresh?: boolean | 'auto'): Promise<OAuthSessionLike> {
    this.calls.push({ method: 'restore', args: [did, refresh] });
    if (this.restoreError !== undefined) throw this.restoreError;
    if (!this.restoreResult) throw new Error('No restoreResult configured');
    return this.restoreResult;
  }

  signInRedirect(identifier: string, options?: RawOAuthAuthorizeOptions): Promise<never> {
    this.calls.push({ method: 'signInRedirect', args: [identifier, options] });
    return Promise.reject(this.signInRedirectError);
  }

  async revoke(did: string): Promise<void> {
    this.calls.push({ method: 'revoke', args: [did] });
    if (this.revokeError !== undefined) throw this.revokeError;
  }
}

interface SdkState {
  loadCalls: number;
  constructorCalls: number;
  staticLoadCalls: number;
  resolverCalls: number;
  clientOptions: OfficialBrowserOAuthClientOptions | undefined;
  resolverOptions: { dohEndpoint: string | URL } | undefined;
  handleResolver: unknown;
}

function createHarness(overrides: Partial<CreateOAuthSessionServiceOptions> = {}) {
  const client = new FakeOAuthClient();
  const state: SdkState = {
    loadCalls: 0,
    constructorCalls: 0,
    staticLoadCalls: 0,
    resolverCalls: 0,
    clientOptions: undefined,
    resolverOptions: undefined,
    handleResolver: undefined
  };

  function FakeAtprotoDohHandleResolver(options: { dohEndpoint: string | URL }): object {
    state.resolverCalls += 1;
    state.resolverOptions = options;
    state.handleResolver = { kind: 'fake-doh-resolver', options };
    return state.handleResolver as object;
  }

  function FakeBrowserOAuthClient(options: OfficialBrowserOAuthClientOptions): OAuthClientLike {
    state.constructorCalls += 1;
    state.clientOptions = options;
    return client;
  }
  (FakeBrowserOAuthClient as unknown as { load: () => never }).load = () => {
    state.staticLoadCalls += 1;
    throw new Error('BrowserOAuthClient.load must not be called');
  };

  const sdk: OAuthSdkBindings = {
    BrowserOAuthClient: FakeBrowserOAuthClient as unknown as new (
      options: OfficialBrowserOAuthClientOptions
    ) => OAuthClientLike,
    AtprotoDohHandleResolver: FakeAtprotoDohHandleResolver as unknown as new (options: {
      dohEndpoint: string | URL;
    }) => unknown
  };

  const loadSdk = async () => {
    state.loadCalls += 1;
    return sdk;
  };

  const service = createBrowserOAuthSessionService({ loadSdk, ...overrides });
  return { client, state, service };
}

test('OAuth SDK stays behind a lazy dynamic import and uses official redirect/session APIs only', () => {
  assert.match(OAUTH_SOURCE, /import\('@atproto\/oauth-client-browser'\)/);
  assert.doesNotMatch(OAUTH_SOURCE, /from\s+['"]@atproto\/oauth-client-browser['"]/);
  assert.doesNotMatch(OAUTH_SOURCE, /import\s+['"]@atproto\/oauth-client-browser['"]/);
  assert.doesNotMatch(OAUTH_SOURCE, /addEventListener/);
  assert.doesNotMatch(OAUTH_SOURCE, /\.signInWithRedirect\s*\(/);
  assert.doesNotMatch(OAUTH_SOURCE, /\.signInPopup\s*\(/);
  assert.doesNotMatch(OAUTH_SOURCE, /BrowserOAuthClient\.load\s*\(/);
  assert.match(OAUTH_SOURCE, /\.signInRedirect\s*\(/);
  assert.match(OAUTH_SOURCE, /\.revoke\(/);
  assert.match(OAUTH_SOURCE, /getTokenInfo/);
  assert.match(OAUTH_SOURCE, /fetchHandler/);
});

test('creating the service does not load the SDK or initialize a client without opt-in', async () => {
  let loadCalls = 0;
  const service = createBrowserOAuthSessionService({
    loadSdk: async () => {
      loadCalls += 1;
      throw new Error('SDK must not load without an auth call');
    }
  });

  assert.equal(loadCalls, 0);
  assert.equal(service.activeDid, null);
  assert.equal(await service.getSessionProfile(), null);
  assert.equal(await service.refreshSession(), null);
  await assert.rejects(
    () => service.fetch('/xrpc/test'),
    (error: unknown) =>
      isAuthError(error) &&
      error.kind === 'session' &&
      error.code === 'not_signed_in' &&
      error.expectedSession
  );
  await service.signOut();
  assert.equal(loadCalls, 0);
});

test('initialize with no stored session reports signed-out and constructs the official client with bundled metadata', async () => {
  const { service, client, state } = createHarness();

  const result = await service.initialize();
  assert.deepEqual(result, { status: 'signed-out' });
  assert.equal(state.loadCalls, 1);
  assert.equal(state.constructorCalls, 1);
  assert.equal(state.staticLoadCalls, 0);
  assert.deepEqual(state.clientOptions?.clientMetadata, PANTRY_CLIENT_METADATA);
  assert.notEqual(
    state.clientOptions?.clientMetadata,
    PANTRY_CLIENT_METADATA,
    'metadata is bundled as a copy, never fetched'
  );
  assert.equal(state.clientOptions?.responseMode, 'fragment');
  assert.equal(state.resolverCalls, 1);
  assert.equal(state.resolverOptions?.dohEndpoint, PANTRY_DOH_ENDPOINT);
  assert.equal(state.clientOptions?.handleResolver, state.handleResolver);
  assert.deepEqual(client.calls, [{ method: 'init', args: [undefined] }]);

  // Subsequent auth calls reuse the lazily created client.
  await service.initialize({ refresh: true });
  assert.equal(state.loadCalls, 1);
  assert.equal(state.constructorCalls, 1);
  assert.deepEqual(client.calls[1], { method: 'init', args: [true] });
});

test('initialize restores an existing session and exposes its DID/profile', async () => {
  const { service, client, state } = createHarness();
  const session = new FakeSession();
  client.initResult = { session };

  const result = await service.initialize();
  assert.equal(result.status, 'signed-in');
  if (result.status !== 'signed-in') throw new Error('Expected signed-in result');
  assert.equal(result.source, 'restore');
  assert.equal(result.session.did, DID);
  assert.equal(result.session.sub, DID);
  assert.equal(result.session.issuer, 'https://bsky.social');
  assert.equal(result.session.audience, 'https://pds.example');
  assert.equal(result.session.scope, buildPantryScope());
  assert.equal(result.session.hasPantryScope, true);
  assert.equal(result.session.expiresAt, new Date('2027-01-01T00:00:00Z').getTime());
  assert.equal(result.session.expired, false);
  assert.equal(service.activeDid, DID);
  assert.deepEqual(session.tokenInfoCalls, ['auto']);
  assert.equal(state.staticLoadCalls, 0);
});

test('initialize reports callback source and app state when init handles a callback', async () => {
  const { service, client } = createHarness();
  const session = new FakeSession();
  client.initResult = { session, state: '{"intent":"join"}' };

  const result = await service.initialize();
  assert.equal(result.status, 'signed-in');
  if (result.status !== 'signed-in' || result.source !== 'callback') {
    throw new Error('Expected callback result');
  }
  assert.equal(result.state, '{"intent":"join"}');
  assert.equal(result.session.did, DID);
});

test('handleCallback processes explicit params and returns state', async () => {
  const { service, client, state } = createHarness();
  const session = new FakeSession();
  const params = new URLSearchParams({ state: 'oauth-state', code: 'auth-code' });
  client.initCallbackResult = { session, state: 'oauth-state' };

  const result = await service.handleCallback(params);
  assert.equal(state.loadCalls, 1);
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].method, 'initCallback');
  assert.equal(client.calls[0].args[0], params);
  assert.equal(client.calls[0].args[1], undefined);
  assert.equal(result.state, 'oauth-state');
  assert.equal(result.session.did, DID);
  assert.equal(service.activeDid, DID);
  assert.equal(session.tokenInfoCalls[0], 'auto');
});

test('handleCallback rejects missing parameters as callback errors without loading the SDK', async () => {
  const { service, state } = createHarness();

  await assert.rejects(
    () => service.handleCallback(null),
    (error: unknown) =>
      isAuthError(error) && error.kind === 'callback' && error.code === 'missing_callback_params'
  );
  await assert.rejects(
    () => service.handleCallback(new URLSearchParams()),
    (error: unknown) =>
      isAuthError(error) && error.kind === 'callback' && error.code === 'missing_callback_params'
  );
  assert.equal(state.loadCalls, 0);
});

test('handleCallback maps SDK callback errors to callback or config errors', async () => {
  const { service, client } = createHarness();
  const params = new URLSearchParams({ state: 's', error: 'access_denied' });

  client.initCallbackError = new OAuthCallbackError(
    new URLSearchParams({
      state: 's',
      error: 'access_denied',
      error_description: 'User denied access'
    })
  );
  await assert.rejects(
    () => service.handleCallback(params),
    (error: unknown) =>
      isAuthError(error) &&
      error.kind === 'callback' &&
      error.code === 'access_denied' &&
      error.message === 'User denied access' &&
      error.retryable === false
  );

  client.initCallbackError = new OAuthCallbackError(
    new URLSearchParams({ state: 's', error: 'invalid_scope' })
  );
  await assert.rejects(
    () => service.handleCallback(params),
    (error: unknown) =>
      isAuthError(error) && error.kind === 'config' && error.code === 'invalid_scope'
  );

  client.initCallbackError = new TypeError('No OAuth callback parameters found in the URL');
  await assert.rejects(
    () => service.handleCallback(),
    (error: unknown) =>
      isAuthError(error) && error.kind === 'callback' && error.code === 'missing_callback_params'
  );
});

test('restore loads a session by DID with the requested refresh mode', async () => {
  const { service, client } = createHarness();
  const session = new FakeSession();
  client.restoreResult = session;

  const profile = await service.restore(DID);
  assert.equal(profile.did, DID);
  assert.equal(service.activeDid, DID);
  assert.deepEqual(client.calls[0], { method: 'restore', args: [DID, 'auto'] });

  await service.restore(DID, { refresh: false });
  assert.deepEqual(client.calls[1], { method: 'restore', args: [DID, false] });
});

test('restore normalizes expected session errors and transient network errors', async () => {
  const expected = createHarness();
  expected.client.restoreError = new TokenRevokedError(DID, 'Session revoked');
  await assert.rejects(
    () => expected.service.restore(DID),
    (error: unknown) =>
      isAuthError(error) &&
      error.kind === 'session' &&
      error.code === 'TokenRevokedError' &&
      error.expectedSession &&
      error.retryable === false
  );
  assert.equal(expected.service.activeDid, null);

  const transient = createHarness();
  transient.client.restoreError = fetchRequestError('Network offline');
  await assert.rejects(
    () => transient.service.restore(DID),
    (error: unknown) =>
      isAuthError(error) && error.kind === 'transient' && error.retryable === true
  );
});

test('signIn uses full-page signInRedirect with only the Pantry scope and forwards state', async () => {
  const { service, client } = createHarness();

  await assert.rejects(
    () => service.signIn('alice.test', { state: '{"intent":"join"}', prompt: 'consent' }),
    (error: unknown) => isAuthError(error) && error.kind === 'unexpected'
  );

  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].method, 'signInRedirect');
  const [identifier, options] = client.calls[0].args as [string, RawOAuthAuthorizeOptions];
  assert.equal(identifier, 'alice.test');
  assert.deepEqual(options, {
    scope: buildPantryScope(),
    state: '{"intent":"join"}',
    prompt: 'consent'
  });
  assert.equal(options.scope, PANTRY_CLIENT_SCOPE);
  assert.equal(
    options.scope,
    'atproto space:xyz.grrrck.pantry.space?authority=*&manage=create&manage=update&manage=delete'
  );

  // A caller cannot smuggle broader scopes through options.
  await assert.rejects(() =>
    service.signIn('bob.test', { state: 's', scope: 'repo:*' } as unknown as SignInOptions)
  );
  const secondOptions = client.calls[1].args[1] as RawOAuthAuthorizeOptions;
  assert.equal(secondOptions.scope, buildPantryScope());
  assert.equal(Object.hasOwn(secondOptions, 'scope'), true);
  assert.equal(JSON.stringify(secondOptions).includes('repo:*'), false);
});

test('getSessionProfile reads token info and refreshSession forces a token refresh', async () => {
  const { service, client } = createHarness();
  const initial = createTokenInfo({ scope: buildPantryScope() });
  const reduced = createTokenInfo({ scope: 'atproto', expiresAt: undefined });
  const session = new FakeSession(DID, [initial, initial, reduced]);
  client.initResult = { session };
  await service.initialize();

  const profile = await service.getSessionProfile();
  assert.equal(profile?.hasPantryScope, true);
  assert.equal(profile?.scope, buildPantryScope());
  assert.equal(profile?.expiresAt, new Date('2027-01-01T00:00:00Z').getTime());

  const refreshed = await service.refreshSession();
  assert.equal(refreshed?.hasPantryScope, false);
  assert.equal(refreshed?.scope, 'atproto');
  assert.equal(refreshed?.expiresAt, null);
  assert.deepEqual(session.tokenInfoCalls, ['auto', 'auto', true]);
});

test('expected refresh failure clears the active session while transient failure preserves it', async () => {
  const expected = createHarness();
  const expectedSession = new FakeSession(DID, [
    createTokenInfo(),
    new TokenRefreshError(DID, 'Refresh token invalid')
  ]);
  expected.client.initResult = { session: expectedSession };
  await expected.service.initialize();

  await assert.rejects(
    () => expected.service.refreshSession(),
    (error: unknown) =>
      isAuthError(error) &&
      error.kind === 'session' &&
      error.code === 'TokenRefreshError' &&
      error.expectedSession === true
  );
  assert.equal(expected.service.activeDid, null);
  assert.equal(await expected.service.getSessionProfile(), null);

  const transient = createHarness();
  const transientSession = new FakeSession(DID, [
    createTokenInfo(),
    fetchRequestError('Offline')
  ]);
  transient.client.initResult = { session: transientSession };
  await transient.service.initialize();

  await assert.rejects(
    () => transient.service.refreshSession(),
    (error: unknown) =>
      isAuthError(error) && error.kind === 'transient' && error.retryable === true
  );
  assert.equal(transient.service.activeDid, DID);
});

test('fetch uses the session fetchHandler and clears only on expected session errors', async () => {
  const { service, client } = createHarness();
  const session = new FakeSession();
  const init: RequestInit = { method: 'POST', body: '{}' };
  session.fetchResult = new Response('{"ok":true}', { status: 200 });
  client.initResult = { session };
  await service.initialize();

  const response = await service.fetch('/xrpc/com.example.test', init);
  assert.equal(response.status, 200);
  assert.deepEqual(session.fetchCalls, [{ path: '/xrpc/com.example.test', init }]);

  session.fetchResult = fetchRequestError('Offline');
  await assert.rejects(
    () => service.fetch('/xrpc/com.example.test'),
    (error: unknown) => isAuthError(error) && error.kind === 'transient'
  );
  assert.equal(service.activeDid, DID, 'transient fetch errors keep the session');

  session.fetchResult = new TokenInvalidError(DID, 'Token rejected');
  await assert.rejects(
    () => service.fetch('/xrpc/com.example.test'),
    (error: unknown) =>
      isAuthError(error) &&
      error.kind === 'session' &&
      error.code === 'TokenInvalidError' &&
      error.expectedSession
  );
  assert.equal(service.activeDid, null);
});

test('signOut revokes by DID, clears active state, and preserves session cleanup on revoke failure', async () => {
  const { service, client } = createHarness();
  const session = new FakeSession();
  client.initResult = { session };
  await service.initialize();

  await service.signOut();
  assert.deepEqual(client.calls[1], { method: 'revoke', args: [DID] });
  assert.equal(service.activeDid, null);
  assert.equal(await service.getSessionProfile(), null);

  const failing = createHarness();
  failing.client.initResult = { session: new FakeSession() };
  await failing.service.initialize();
  failing.client.revokeError = fetchRequestError('Offline');
  await assert.rejects(
    () => failing.service.signOut(),
    (error: unknown) =>
      isAuthError(error) && error.kind === 'transient' && error.retryable === true
  );
  assert.equal(failing.service.activeDid, null);
});

test('constructing the client wires onSessionDeleted and onSessionUpdated callbacks', async () => {
  const events: Array<{ type: string; did: string; error?: AuthError }> = [];
  const { service, client, state } = createHarness({
    onSessionDeleted: (did, error) => {
      events.push({ type: 'deleted', did, error });
    },
    onSessionUpdated: (did) => {
      events.push({ type: 'updated', did });
    }
  });
  client.initResult = { session: new FakeSession() };
  await service.initialize();

  state.clientOptions?.onSessionUpdated?.(DID, {});
  assert.equal(events[0].type, 'updated');
  assert.equal(events[0].did, DID);

  state.clientOptions?.onSessionDeleted?.(DID, new TokenRevokedError(DID, 'Revoked'));
  assert.equal(service.activeDid, null);
  assert.equal(events[1].type, 'deleted');
  assert.equal(events[1].did, DID);
  assert.equal(events[1].error?.kind, 'session');
  assert.equal(events[1].error?.code, 'TokenRevokedError');
  assert.equal(events[1].error?.expectedSession, true);
});

test('hasPantryScope requires atproto plus the Pantry Space type', () => {
  assert.equal(hasPantryScope(buildPantryScope()), true);
  assert.equal(hasPantryScope(PANTRY_CLIENT_SCOPE), true);
  assert.equal(hasPantryScope('atproto space:xyz.grrrck.pantry.space'), true);
  assert.equal(hasPantryScope('atproto'), false);
  assert.equal(hasPantryScope('space:xyz.grrrck.pantry.space'), false);
  assert.equal(hasPantryScope('atproto space:xyz.grrrck.pantry.other'), false);
  assert.equal(hasPantryScope('atproto space:other.space'), false);
  assert.equal(hasPantryScope(''), false);
});

test('normalizeAuthError classifies session, callback, config, transient, and unexpected errors', () => {
  assert.equal(new TokenRefreshError(DID, 'x').name, 'Error');
  assert.equal(new OAuthCallbackError(new URLSearchParams()).name, 'Error');
  assert.equal(new OAuthResponseError(new Response(null, { status: 400 })).name, 'Error');
  assert.equal(fetchRequestError('x').name, 'Error');

  const sessionCases: Array<[string, Error]> = [
    ['TokenRefreshError', new TokenRefreshError(DID, 'TokenRefreshError message')],
    ['TokenRevokedError', new TokenRevokedError(DID)],
    ['TokenInvalidError', new TokenInvalidError(DID)],
    ['AuthMethodUnsatisfiableError', new AuthMethodUnsatisfiableError('Failed auth method')]
  ];
  for (const [name, error] of sessionCases) {
    const normalized = normalizeAuthError(error);
    assert.equal(normalized.kind, 'session', name);
    assert.equal(normalized.expectedSession, true, name);
    assert.equal(normalized.retryable, false, name);
    assert.equal(normalized.code, name, name);
  }

  const denied = normalizeAuthError(
    new OAuthCallbackError(
      new URLSearchParams({ error: 'access_denied', error_description: 'No thanks' })
    )
  );
  assert.equal(denied.kind, 'callback');
  assert.equal(denied.code, 'access_denied');
  assert.equal(denied.message, 'No thanks');

  const badScope = normalizeAuthError(
    new OAuthCallbackError(new URLSearchParams({ error: 'invalid_scope' }))
  );
  assert.equal(badScope.kind, 'config');
  assert.equal(badScope.code, 'invalid_scope');

  const rateLimited = normalizeAuthError(
    new OAuthResponseError(new Response(null, { status: 429 }), { error: 'rate_limited' })
  );
  assert.equal(rateLimited.kind, 'transient');
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.retryable, true);

  const unavailable = normalizeAuthError(
    new OAuthResponseError(new Response(null, { status: 503 }))
  );
  assert.equal(unavailable.kind, 'transient');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.retryable, true);

  const invalidGrant = normalizeAuthError(
    new OAuthResponseError(new Response(null, { status: 400 }), { error: 'invalid_grant' })
  );
  assert.equal(invalidGrant.kind, 'session');
  assert.equal(invalidGrant.expectedSession, true);
  assert.equal(invalidGrant.retryable, false);

  const payloadScope = normalizeAuthError(
    new OAuthResponseError(new Response(null, { status: 400 }), { error: 'invalid_scope' })
  );
  assert.equal(payloadScope.kind, 'config');
  assert.equal(payloadScope.code, 'invalid_scope');

  const fetchCases: Array<[string, Error]> = [
    ['FetchError', new FetchError(503, 'Offline')],
    ['FetchRequestError', fetchRequestError('Offline')],
    ['FetchResponseError', new FetchResponseError(new Response(null, { status: 503 }), 503, 'Offline')]
  ];
  for (const [name, error] of fetchCases) {
    const normalized = normalizeAuthError(error);
    assert.equal(normalized.kind, 'transient', name);
    assert.equal(normalized.retryable, true, name);
    assert.equal(normalized.code, name, name);
  }

  const aborted = normalizeAuthError(namedError('AbortError', 'Aborted'));
  assert.equal(aborted.kind, 'transient');
  assert.equal(aborted.retryable, false);

  const typeError = normalizeAuthError(new TypeError('Failed to fetch'));
  assert.equal(typeError.kind, 'transient');
  assert.equal(typeError.retryable, true);

  const unexpected = normalizeAuthError(new Error('Something strange'));
  assert.equal(unexpected.kind, 'unexpected');
  assert.equal(unexpected.retryable, false);

  const existing = new AuthError({ kind: 'config', code: 'x', message: 'Already normalized' });
  assert.equal(normalizeAuthError(existing), existing);
});

test('normalizeAuthError classifies SDK error shapes even when constructor names are minified', () => {
  class MinifiedTokenError extends Error {
    readonly sub = DID;
  }
  Object.defineProperty(MinifiedTokenError, 'name', { value: 'e' });
  const token = normalizeAuthError(new MinifiedTokenError('Session revoked'));
  assert.equal(token.kind, 'session');
  assert.equal(token.expectedSession, true);
  assert.equal(token.retryable, false);
  assert.equal(token.code, 'TokenError');

  class MinifiedAuthMethodError extends Error {}
  Object.defineProperty(MinifiedAuthMethodError, 'name', { value: 'e' });
  const authMethod = normalizeAuthError(
    new MinifiedAuthMethodError('Client authentication method "none" no longer supported')
  );
  assert.equal(authMethod.kind, 'session');
  assert.equal(authMethod.code, 'AuthMethodUnsatisfiableError');
  assert.equal(authMethod.expectedSession, true);

  class MinifiedCallbackError extends Error {
    readonly params: URLSearchParams;
    readonly state: string | undefined = undefined;
    constructor(params: URLSearchParams) {
      super('Callback failed');
      this.params = params;
    }
  }
  Object.defineProperty(MinifiedCallbackError, 'name', { value: 'e' });
  const callback = normalizeAuthError(
    new MinifiedCallbackError(new URLSearchParams({ error: 'invalid_scope' }))
  );
  assert.equal(callback.kind, 'config');
  assert.equal(callback.code, 'invalid_scope');

  class MinifiedResponseError extends Error {
    readonly response: Response;
    readonly payload: Record<string, unknown>;
    readonly error: string;
    readonly errorDescription: string | undefined = undefined;
    constructor(response: Response, payload: Record<string, unknown>) {
      super('OAuth error');
      this.response = response;
      this.payload = payload;
      this.error = String(payload.error ?? '');
    }
  }
  Object.defineProperty(MinifiedResponseError, 'name', { value: 'e' });
  const rateLimited = normalizeAuthError(
    new MinifiedResponseError(new Response(null, { status: 429 }), { error: 'rate_limited' })
  );
  assert.equal(rateLimited.kind, 'transient');
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.retryable, true);

  class MinifiedFetchRequestError extends Error {
    readonly statusCode = 502;
    readonly request = new Request('https://pds.example/xrpc');
  }
  Object.defineProperty(MinifiedFetchRequestError, 'name', { value: 'e' });
  const network = normalizeAuthError(new MinifiedFetchRequestError('Offline'));
  assert.equal(network.kind, 'transient');
  assert.equal(network.code, 'FetchRequestError');
  assert.equal(network.retryable, true);
});

// Keep the type import exercised for API shape checking.
const _initResultCheck: AuthInitResult = { status: 'signed-out' };
void _initResultCheck;
