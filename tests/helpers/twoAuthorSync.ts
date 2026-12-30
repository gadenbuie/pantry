import assert from 'node:assert/strict';
import {
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID,
  PANTRY_SHOPPING_PICK_NSID,
  type ItemMetadataRecord,
  type PantryCollection,
  type ShoppingPickRecord,
  type StockMovementRecord
} from '../../src/lib/shared/records.ts';
import {
  wireToItemMetadata,
  wireToMovement,
  wireToShoppingPick,
  type WireRecord
} from '../../src/lib/atproto/records.ts';
import type { SpaceWriter } from '../../src/lib/atproto/space.ts';
import type {
  ListTransportPageOptions,
  ListTransportRecordsOptions,
  ListTransportWritersOptions,
  SpaceAgentLike,
  SpaceTransport,
  TransportRecord,
  TransportRecordPage
} from '../../src/lib/atproto/transport.ts';
import type {
  AuthCallbackResult,
  AuthInitResult,
  AuthSessionProfile,
  AuthSessionService
} from '../../src/lib/atproto/oauth.ts';
import { barcodeItemKey, type ItemKey } from '../../src/lib/shared/keys.ts';
import { foldAllMovements, foldItemMovements } from '../../src/lib/shared/fold.ts';
import type { SharedPantryView } from '../../src/lib/shared/view.ts';
import type { PantryItem, QueuedScan } from '../../src/lib/types.ts';
import type { RepositoryResult } from '../../src/lib/repository/pantryRepository.ts';
import {
  createSharedPantryRepository,
  parseCachedSpaceRecord,
  type SharedPantryRepository
} from '../../src/lib/repository/sharedPantryRepository.ts';
import {
  createSharedShoppingRepository,
  type SharedShoppingRepository
} from '../../src/lib/repository/sharedShoppingRepository.ts';
import { InMemoryKeyValueStore } from '../../src/lib/sync/keyValueStore.ts';
import { cachePrefix, type SyncScope } from '../../src/lib/sync/namespaces.ts';
import { Outbox } from '../../src/lib/sync/outbox.ts';
import { createOutboxFlusher, type OutboxFlusher } from '../../src/lib/sync/outboxFlusher.ts';
import { pullSharedPantry } from '../../src/lib/sync/pullSync.ts';

export const OATS_BARCODE = '4006381333931';
export const CORN_BARCODE = '96385074';
export const RICE_BARCODE = '036000291452';
export const OATS_KEY = barcodeItemKey(OATS_BARCODE)!;
export const CORN_KEY = barcodeItemKey(CORN_BARCODE)!;
export const RICE_KEY = barcodeItemKey(RICE_BARCODE)!;

export const SPACE_URI = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
export const ALICE = 'did:plc:alice';
export const BOB = 'did:plc:bob';

export function fixedRandom(byte: number) {
  return (length: number) => Uint8Array.from({ length }, () => byte);
}

export function unwrap<T>(result: RepositoryResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`);
  return (result as { ok: true; value: T }).value;
}

export function byId(items: PantryItem[], id: string): PantryItem {
  const item = items.find((entry) => entry.id === id);
  assert.ok(item, `expected item ${id}`);
  return item;
}

export function queued(
  patch: Partial<QueuedScan> & { name: string; count: number }
): QueuedScan {
  const barcode = patch.barcode;
  return {
    key: patch.key ?? barcode ?? `manual-${patch.name}`,
    ...(barcode ? { barcode } : {}),
    name: patch.name,
    brand: patch.brand ?? '',
    size: patch.size ?? '',
    image: patch.image ?? '',
    lowThreshold: patch.lowThreshold ?? 0,
    count: patch.count,
    nameEdited: patch.nameEdited ?? false,
    lookupState: patch.lookupState ?? 'done',
    createdAt: patch.createdAt ?? 1,
    updatedAt: patch.updatedAt ?? 1
  };
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

type StoredServerRecord = {
  authorDid: string;
  collection: PantryCollection;
  recordKey: string;
  value: WireRecord;
};

/**
 * One fake household Space: every member's writes land in their own repo, and
 * pulls list records from the same shared writer set. No network or timers.
 */
export class SharedFakeServer {
  readonly writers = [ALICE, BOB];
  private readonly records = new Map<string, StoredServerRecord>();
  private readonly transport: SpaceTransport;

  constructor() {
    this.transport = {
      listWriters: async (
        _agent: SpaceAgentLike,
        _spaceUri: string,
        _options?: ListTransportWritersOptions
      ): Promise<SpaceWriter[]> =>
        this.writers.map((did) => ({
          did,
          status: 'active',
          spaceRev: 'rev-1',
          repoRev: 'repo-1'
        })),

      listRecordPage: async (
        _agent: SpaceAgentLike,
        _spaceUri: string,
        options: ListTransportPageOptions
      ): Promise<TransportRecordPage> => ({
        authorDid: options.authorDid,
        collection: options.collection,
        records: this.list(options.authorDid, options.collection),
        skipped: []
      }),

      listAllRecords: async (
        _agent: SpaceAgentLike,
        _spaceUri: string,
        options?: ListTransportRecordsOptions
      ) => {
        const authors = options?.authorDid ? [options.authorDid] : this.writers;
        const collections: PantryCollection[] = options?.collection
          ? [options.collection]
          : [PANTRY_ITEM_NSID, PANTRY_MOVEMENT_NSID, PANTRY_SHOPPING_PICK_NSID];
        const records: TransportRecord[] = [];
        for (const authorDid of authors) {
          for (const collection of collections) {
            records.push(...this.list(authorDid, collection));
          }
        }
        return { records, failures: [], skipped: [] };
      },

      getRecord: async (
        _agent: SpaceAgentLike,
        _spaceUri: string,
        options
      ): Promise<TransportRecord | null> => {
        const stored = this.records.get(
          this.key(options.authorDid, options.collection, options.recordKey)
        );
        if (!stored) return null;
        return {
          authorDid: stored.authorDid,
          collection: stored.collection,
          recordKey: stored.recordKey,
          value: cloneJson(stored.value)
        };
      },

      putRecord: async (agent, _spaceUri, input) => {
        assert.ok(agent?.did, 'putRecord requires an authenticated agent');
        const value = cloneJson(input.record as WireRecord);
        assert.equal(
          (value as { $type?: unknown }).$type,
          input.collection,
          'wire record collection matches'
        );
        this.put(agent.did, input.collection, input.recordKey, value);
        return {
          uri: `at://${agent.did}/${input.collection}/${input.recordKey}`,
          cid: 'bafyconvergence'
        };
      },

      deleteRecord: async (agent, _spaceUri, input) => {
        this.records.delete(this.key(agent.did, input.collection, input.recordKey));
      }
    };
  }

  getTransport(): SpaceTransport {
    return this.transport;
  }

  put(
    authorDid: string,
    collection: PantryCollection,
    recordKey: string,
    value: WireRecord
  ): void {
    this.records.set(this.key(authorDid, collection, recordKey), {
      authorDid,
      collection,
      recordKey,
      value: cloneJson(value)
    });
  }

  list(authorDid: string, collection: PantryCollection): TransportRecord[] {
    const prefix = `${authorDid}/${collection}/`;
    return [...this.records.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, stored]) => ({
        authorDid: stored.authorDid,
        collection: stored.collection,
        recordKey: stored.recordKey,
        value: cloneJson(stored.value)
      }))
      .sort((a, b) => (a.recordKey < b.recordKey ? -1 : a.recordKey > b.recordKey ? 1 : 0));
  }

  private key(authorDid: string, collection: PantryCollection, recordKey: string): string {
    return `${authorDid}/${collection}/${recordKey}`;
  }
}

function profileFor(did: string): AuthSessionProfile {
  return {
    did,
    sub: did,
    issuer: 'https://pds.example',
    audience: 'https://pds.example',
    scope: 'atproto',
    hasPantryScope: true,
    expiresAt: null,
    expired: false
  };
}

class FakeAuth implements AuthSessionService {
  activeDid: string | null;

  constructor(did: string) {
    this.activeDid = did;
  }

  async initialize(): Promise<AuthInitResult> {
    throw new Error('not used in convergence tests');
  }

  async handleCallback(): Promise<AuthCallbackResult> {
    throw new Error('not used in convergence tests');
  }

  async restore(did: string): Promise<AuthSessionProfile> {
    this.activeDid = did;
    return profileFor(did);
  }

  async signIn(): Promise<never> {
    throw new Error('not used in convergence tests');
  }

  async getSessionProfile(): Promise<AuthSessionProfile | null> {
    return this.activeDid ? profileFor(this.activeDid) : null;
  }

  async refreshSession(): Promise<AuthSessionProfile | null> {
    return this.activeDid ? profileFor(this.activeDid) : null;
  }

  async fetch(): Promise<Response> {
    throw new Error('not used in convergence tests');
  }

  async signOut(): Promise<void> {
    this.activeDid = null;
  }
}

export type Member = {
  did: string;
  scope: SyncScope;
  store: InMemoryKeyValueStore;
  repo: SharedPantryRepository;
  shopping: SharedShoppingRepository;
  outbox: Outbox;
  auth: FakeAuth;
  flusher: OutboxFlusher;
  agent: SpaceAgentLike;
  server: SharedFakeServer;
  now: () => number;
  setNow: (value: number) => void;
};

export function createMember(
  server: SharedFakeServer,
  did: string,
  options: { now: number; randomByte: number }
): Member {
  const store = new InMemoryKeyValueStore();
  let clock = options.now;
  const now = () => clock;
  const random = fixedRandom(options.randomByte);
  const scope: SyncScope = { profile: 'prod', accountDid: did, spaceUri: SPACE_URI };
  const repo = createSharedPantryRepository({ store, scope, now, random });
  const shopping = createSharedShoppingRepository(repo);
  const outbox = new Outbox({ store, now, random });
  const auth = new FakeAuth(did);
  const flusher = createOutboxFlusher({
    scope,
    outbox,
    transport: server.getTransport(),
    auth
  });
  const agent: SpaceAgentLike = {
    did,
    fetchHandler: async () => {
      throw new Error('live fetch is forbidden in convergence tests');
    }
  };
  return {
    did,
    scope,
    store,
    repo,
    shopping,
    outbox,
    auth,
    flusher,
    agent,
    server,
    now,
    setNow(value: number) {
      clock = value;
    }
  };
}

export async function flushMember(member: Member): Promise<void> {
  const result = await member.flusher.flush();
  assert.equal(result.stopped, null, `${member.did} flush stopped: ${result.stopped}`);
  assert.equal(result.failed, 0, `${member.did} flush failed entries: ${result.failed}`);
}

export async function pullMember(member: Member) {
  const summary = await pullSharedPantry({
    store: member.store,
    scope: member.scope,
    transport: member.server.getTransport(),
    agent: member.agent,
    onRefold: () => member.repo.refresh()
  });
  assert.equal(summary.status, 'ok', `${member.did} pull status ${summary.status}`);
  assert.deepEqual(summary.failures, [], `${member.did} pull failures`);
  return summary;
}

export async function syncAll(members: Member[]): Promise<void> {
  for (const member of members) await flushMember(member);
  for (const member of members) await pullMember(member);
}

export async function cachedDomainRecords(member: Member): Promise<{
  metadata: ItemMetadataRecord[];
  movements: StockMovementRecord[];
  picks: ShoppingPickRecord[];
}> {
  const metadata: ItemMetadataRecord[] = [];
  const movements: StockMovementRecord[] = [];
  const picks: ShoppingPickRecord[] = [];
  const keys = await member.store.listKeys(cachePrefix(member.scope));
  for (const key of keys) {
    const raw = await member.store.get(key);
    assert.ok(raw, `missing cache value for ${key}`);
    assert.equal(
      /"quantity"\s*:/.test(raw),
      false,
      'cached shared records never store a derived quantity'
    );
    const parsed = parseCachedSpaceRecord(JSON.parse(raw));
    assert.ok(parsed, `cache key ${key} is a valid cached Space record`);
    const coordinates = { authorDid: parsed.authorDid, recordKey: parsed.recordKey };
    switch (parsed.collection) {
      case PANTRY_ITEM_NSID:
        metadata.push(wireToItemMetadata(parsed.record, coordinates));
        break;
      case PANTRY_MOVEMENT_NSID:
        movements.push(wireToMovement(parsed.record, coordinates));
        break;
      case PANTRY_SHOPPING_PICK_NSID:
        picks.push(wireToShoppingPick(parsed.record, coordinates));
        break;
    }
  }
  return { metadata, movements, picks };
}

export function assertViewQuantitiesDeriveFromMovements(
  view: SharedPantryView,
  records: { movements: StockMovementRecord[] },
  label: string
): void {
  const folds = foldAllMovements(records.movements);
  for (const item of view.data.items) {
    const perItem = foldItemMovements(
      records.movements.filter((movement) => movement.itemKey === item.id)
    );
    const expected = folds.get(item.id as ItemKey)?.quantity ?? 0;
    assert.equal(item.quantity, expected, `${label}: ${item.id} folds to view quantity`);
    assert.equal(item.quantity, perItem.quantity, `${label}: ${item.id} per-item fold agrees`);
  }
}

/** Assert both members fold identical PantryData and quantity comes from movement records. */
export async function assertConverged(
  alice: Member,
  bob: Member
): Promise<SharedPantryView> {
  const aliceView = await alice.repo.loadView();
  const bobView = await bob.repo.loadView();
  assert.deepEqual(aliceView.data, bobView.data, 'both members fold identical PantryData');
  assert.deepEqual(
    aliceView.selectedShoppingIds,
    bobView.selectedShoppingIds,
    'both members resolve identical shopping picks'
  );
  for (const member of [alice, bob]) {
    const view = member.did === alice.did ? aliceView : bobView;
    const records = await cachedDomainRecords(member);
    assertViewQuantitiesDeriveFromMovements(view, records, member.did);
  }
  return aliceView;
}

export async function createWorld(options: {
  now: number;
  randomBytes: [number, number];
}) {
  const server = new SharedFakeServer();
  const alice = createMember(server, ALICE, {
    now: options.now,
    randomByte: options.randomBytes[0]
  });
  const bob = createMember(server, BOB, {
    now: options.now,
    randomByte: options.randomBytes[1]
  });
  return { server, alice, bob };
}
