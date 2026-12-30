import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBrowserOAuthSessionService,
  type AuthSessionService,
  type OAuthClientLike,
  type OAuthSdkBindings,
  type OAuthSessionLike,
  type OfficialBrowserOAuthClientOptions,
  type RawOAuthAuthorizeOptions,
  type RawOAuthCallbackResult,
  type RawOAuthInitResult,
  type TokenInfoLike
} from '../src/lib/atproto/oauth.ts';
import {
  createSpaceService,
  type MemberspaceManagerLike,
  type SpaceAgentLike,
  type SpaceClientClassLike,
  type SpaceMember,
  type SpaceSdkBindings,
  type SpaceService
} from '../src/lib/atproto/space.ts';
import {
  createSpaceTransport,
  TransportError,
  type SpaceTransport,
  type SpaceTransportSdkBindings,
  type TransportListRecordsParams
} from '../src/lib/atproto/transport.ts';
import {
  createInviteLink,
  decodeInviteToken,
  isExistingMember,
  parseInviteLink
} from '../src/lib/atproto/invite.ts';
import {
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID,
  PANTRY_NSIDS,
  PANTRY_SHOPPING_PICK_NSID,
  PANTRY_SPACE_NSID,
  type PantryCollection
} from '../src/lib/shared/records.ts';
import { barcodeItemKey } from '../src/lib/shared/keys.ts';
import { nextTid } from '../src/lib/shared/tid.ts';
import {
  createActiveRepository,
  type ActivePantryRepository
} from '../src/lib/repository/activeRepository.ts';
import { createLocalPantryRepository } from '../src/lib/repository/localPantryRepository.ts';
import type { SyncPantryRepository } from '../src/lib/repository/pantryRepository.ts';
import {
  createLocalShoppingRepository
} from '../src/lib/repository/localShoppingRepository.ts';
import type { SyncShoppingRepository } from '../src/lib/repository/shoppingRepository.ts';
import { InMemoryKeyValueStore } from '../src/lib/sync/keyValueStore.ts';
import { cachePrefix, type SyncScope } from '../src/lib/sync/namespaces.ts';
import { createSharedSyncRuntime, type AppSyncRuntime } from '../src/lib/sync/appTriggers.ts';
import type { PullSyncSummary } from '../src/lib/sync/pullSync.ts';
import {
  parseSharedBackup,
  serializeSharedBackup
} from '../src/lib/sync/backup.ts';
import {
  parseOwnRecordsBackup,
  serializeOwnRecordsBackup
} from '../src/lib/sync/exit.ts';
import { seedChoiceWrites } from '../src/lib/sync/seedChoice.ts';
import type { PantryData, QueuedScan } from '../src/lib/types.ts';

const ALICE = 'did:plc:e2ealice0000000000000000';
const BOB = 'did:plc:e2ebob000000000000000000';
const ALICE_HANDLE = 'alice.pds.test';
const BOB_HANDLE = 'bob.pds.test';

const OATS_BARCODE = '4006381333931';
const CORN_BARCODE = '96385074';
const RICE_BARCODE = '036000291452';
const OATS_KEY = barcodeItemKey(OATS_BARCODE)!;
const CORN_KEY = barcodeItemKey(CORN_BARCODE)!;
const RICE_KEY = barcodeItemKey(RICE_BARCODE)!;

const TID = nextTid(1_000, 7);

function fixedRandom(byte: number): (length: number) => Uint8Array {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`);
  return result.value as T;
}

function queuedScan(barcode: string, name: string, count: number): QueuedScan {
  return {
    key: barcode,
    barcode,
    name,
    brand: '',
    size: '',
    image: '',
    lowThreshold: 0,
    count,
    nameEdited: false,
    lookupState: 'done',
    createdAt: 1,
    updatedAt: 1
  };
}

function byId(items: PantryData['items'], id: string) {
  const item = items.find((entry) => entry.id === id);
  assert.ok(item, `expected item ${id}`);
  return item;
}

type FakeAccount = { did: string; handle: string };

type FakeSpace = {
  uri: string;
  authority: string;
  policy: Record<string, unknown>;
  members: Map<string, SpaceMember>;
  removed: Set<string>;
  records: Map<string, FakeStoredRecord>;
};

type FakeStoredRecord = {
  collection: PantryCollection;
  rkey: string;
  cid: string;
  value: unknown;
};

type PendingOAuth = {
  did: string;
  scope: string;
  state: string;
};

class FakeOAuthSession implements OAuthSessionLike {
  readonly did: string;
  readonly sub: string;
  private readonly scope: string;

  constructor(did: string, scope: string) {
    this.did = did;
    this.sub = did;
    this.scope = scope;
  }

  async getTokenInfo(_refresh?: boolean | 'auto'): Promise<TokenInfoLike> {
    return {
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      expired: false,
      scope: this.scope,
      iss: 'https://pds.fake.test',
      aud: 'https://pantry.grrrck.xyz',
      sub: this.did
    };
  }

  async fetchHandler(_path: `/${string}`, _init?: RequestInit): Promise<Response> {
    throw new Error('live OAuth fetch is forbidden in the e2e test');
  }

  async signOut(): Promise<void> {}
}

class FakeOAuthClient implements OAuthClientLike {
  private readonly backend: FakeAtprotoBackend;
  private readonly sessions = new Map<string, FakeOAuthSession>();

  constructor(_options: OfficialBrowserOAuthClientOptions, backend: FakeAtprotoBackend) {
    this.backend = backend;
  }

  async init(_refresh?: boolean): Promise<RawOAuthInitResult | undefined> {
    return undefined;
  }

  async initCallback(
    params?: URLSearchParams | null,
    _redirectUri?: string
  ): Promise<RawOAuthCallbackResult> {
    if (!params) throw new Error('OAuth callback parameters are missing');
    const state = params.get('state');
    const code = params.get('code');
    if (!state || !code) throw new Error('OAuth callback parameters are missing');
    const pending = this.backend.consumeOAuthCallback(state, code);
    const session = new FakeOAuthSession(pending.did, pending.scope);
    this.sessions.set(pending.did, session);
    return { session, state };
  }

  async initRestore(_refresh?: boolean): Promise<{ session: OAuthSessionLike } | undefined> {
    return undefined;
  }

  async restore(did: string, _refresh?: boolean | 'auto'): Promise<OAuthSessionLike> {
    const session = this.sessions.get(did);
    if (!session) throw new Error('No stored OAuth session');
    return session;
  }

  signInRedirect(identifier: string, options?: RawOAuthAuthorizeOptions): Promise<never> {
    this.backend.beginOAuthRedirect(identifier, options?.scope ?? '');
    return Promise.reject(new Error('User navigated back'));
  }

  async revoke(did: string): Promise<void> {
    this.sessions.delete(did);
  }
}

/**
 * One deterministic fake AT Protocol backend serving both simulated devices:
 * fake OAuth redirects/sessions, private Space lifecycle with authority-only
 * membership, two writer repos, small pages to force pagination, and
 * per-device offline transport failures. No live network or timers are used.
 */
class FakeAtprotoBackend {
  readonly pageSize = 2;
  readonly spaces = new Map<string, FakeSpace>();
  private readonly accounts = new Map<string, FakeAccount>();
  private readonly pendingOAuth = new Map<string, PendingOAuth>();
  private readonly offlineDids = new Set<string>();
  private readonly oauthSdkValue: OAuthSdkBindings;
  private readonly spaceSdkValue: SpaceSdkBindings;
  private readonly transportSdkValue: SpaceTransportSdkBindings;
  private spaceCounter = 0;
  private recordCounter = 0;
  private oauthCounter = 0;
  listPageCalls = 0;
  cursorPageCalls = 0;

  constructor() {
    this.accounts.set(ALICE_HANDLE, { did: ALICE, handle: ALICE_HANDLE });
    this.accounts.set(ALICE, { did: ALICE, handle: ALICE_HANDLE });
    this.accounts.set(BOB_HANDLE, { did: BOB, handle: BOB_HANDLE });
    this.accounts.set(BOB, { did: BOB, handle: BOB_HANDLE });

    const backend = this;
    this.oauthSdkValue = {
      BrowserOAuthClient: class extends FakeOAuthClient {
        constructor(options: OfficialBrowserOAuthClientOptions) {
          super(options, backend);
        }
      } as unknown as new (options: OfficialBrowserOAuthClientOptions) => OAuthClientLike,
      AtprotoDohHandleResolver: class {
        constructor(_options: { dohEndpoint: string | URL }) {}
      } as unknown as new (options: { dohEndpoint: string | URL }) => unknown
    };

    const clientClass: SpaceClientClassLike = {
      async createSpace(agent, _spaceType, input) {
        return backend.createSpaceClient(agent, String(input.skey ?? ''), input.policy);
      },
      openSpace(_spaceType, spaceUri, options) {
        return backend.openClient(options.agent, spaceUri);
      }
    };
    const spaceManager = {
      async open(agent: SpaceAgentLike, spaceUri: string) {
        return backend.openMemberspaceManager(agent, spaceUri);
      }
    };
    this.spaceSdkValue = {
      SpaceClient: clientClass,
      SpaceManager: spaceManager,
      MemberspacePolicyManager: class {},
      memberspace: {
        policy: {
          $build(input: { publicRead: boolean; publicWrite: boolean }) {
            return {
              $type: 'com.atproto.memberspace.policy',
              publicRead: input.publicRead,
              publicWrite: input.publicWrite
            };
          }
        }
      },
      pantrySpaceType: { $spaceType: PANTRY_SPACE_NSID, key: 'tid' }
    };
    this.transportSdkValue = {
      SpaceClient: clientClass as unknown as SpaceTransportSdkBindings['SpaceClient'],
      pantrySpaceType: this.spaceSdkValue.pantrySpaceType
    };
  }

  get oauthSdk(): OAuthSdkBindings {
    return this.oauthSdkValue;
  }

  get spaceSdk(): SpaceSdkBindings {
    return this.spaceSdkValue;
  }

  get transport(): SpaceTransport {
    return createSpaceTransport({ loadSdk: async () => this.transportSdkValue });
  }

  setOffline(did: string, offline: boolean): void {
    if (offline) this.offlineDids.add(did);
    else this.offlineDids.delete(did);
  }

  private resolveAccount(identifier: string): FakeAccount {
    const normalized = identifier.trim().toLowerCase();
    const account =
      this.accounts.get(normalized) ??
      this.accounts.get(identifier.trim()) ??
      [...this.accounts.values()].find((entry) => entry.handle.toLowerCase() === normalized);
    if (!account) throw new Error(`Unknown AT Protocol account: ${identifier}`);
    return account;
  }

  beginOAuthRedirect(identifier: string, scope: string): string {
    const account = this.resolveAccount(identifier);
    const state = `oauth-state-${++this.oauthCounter}`;
    this.pendingOAuth.set(state, { did: account.did, scope, state });
    return state;
  }

  takeOAuthCallbackParams(handleOrDid: string): URLSearchParams {
    const { did } = this.resolveAccount(handleOrDid);
    for (const pending of this.pendingOAuth.values()) {
      if (pending.did === did) {
        return new URLSearchParams({ state: pending.state, code: `code-${pending.state}` });
      }
    }
    throw new Error(`No pending OAuth redirect for ${handleOrDid}`);
  }

  consumeOAuthCallback(state: string, code: string): PendingOAuth {
    const pending = this.pendingOAuth.get(state);
    if (!pending || code !== `code-${state}`) {
      throw new Error('OAuth callback state or code is invalid');
    }
    this.pendingOAuth.delete(state);
    return pending;
  }

  private requireOnline(did: string): void {
    if (this.offlineDids.has(did)) {
      throw new TransportError({
        kind: 'transient',
        code: 'Offline',
        retryable: true,
        message: 'Device is offline'
      });
    }
  }

  private requireSpace(uri: string): FakeSpace {
    const space = this.spaces.get(uri);
    if (!space) throw new Error(`Space not found: ${uri}`);
    return space;
  }

  private requireRead(agent: SpaceAgentLike, uri: string): FakeSpace {
    this.requireOnline(agent.did);
    const space = this.requireSpace(uri);
    const member = space.members.get(agent.did);
    if (agent.did !== space.authority && !(member && (member.read || member.write))) {
      throw Object.assign(new Error('Space read forbidden'), {
        status: 403,
        error: 'Forbidden',
        name: 'XrpcResponseError'
      });
    }
    return space;
  }

  private requireWrite(agent: SpaceAgentLike, uri: string): FakeSpace {
    this.requireOnline(agent.did);
    const space = this.requireSpace(uri);
    const member = space.members.get(agent.did);
    if (agent.did !== space.authority && !(member && member.write)) {
      throw Object.assign(new Error('Space write forbidden'), {
        status: 403,
        error: 'Forbidden',
        name: 'XrpcResponseError'
      });
    }
    return space;
  }

  private createSpaceClient(agent: SpaceAgentLike, skeyInput: string, policy: unknown): FakeSpaceClient {
    this.requireOnline(agent.did);
    const skey = skeyInput || nextTid(1_000 + ++this.spaceCounter, 7);
    const uri = `at:space/${agent.did}/${PANTRY_SPACE_NSID}/${skey}`;
    if (this.spaces.has(uri)) {
      throw Object.assign(new Error('Space already exists'), {
        status: 409,
        error: 'AlreadyExists',
        name: 'XrpcResponseError'
      });
    }
    const members = new Map<string, SpaceMember>();
    members.set(agent.did, { did: agent.did, read: true, write: true });
    this.spaces.set(uri, {
      uri,
      authority: agent.did,
      policy: clone(policy as Record<string, unknown>),
      members,
      removed: new Set<string>(),
      records: new Map<string, FakeStoredRecord>()
    });
    return new FakeSpaceClient(this, agent, uri);
  }

  private openClient(agent: SpaceAgentLike, spaceUri: string): FakeSpaceClient {
    return new FakeSpaceClient(this, agent, spaceUri);
  }

  private openMemberspaceManager(agent: SpaceAgentLike, spaceUri: string): MemberspaceManagerLike {
    const backend = this;
    return {
      async putMembers(members: readonly SpaceMember[]): Promise<void> {
        backend.requireOnline(agent.did);
        const space = backend.requireSpace(spaceUri);
        if (space.authority !== agent.did) throw new Error('Only the Space authority can add members');
        for (const member of members) {
          space.members.set(member.did, { did: member.did, read: member.read, write: member.write });
          space.removed.delete(member.did);
        }
      },
      async removeMembers(dids: readonly string[]): Promise<void> {
        backend.requireOnline(agent.did);
        const space = backend.requireSpace(spaceUri);
        if (space.authority !== agent.did) throw new Error('Only the Space authority can remove members');
        for (const did of dids) {
          space.members.delete(did);
          if (did !== space.authority) space.removed.add(did);
        }
      },
      async *members(): AsyncIterable<unknown> {
        backend.requireOnline(agent.did);
        const space = backend.requireSpace(spaceUri);
        if (space.authority !== agent.did) throw new Error('Only the Space authority can list members');
        for (const member of space.members.values()) {
          yield {
            $type: 'com.atproto.memberspace.defs#member',
            did: member.did,
            read: member.read,
            write: member.write
          };
        }
      }
    };
  }

  writers(agent: SpaceAgentLike, spaceUri: string): unknown[] {
    this.requireRead(agent, spaceUri);
    const space = this.requireSpace(spaceUri);
    const active = [...space.members.values()]
      .filter((member) => member.read || member.write)
      .map((member) => member.did);
    if (!active.includes(space.authority)) active.unshift(space.authority);
    const sorted = [...new Set(active)].sort();
    const entries: unknown[] = sorted.map((did) => ({
      $type: 'com.atproto.space.defs#repoWrite',
      repo: did,
      repoRev: TID,
      spaceRev: TID
    }));
    for (const did of [...space.removed].sort()) {
      entries.push({
        $type: 'com.atproto.space.defs#repoRemoved',
        repo: did,
        spaceRev: TID
      });
    }
    return entries;
  }

  listRecords(agent: SpaceAgentLike, spaceUri: string, params: TransportListRecordsParams): unknown {
    this.listPageCalls += 1;
    if (params.cursor !== undefined) this.cursorPageCalls += 1;
    const space = this.requireRead(agent, spaceUri);
    const records = [...space.records.entries()]
      .filter(([key]) => key.startsWith(`${params.repo}|${params.collection}|`))
      .map(([, record]) => record)
      .sort((a, b) => (a.rkey < b.rkey ? -1 : a.rkey > b.rkey ? 1 : 0));
    const offset = params.cursor ? Number.parseInt(params.cursor, 10) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw new Error('Invalid list cursor');
    const pageSize = Math.min(params.limit ?? this.pageSize, this.pageSize);
    const slice = records.slice(offset, offset + pageSize);
    const next = offset + slice.length;
    return {
      records: slice.map((record) => ({
        collection: record.collection,
        rkey: record.rkey,
        cid: record.cid,
        value: clone(record.value)
      })),
      ...(next < records.length ? { cursor: String(next) } : {})
    };
  }

  getRecord(
    agent: SpaceAgentLike,
    spaceUri: string,
    collection: PantryCollection,
    rkey: string,
    repo: string
  ): unknown {
    const space = this.requireRead(agent, spaceUri);
    const record = space.records.get(`${repo}|${collection}|${rkey}`);
    if (!record) {
      throw Object.assign(new Error('Record not found'), {
        name: 'XrpcResponseError',
        error: 'RecordNotFound',
        status: 400,
        response: { status: 400 }
      });
    }
    return {
      uri: `at://${repo}/${collection}/${rkey}`,
      cid: record.cid,
      value: clone(record.value)
    };
  }

  putRecord(
    agent: SpaceAgentLike,
    spaceUri: string,
    record: Record<string, unknown>,
    rkey: string
  ): { uri: string; cid: string } {
    const space = this.requireWrite(agent, spaceUri);
    const collection = record.$type as PantryCollection;
    const cid = `bafye2e${++this.recordCounter}`;
    const key = `${agent.did}|${collection}|${rkey}`;
    space.records.set(key, {
      collection,
      rkey,
      cid,
      value: clone(record)
    });
    return { uri: `at://${agent.did}/${collection}/${rkey}`, cid };
  }

  deleteRecord(
    agent: SpaceAgentLike,
    spaceUri: string,
    collection: PantryCollection,
    rkey: string
  ): void {
    const space = this.requireWrite(agent, spaceUri);
    space.records.delete(`${agent.did}|${collection}|${rkey}`);
  }

  injectRawRecord(
    spaceUri: string,
    repo: string,
    collection: PantryCollection,
    rkey: string,
    value: unknown
  ): void {
    const space = this.requireSpace(spaceUri);
    space.records.set(`${repo}|${collection}|${rkey}`, {
      collection,
      rkey,
      cid: `bafyinjected${++this.recordCounter}`,
      value: clone(value)
    });
  }

  totalRecordCount(): number {
    let count = 0;
    for (const space of this.spaces.values()) count += space.records.size;
    return count;
  }

  snapshotSpace(spaceUri: string): Array<[string, FakeStoredRecord]> {
    const space = this.requireSpace(spaceUri);
    return [...space.records.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, record]) => [key, clone(record)]);
  }

  authorsInSpace(spaceUri: string): string[] {
    const space = this.requireSpace(spaceUri);
    return [...new Set([...space.records.keys()].map((key) => key.split('|')[0]!))].sort();
  }

  spacePolicy(spaceUri: string): Record<string, unknown> {
    return clone(this.requireSpace(spaceUri).policy);
  }

  spaceMembers(spaceUri: string): SpaceMember[] {
    return [...this.requireSpace(spaceUri).members.values()].map((member) => ({ ...member }));
  }
}

class FakeSpaceClient {
  readonly uri: string;
  private readonly backend: FakeAtprotoBackend;
  private readonly agent: SpaceAgentLike;

  constructor(backend: FakeAtprotoBackend, agent: SpaceAgentLike, uri: string) {
    this.backend = backend;
    this.agent = agent;
    this.uri = uri;
  }

  async *writers(_options?: {
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
  }): AsyncIterable<unknown> {
    for (const entry of this.backend.writers(this.agent, this.uri)) yield entry;
  }

  async listRecords(params: TransportListRecordsParams): Promise<unknown> {
    return this.backend.listRecords(this.agent, this.uri, params);
  }

  async getRecord(
    collection: string,
    rkey: string,
    options?: { repo?: string; signal?: AbortSignal }
  ): Promise<unknown> {
    return this.backend.getRecord(
      this.agent,
      this.uri,
      collection as PantryCollection,
      rkey,
      options?.repo ?? this.agent.did
    );
  }

  async putRecord(record: Record<string, unknown>, rkey: string): Promise<unknown> {
    return this.backend.putRecord(this.agent, this.uri, record, rkey);
  }

  async deleteRecord(collection: string, rkey: string): Promise<unknown> {
    this.backend.deleteRecord(this.agent, this.uri, collection as PantryCollection, rkey);
    return undefined;
  }
}

type MemoryStorage = {
  map: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

function createMemoryStorage(): MemoryStorage {
  const map = new Map<string, string>();
  return {
    map,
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
}

type Device = {
  name: string;
  did: string;
  handle: string;
  backend: FakeAtprotoBackend;
  clock: { now: number };
  random: (length: number) => Uint8Array;
  storage: MemoryStorage;
  localPantry: SyncPantryRepository;
  localShopping: SyncShoppingRepository;
  store: InMemoryKeyValueStore;
  active: ActivePantryRepository;
  auth: AuthSessionService;
  agent: SpaceAgentLike;
  runtime: AppSyncRuntime | null;
  run<T>(fn: () => T | Promise<T>): Promise<T>;
};

const originalWindow = (globalThis as { window?: unknown }).window;
const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
const originalFetch = globalThis.fetch;

function installStorage(storage: MemoryStorage): void {
  (globalThis as { window?: unknown }).window = {};
  (globalThis as { localStorage?: unknown }).localStorage = storage;
}

function restoreGlobals(): void {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = originalWindow;
  if (originalLocalStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
  else (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
  globalThis.fetch = originalFetch;
}

function forbidLiveNetwork(t: test.TestContext): void {
  globalThis.fetch = (async () => {
    throw new Error('live fetch is forbidden in the e2e test');
  }) as typeof fetch;
  t.after(restoreGlobals);
}

function createDevice(
  backend: FakeAtprotoBackend,
  options: { name: string; did: string; handle: string; now: number; randomByte: number }
): Device {
  const storage = createMemoryStorage();
  installStorage(storage);
  const clock = { now: options.now };
  const random = fixedRandom(options.randomByte);
  const localPantry = createLocalPantryRepository();
  const localShopping = createLocalShoppingRepository();
  const store = new InMemoryKeyValueStore();
  const auth = createBrowserOAuthSessionService({
    loadSdk: async () => backend.oauthSdk
  });
  const agent: SpaceAgentLike = {
    did: options.did,
    fetchHandler: async () => {
      throw new Error('live agent fetch is forbidden in the e2e test');
    }
  };
  const active = createActiveRepository({
    profile: 'prod',
    localPantry,
    localShopping,
    store,
    storage,
    now: () => clock.now,
    random,
    setSharedBatchDetector: null
  });
  const device: Device = {
    name: options.name,
    did: options.did,
    handle: options.handle,
    backend,
    clock,
    random,
    storage,
    localPantry,
    localShopping,
    store,
    active,
    auth,
    agent,
    runtime: null,
    async run<T>(fn: () => T | Promise<T>): Promise<T> {
      installStorage(storage);
      return await fn();
    }
  };
  return device;
}

async function readLocalPantry(device: Device): Promise<PantryData> {
  return clone(await device.run(() => device.localPantry.load()));
}

async function signInDevice(device: Device, identifier: string): Promise<void> {
  await assert.rejects(() => device.auth.signIn(identifier));
  const params = device.backend.takeOAuthCallbackParams(identifier);
  const callback = await device.auth.handleCallback(params);
  assert.equal(callback.session.did, device.did);
  assert.equal(callback.session.hasPantryScope, true);
  assert.equal(device.auth.activeDid, device.did);
}

function createRuntime(device: Device): AppSyncRuntime {
  const scope = device.active.getSharedScope();
  assert.ok(scope, `${device.name} must be in shared mode`);
  const runtime = createSharedSyncRuntime({
    scope,
    repository: { refresh: () => device.active.refresh() },
    store: device.store,
    auth: device.auth,
    transport: device.backend.transport,
    now: () => device.clock.now,
    random: device.random
  });
  device.runtime = runtime;
  return runtime;
}

function runtimeFor(device: Device): AppSyncRuntime {
  if (!device.runtime) return createRuntime(device);
  return device.runtime;
}

async function flushDevice(device: Device): Promise<{ acked: number; failed: number; stopped: string | null }> {
  const result = (await runtimeFor(device).flush('manual')) as {
    acked: number;
    failed: number;
    stopped: string | null;
  };
  assert.equal(result.stopped, null, `${device.name} flush stopped: ${String(result.stopped)}`);
  assert.equal(result.failed, 0, `${device.name} flush failed entries`);
  return result;
}

async function pullDevice(device: Device): Promise<PullSyncSummary> {
  const summary = (await runtimeFor(device).pull()) as PullSyncSummary;
  assert.equal(summary.status, 'ok', `${device.name} pull status ${summary.status}`);
  assert.deepEqual(summary.failures, [], `${device.name} pull failures`);
  return summary;
}

async function connectAndSync(device: Device, spaceUri: string): Promise<void> {
  const connected = await device.active.connectHousehold({
    accountDid: device.did,
    spaceUri
  });
  assert.equal(connected, true, `${device.name} connect failed: ${device.active.getStatus().error}`);
  createRuntime(device);
  await flushDevice(device);
  await pullDevice(device);
}

test('two-device household lifecycle converges offline, falls back local-only, exports, and re-seeds', async (t) => {
  forbidLiveNetwork(t);
  const backend = new FakeAtprotoBackend();
  const spaceService: SpaceService = createSpaceService({ loadSdk: async () => backend.spaceSdk });
  const alice = createDevice(backend, {
    name: 'alice',
    did: ALICE,
    handle: ALICE_HANDLE,
    now: 1_000,
    randomByte: 11
  });
  const bob = createDevice(backend, {
    name: 'bob',
    did: BOB,
    handle: BOB_HANDLE,
    now: 1_000,
    randomByte: 22
  });

  // Local-only pantries exist before either device signs in.
  await alice.run(async () => {
    unwrap(await alice.active.createItem({ name: 'Oats', barcode: OATS_BARCODE, brand: 'LocalCo' }, 3, 'manual'));
    unwrap(await alice.active.createItem({ name: 'Beans' }, 1, 'manual'));
  });
  await bob.run(async () => {
    unwrap(await bob.active.createItem({ name: 'Bob Oats', barcode: OATS_BARCODE }, 2, 'manual'));
    unwrap(await bob.active.createItem({ name: 'Corn', barcode: CORN_BARCODE }, 2, 'manual'));
  });
  const aliceLocalBefore = await readLocalPantry(alice);
  const bobLocalBefore = await readLocalPantry(bob);
  assert.equal(aliceLocalBefore.items.length, 2);
  assert.equal(bobLocalBefore.items.length, 2);

  // Fake OAuth sign-in for the authority using the real browser OAuth adapter.
  await signInDevice(alice, ALICE_HANDLE);

  // Authority creates a private household Space through the real Space adapter.
  const created = await spaceService.createSpace(alice.agent);
  assert.equal(created.authority, ALICE);
  assert.deepEqual(created.policy, { publicRead: false, publicWrite: false });
  assert.deepEqual(backend.spacePolicy(created.uri), {
    $type: 'com.atproto.memberspace.policy',
    publicRead: false,
    publicWrite: false
  });
  assert.equal('allowedApps' in backend.spacePolicy(created.uri), false);

  // Invite link round-trips the Space URI and authority.
  const inviteLink = createInviteLink(created.uri);
  assert.ok(inviteLink);
  const invite = parseInviteLink(inviteLink);
  assert.ok(invite);
  assert.equal(invite.spaceUri, created.uri);
  assert.equal(invite.authority, ALICE);

  // Second DID signs in, joins, and is approved by the authority.
  await signInDevice(bob, BOB_HANDLE);
  assert.equal(isExistingMember(backend.spaceMembers(created.uri), BOB), false);
  await spaceService.putMembers(alice.agent, created.uri, [{ did: BOB, read: true, write: true }]);
  const members = await spaceService.listMembers(alice.agent, created.uri);
  const bobMember = members.find((member) => member.did === BOB);
  assert.deepEqual(bobMember, { did: BOB, read: true, write: true });
  const writers = await backend.transport.listWriters(bob.agent, created.uri);
  assert.deepEqual(
    writers.filter((writer) => writer.status === 'active').map((writer) => writer.did).sort(),
    [ALICE, BOB].sort()
  );

  // Authority connects and seeds its local pantry into the household Space.
  await connectAndSync(alice, invite.spaceUri);
  assert.equal(alice.active.getStatus().mode, 'shared');
  alice.clock.now = 1_200;
  const seeded = unwrap(
    await alice.active.seedService.apply({
      role: 'authority',
      choice: 'seed',
      mode: 'seed',
      source: aliceLocalBefore,
      operationId: 'e2e-authority-seed'
    })
  );
  assert.equal(seeded.applied, true);
  assert.equal(seeded.createdItems, 2);
  assert.equal(seeded.movements, 2);
  await flushDevice(alice);
  await pullDevice(alice);
  assert.equal(alice.active.getData().items.length, 2);
  const beansId = alice.active.getData().items.find((item) => item.name === 'Beans')!.id;
  assert.ok(beansId.startsWith('manual-'));
  assert.deepEqual(await readLocalPantry(alice), aliceLocalBefore);

  // Seed retry is idempotent.
  const repeatedSeed = unwrap(
    await alice.active.seedService.apply({
      role: 'authority',
      choice: 'seed',
      mode: 'seed',
      source: aliceLocalBefore,
      operationId: 'e2e-authority-seed'
    })
  );
  assert.equal(repeatedSeed.applied, false);
  assert.equal(repeatedSeed.alreadyApplied, true);

  // Member connects, pulls the seeded household, and merges its local pantry.
  await connectAndSync(bob, invite.spaceUri);
  assert.equal(bob.active.getStatus().mode, 'shared');
  assert.deepEqual(
    bob.active.getData().items.map((item) => item.id),
    [OATS_KEY, beansId].sort(),
    'seeded Space visible before merge'
  );
  assert.deepEqual(await readLocalPantry(bob), bobLocalBefore);
  bob.clock.now = 1_500;
  const merged = unwrap(
    await bob.active.seedService.apply({
      role: 'member',
      choice: 'merge',
      mode: 'merge',
      source: bobLocalBefore,
      operationId: 'e2e-member-merge'
    })
  );
  assert.equal(merged.applied, true);
  assert.equal(merged.mergedItems, 1);
  assert.equal(merged.createdItems, 1);
  assert.equal(merged.unitsAdded, 4);
  await flushDevice(bob);
  await pullDevice(alice);
  await pullDevice(bob);

  const baselineAlice = clone(alice.active.getData());
  const baselineBob = clone(bob.active.getData());
  assert.deepEqual(baselineAlice, baselineBob, 'both devices fold the same seeded+merged household');
  assert.deepEqual(baselineAlice.items.map((item) => item.id), [OATS_KEY, CORN_KEY, beansId].sort());
  assert.equal(byId(baselineAlice.items, OATS_KEY).quantity, 5);
  assert.equal(byId(baselineAlice.items, OATS_KEY).name, 'Oats', 'existing shared metadata preserved on merge');
  assert.equal(byId(baselineAlice.items, OATS_KEY).brand, 'LocalCo');
  assert.equal(byId(baselineAlice.items, CORN_KEY).quantity, 2);
  assert.equal(byId(baselineAlice.items, beansId).quantity, 1);

  // Both devices go offline and make concurrent local-first changes.
  backend.setOffline(ALICE, true);
  backend.setOffline(BOB, true);
  const serverBeforeOffline = backend.totalRecordCount();
  const spaceBeforeOffline = JSON.stringify(backend.snapshotSpace(created.uri));

  alice.clock.now = 4_000;
  const batch = unwrap(
    await alice.run(() =>
      alice.active.applyScanQueue(
        [queuedScan(OATS_BARCODE, 'Oats', 2), queuedScan(RICE_BARCODE, 'Rice', 1)],
        'e2e-batch-1'
      )
    )
  );
  assert.equal(batch.applied, true);
  assert.equal(batch.unitsAdded, 3);
  assert.equal(batch.createdItems, 1);
  assert.equal(batch.updatedItems, 1);
  const repeatedBatch = unwrap(
    await alice.run(() =>
      alice.active.applyScanQueue(
        [queuedScan(OATS_BARCODE, 'Oats', 2), queuedScan(RICE_BARCODE, 'Rice', 1)],
        'e2e-batch-1'
      )
    )
  );
  assert.equal(repeatedBatch.applied, false);
  assert.equal(repeatedBatch.unitsAdded, 0);

  alice.clock.now = 4_500;
  const edited = unwrap(
    await alice.active.updateItem(CORN_KEY, {
      name: 'Sweet Corn',
      brand: 'AliceCo',
      lowThreshold: 2
    })
  );
  assert.equal(edited?.name, 'Sweet Corn');
  alice.clock.now = 4_600;
  assert.equal(unwrap(await alice.active.deleteItem(beansId)), true);
  alice.clock.now = 4_700;
  const alicePicks = unwrap(await alice.active.toggleShopping(RICE_KEY));
  assert.deepEqual(alicePicks, [RICE_KEY]);

  bob.clock.now = 5_000;
  const use = unwrap(await bob.active.adjustItem(OATS_KEY, -10, 'scan'));
  assert.ok(use);
  assert.equal(byId(bob.active.getData().items, OATS_KEY).quantity, 0, 'local use clamps at zero');
  bob.clock.now = 6_000;
  assert.equal(unwrap(await bob.active.undoMovement(use.id)), true);
  assert.equal(byId(bob.active.getData().items, OATS_KEY).quantity, 5, 'undo restores clamped effective delta');
  bob.clock.now = 6_500;
  const bobPicks = unwrap(await bob.active.toggleShopping(CORN_KEY));
  assert.deepEqual(bobPicks, [CORN_KEY]);

  // Offline writes stay in each device's cache/outbox and never reach the server.
  assert.equal(backend.totalRecordCount(), serverBeforeOffline, 'offline actions write no server records');
  assert.equal(JSON.stringify(backend.snapshotSpace(created.uri)), spaceBeforeOffline);
  const aliceOfflineView = clone(alice.active.getData());
  const bobOfflineView = clone(bob.active.getData());
  assert.notDeepEqual(aliceOfflineView, bobOfflineView, 'devices diverge while offline');
  assert.equal(byId(aliceOfflineView.items, OATS_KEY).quantity, 7);
  assert.equal(byId(aliceOfflineView.items, RICE_KEY).quantity, 1);
  assert.equal(aliceOfflineView.items.some((item) => item.id === beansId), false);
  assert.equal(byId(bobOfflineView.items, OATS_KEY).quantity, 5);
  assert.equal(bobOfflineView.items.some((item) => item.id === RICE_KEY), false);

  // Failed offline sync attempts are recoverable and leave queued changes intact.
  await assert.rejects(async () => {
    await runtimeFor(alice).flush('manual');
  });
  await assert.rejects(async () => {
    await runtimeFor(alice).pull();
  });
  await assert.rejects(async () => {
    await runtimeFor(bob).flush('manual');
  });
  await assert.rejects(async () => {
    await runtimeFor(bob).pull();
  });
  assert.equal(backend.totalRecordCount(), serverBeforeOffline);
  assert.equal(JSON.stringify(backend.snapshotSpace(created.uri)), spaceBeforeOffline);

  // Reconnect: requeue recoverable outbox entries, flush both devices, pull both.
  backend.setOffline(ALICE, false);
  backend.setOffline(BOB, false);
  const aliceRequeued = (await runtimeFor(alice).requeueRecoverable?.()) as number | undefined;
  assert.ok(typeof aliceRequeued === 'number' && aliceRequeued >= 1);
  const bobRequeued = (await runtimeFor(bob).requeueRecoverable?.()) as number | undefined;
  assert.ok(typeof bobRequeued === 'number' && bobRequeued >= 1);
  await flushDevice(alice);
  await flushDevice(bob);
  const cursorPagesBeforeReconnect = backend.cursorPageCalls;
  await pullDevice(alice);
  await pullDevice(bob);
  assert.ok(
    backend.cursorPageCalls > cursorPagesBeforeReconnect,
    'reconnect pulls follow cursor pages for collections larger than pageSize'
  );

  const convergedAlice = clone(alice.active.getData());
  const convergedBob = clone(bob.active.getData());
  assert.deepEqual(convergedAlice, convergedBob, 'both devices fold identical view after reconnect');
  assert.deepEqual(alice.active.getShoppingIds(), bob.active.getShoppingIds());
  assert.deepEqual(alice.active.getShoppingIds(), [CORN_KEY, RICE_KEY].sort());

  const oats = byId(convergedAlice.items, OATS_KEY);
  assert.equal(oats.quantity, 7, '5 baseline + 2 offline scan - 7 clamped use + 7 exact undo');
  const useMovement = convergedAlice.movements.find((movement) => movement.id === use.id);
  assert.ok(useMovement);
  assert.equal(useMovement.delta, -7, 'folded view carries the clamped effective delta');
  assert.equal(useMovement.undone, true);
  const undoMovement = convergedAlice.movements.find((movement) => movement.source === 'undo');
  assert.ok(undoMovement);
  assert.equal(undoMovement.delta, 7);
  assert.equal(undoMovement.undoOf, use.id);

  const corn = byId(convergedAlice.items, CORN_KEY);
  assert.equal(corn.quantity, 2);
  assert.equal(corn.name, 'Sweet Corn');
  assert.equal(corn.brand, 'AliceCo');
  assert.equal(corn.lowThreshold, 2);
  const rice = byId(convergedAlice.items, RICE_KEY);
  assert.equal(rice.quantity, 1);
  assert.equal(rice.name, 'Rice');
  assert.equal(convergedAlice.items.some((item) => item.id === beansId), false, 'tombstone hides deleted item');
  assert.ok(
    convergedAlice.movements.some((movement) => movement.itemId === beansId),
    'tombstone retains movement history'
  );
  assert.deepEqual(await readLocalPantry(alice), aliceLocalBefore);
  assert.deepEqual(await readLocalPantry(bob), bobLocalBefore);

  // Member signs out: back to local-only with its local pantry intact.
  await bob.active.signOut(async () => {
    await bob.auth.signOut();
  });
  assert.equal(bob.active.getStatus().mode, 'local-only');
  assert.equal(bob.active.getStatus().accountDid, null);
  assert.equal(bob.auth.activeDid, null);
  assert.equal(bob.active.getSharedScope(), null);
  assert.deepEqual(clone(bob.active.getData()), bobLocalBefore);
  assert.deepEqual(await readLocalPantry(bob), bobLocalBefore);
  const localAfterSignOut = unwrap(
    await bob.run(() => bob.active.createItem({ name: 'After sign out' }, 1, 'manual'))
  );
  assert.equal(localAfterSignOut.item.name, 'After sign out');
  assert.ok((await readLocalPantry(bob)).items.some((item) => item.name === 'After sign out'));

  // Authority exports folded backup and its own authored records.
  alice.clock.now = 7_000;
  const oldSpaceSnapshot = JSON.stringify(backend.snapshotSpace(created.uri));
  const foldedForBackup = clone(await alice.run(() => alice.active.load()));
  const leave = alice.active.createLeaveService({
    now: () => new Date('2026-12-30T12:00:00.000Z'),
    transport: backend.transport,
    agent: alice.agent,
    createNewSpace: async () => {
      const next = await spaceService.createSpace(alice.agent);
      return next.uri;
    }
  });
  const backup = await leave.exportFoldedBackup();
  assert.equal(backup.profile, 'prod');
  assert.equal(backup.exportedAt, '2026-12-30T12:00:00.000Z');
  assert.deepEqual(backup.items, foldedForBackup.items);
  assert.deepEqual(backup.movements, foldedForBackup.movements);
  const parsedBackup = parseSharedBackup(serializeSharedBackup(backup));
  assert.ok(parsedBackup);
  assert.deepEqual(parsedBackup.items, backup.items);

  const own = await leave.exportOwnRecords();
  assert.equal(own.accountDid, ALICE);
  assert.equal(own.spaceUri, created.uri);
  assert.equal(own.partial, false);
  assert.ok(own.records.length > 0);
  assert.ok(own.records.every((record) => record.authorDid === ALICE));
  assert.equal(own.schema.item, PANTRY_NSIDS.item);
  const parsedOwn = parseOwnRecordsBackup(serializeOwnRecordsBackup(own));
  assert.ok(parsedOwn);
  assert.deepEqual(parsedOwn.records, own.records);

  // Own-record exit re-seeds a brand-new private Space from the folded view.
  const oldScope = alice.active.getSharedScope();
  assert.ok(oldScope);
  const reseeded = unwrap(
    await leave.reSeedNewSpace({ operationId: 'e2e-reseed-1' })
  );
  assert.equal(reseeded.applied, true);
  assert.equal(reseeded.createdItems, 3);
  assert.equal(reseeded.movements, 3);
  assert.equal(reseeded.unitsAdded, 10);
  const newScope = alice.active.getSharedScope();
  assert.ok(newScope);
  assert.notEqual(newScope.spaceUri, oldScope.spaceUri);
  assert.equal(newScope.accountDid, ALICE);
  assert.equal(alice.active.getStatus().mode, 'shared');
  assert.deepEqual(backend.spacePolicy(newScope.spaceUri), {
    $type: 'com.atproto.memberspace.policy',
    publicRead: false,
    publicWrite: false
  });
  const reseededView = await alice.run(() => alice.active.load());
  assert.deepEqual(reseededView.items.map((item) => item.id), [RICE_KEY, OATS_KEY, CORN_KEY].sort());
  assert.equal(byId(reseededView.items, OATS_KEY).quantity, 7);
  assert.equal(byId(reseededView.items, CORN_KEY).quantity, 2);
  assert.equal(byId(reseededView.items, CORN_KEY).name, 'Sweet Corn');
  assert.equal(byId(reseededView.items, CORN_KEY).lowThreshold, 2);
  assert.equal(byId(reseededView.items, RICE_KEY).quantity, 1);
  assert.deepEqual(reseededView.items.some((item) => item.id === beansId), false);

  // Old Space records are untouched; new Space flushes and pulls cleanly as Alice.
  assert.equal(JSON.stringify(backend.snapshotSpace(created.uri)), oldSpaceSnapshot);
  runtimeFor(alice).dispose?.();
  alice.runtime = null;
  createRuntime(alice);
  await flushDevice(alice);
  await pullDevice(alice);
  assert.deepEqual(backend.authorsInSpace(newScope.spaceUri), [ALICE]);
  const newSpaceRecords = backend.snapshotSpace(newScope.spaceUri);
  assert.ok(newSpaceRecords.length > 0);
  assert.ok(
    newSpaceRecords.every(
      ([, record]) =>
        record.collection === PANTRY_ITEM_NSID || record.collection === PANTRY_MOVEMENT_NSID
    )
  );
  assert.equal(JSON.stringify(backend.snapshotSpace(created.uri)), oldSpaceSnapshot);
  assert.deepEqual(await readLocalPantry(alice), aliceLocalBefore);
});

test('member start-from-shared keeps local items out of the household and intact locally', async (t) => {
  forbidLiveNetwork(t);
  const backend = new FakeAtprotoBackend();
  const spaceService = createSpaceService({ loadSdk: async () => backend.spaceSdk });
  const alice = createDevice(backend, {
    name: 'alice',
    did: ALICE,
    handle: ALICE_HANDLE,
    now: 2_000,
    randomByte: 31
  });
  const bob = createDevice(backend, {
    name: 'bob',
    did: BOB,
    handle: BOB_HANDLE,
    now: 2_000,
    randomByte: 32
  });

  await alice.run(async () => {
    unwrap(await alice.active.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 3, 'manual'));
  });
  const aliceLocal = await readLocalPantry(alice);
  await bob.run(async () => {
    unwrap(await bob.active.createItem({ name: 'Tea', barcode: RICE_BARCODE }, 2, 'manual'));
  });
  const bobLocal = await readLocalPantry(bob);

  await signInDevice(alice, ALICE_HANDLE);
  const created = await spaceService.createSpace(alice.agent);
  const invite = parseInviteLink(createInviteLink(created.uri)!);
  assert.ok(invite);
  await connectAndSync(alice, invite.spaceUri);
  alice.clock.now = 2_200;
  unwrap(
    await alice.active.seedService.apply({
      role: 'authority',
      choice: 'seed',
      mode: 'seed',
      source: aliceLocal,
      operationId: 'start-shared-authority-seed'
    })
  );
  await flushDevice(alice);

  await signInDevice(bob, BOB_HANDLE);
  await spaceService.putMembers(alice.agent, invite.spaceUri, [{ did: BOB, read: true, write: true }]);
  await connectAndSync(bob, invite.spaceUri);
  await pullDevice(bob);

  // The member explicitly chooses start-from-shared: no seed/merge write occurs.
  assert.equal(seedChoiceWrites('start-from-shared'), false);
  assert.deepEqual(bob.active.getData().items.map((item) => item.id), [OATS_KEY]);
  assert.equal(byId(bob.active.getData().items, OATS_KEY).quantity, 3);
  assert.deepEqual(await readLocalPantry(bob), bobLocal);
  assert.equal(bobLocal.items[0].name, 'Tea');
  await flushDevice(bob);
  await pullDevice(alice);
  await pullDevice(bob);
  assert.deepEqual(alice.active.getData(), bob.active.getData());
  assert.equal(bob.active.getData().items.some((item) => item.id === RICE_KEY), false);
  assert.deepEqual(await readLocalPantry(bob), bobLocal);
});

test('invalid and corrupt inputs are rejected or skipped without losing local or shared data', async (t) => {
  forbidLiveNetwork(t);
  const backend = new FakeAtprotoBackend();
  const spaceService = createSpaceService({ loadSdk: async () => backend.spaceSdk });
  const alice = createDevice(backend, {
    name: 'alice',
    did: ALICE,
    handle: ALICE_HANDLE,
    now: 3_000,
    randomByte: 41
  });

  // Invalid invite/token inputs and invalid Space creation requests are rejected.
  assert.equal(parseInviteLink('https://pantry.grrrck.xyz/?pantry-invite=not-a-token'), null);
  assert.equal(decodeInviteToken('not-a-token'), null);
  assert.equal(createInviteLink('at:space/not-a-did/xyz.grrrck.pantry.space/not-a-tid'), null);
  await assert.rejects(
    () => spaceService.createSpace(alice.agent, { skey: 'not-a-tid' }),
    (error: unknown) => error instanceof Error && error.name === 'SpaceError'
  );
  assert.equal(backend.spaces.size, 0);

  // Tampered OAuth callbacks fail without signing in.
  await assert.rejects(() =>
    alice.auth.handleCallback(new URLSearchParams({ state: 'unknown', code: 'code-unknown' }))
  );
  assert.equal(alice.auth.activeDid, null);

  await alice.run(async () => {
    unwrap(await alice.active.createItem({ name: 'Oats', barcode: OATS_BARCODE }, 2, 'manual'));
  });
  const localBefore = await readLocalPantry(alice);

  // Invalid Space URI connection falls back to local-only with no shared writes.
  assert.equal(
    await alice.active.connectHousehold({ accountDid: ALICE, spaceUri: 'not-a-space' }),
    false
  );
  assert.equal(alice.active.getStatus().mode, 'local-only');
  assert.equal(alice.active.getStatus().errorKind, 'config');
  assert.deepEqual(clone(alice.active.getData()), localBefore);
  assert.deepEqual(await alice.store.listKeys(''), []);

  // Establish one valid Space and write one valid item.
  await signInDevice(alice, ALICE_HANDLE);
  const created = await spaceService.createSpace(alice.agent);
  await connectAndSync(alice, created.uri);
  alice.clock.now = 3_200;
  unwrap(
    await alice.active.seedService.apply({
      role: 'authority',
      choice: 'seed',
      mode: 'seed',
      source: localBefore,
      operationId: 'invalid-case-seed'
    })
  );
  await flushDevice(alice);
  await pullDevice(alice);
  const validView = clone(alice.active.getData());
  const scope = alice.active.getSharedScope();
  assert.ok(scope);

  // Corrupt cached envelopes are ignored by refreshes.
  await alice.store.put(`${cachePrefix(scope)}corrupt-json`, '{not-json');
  await alice.store.put(
    `${cachePrefix(scope)}corrupt-envelope`,
    JSON.stringify({ version: 1, authorDid: ALICE })
  );
  await alice.run(() => alice.active.refresh());
  assert.deepEqual(alice.active.getData(), validView);

  // Invalid seed request and invalid backup import fail safely with no view change.
  const badSeed = await alice.active.seedService.apply({
    role: 'authority',
    choice: 'seed',
    mode: 'seed',
    source: localBefore,
    operationId: ''
  });
  assert.equal(badSeed.ok, false);
  if (!badSeed.ok) assert.equal(badSeed.error.code, 'invalid-input');
  assert.deepEqual(alice.active.getData(), validView);

  const badImport = await alice.active.importData(
    { version: 1, items: 'not-an-array' },
    { operationId: 'bad-import' }
  );
  assert.equal(badImport.ok, false);
  if (!badImport.ok) assert.equal(badImport.error.code, 'invalid-input');
  assert.deepEqual(alice.active.getData(), validView);

  // Malformed backups and own-record exports are rejected by their parsers.
  assert.equal(parseSharedBackup('{broken'), null);
  assert.equal(parseSharedBackup({ version: 1, items: 'nope' }), null);
  assert.equal(parseOwnRecordsBackup('{broken'), null);
  const leave = alice.active.createLeaveService({
    now: () => new Date('2026-12-30T12:00:00.000Z')
  });
  const own = await leave.exportOwnRecords();
  assert.ok(own.records.length > 0);
  assert.ok(parseOwnRecordsBackup(serializeOwnRecordsBackup(own)));
  const foreignOwn = clone(own);
  foreignOwn.records[0]!.authorDid = BOB;
  assert.equal(parseOwnRecordsBackup(foreignOwn), null);
  assert.equal(parseOwnRecordsBackup({ ...clone(own), kind: 'other' }), null);

  // Corrupt remote records are skipped by pull; valid records still fold.
  backend.injectRawRecord(created.uri, ALICE, PANTRY_ITEM_NSID, 'corrupt-record', 'not-a-record');
  backend.injectRawRecord(
    created.uri,
    ALICE,
    PANTRY_SHOPPING_PICK_NSID,
    'corrupt-pick',
    { $type: PANTRY_SHOPPING_PICK_NSID, itemKey: OATS_KEY, selected: 'yes', timestamp: 1 }
  );
  const pulled = await pullDevice(alice);
  assert.ok(pulled.skipped.length >= 2, 'malformed remote records are reported as skipped');
  assert.deepEqual(alice.active.getData(), validView);
  assert.equal(alice.active.getData().items.some((item) => item.id === 'corrupt-record'), false);
  assert.deepEqual(alice.active.getShoppingIds(), []);

  // Local pantry data was never touched or truncated by any rejected input.
  assert.deepEqual(await readLocalPantry(alice), localBefore);
  assert.equal(alice.active.getStatus().mode, 'shared');
});
