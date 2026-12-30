import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryKeyValueStore,
  IndexedDbKeyValueStore,
  SYNC_DATABASE_NAME,
  SYNC_DATABASE_VERSION,
  SYNC_OBJECT_STORE,
  getJson,
  putJson
} from '../src/lib/sync/keyValueStore.ts';
import {
  assertSyncScope,
  cacheKey,
  cachePrefix,
  outboxKey,
  outboxPrefix,
  scopePrefix,
  type SyncScope
} from '../src/lib/sync/namespaces.ts';

const spaceA = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/household';
const spaceB = 'at:space/did:plc:authority/xyz.grrrck.pantry.space/cabin';

const aliceProd: SyncScope = {
  profile: 'prod',
  accountDid: 'did:plc:alice',
  spaceUri: spaceA
};
const aliceDev: SyncScope = { ...aliceProd, profile: 'dev' };
const bobProd: SyncScope = { ...aliceProd, accountDid: 'did:plc:bob' };
const aliceProdCabin: SyncScope = { ...aliceProd, spaceUri: spaceB };

test('namespace keys isolate profile, account DID, and Space URI', () => {
  const scopes = [aliceProd, aliceDev, bobProd, aliceProdCabin];
  const prefixes = new Set(scopes.map(scopePrefix));
  assert.equal(prefixes.size, scopes.length);

  assert.match(scopePrefix(aliceProd), /^pantry-prod-sync-v1\//);
  assert.match(scopePrefix(aliceDev), /^pantry-dev-sync-v1\//);
  assert.ok(scopePrefix(aliceProd).includes(encodeURIComponent('did:plc:alice')));
  assert.ok(scopePrefix(aliceProd).includes(encodeURIComponent(spaceA)));

  for (const scope of scopes) {
    assert.ok(cacheKey(scope, 'item-1').startsWith(cachePrefix(scope)));
    assert.ok(outboxKey(scope, 'entry-1').startsWith(outboxPrefix(scope)));
  }

  assert.notEqual(cacheKey(aliceProd, 'same'), cacheKey(aliceDev, 'same'));
  assert.notEqual(cacheKey(aliceProd, 'same'), cacheKey(bobProd, 'same'));
  assert.notEqual(cacheKey(aliceProd, 'same'), cacheKey(aliceProdCabin, 'same'));
  assert.notEqual(cacheKey(aliceProd, 'same'), outboxKey(aliceProd, 'same'));
  assert.notEqual(cachePrefix(aliceProd), outboxPrefix(aliceProd));
});

test('record keys are encoded so separators and percent escapes cannot collide', () => {
  const keys = ['a/b', 'a%2Fb', 'a', 'a/b/c', 'bc-0123', 'at:space/x'];
  const built = keys.map((key) => cacheKey(aliceProd, key));
  assert.equal(new Set(built).size, keys.length);

  assert.notEqual(cacheKey(aliceProd, 'a/b'), cacheKey(aliceProd, 'a') + 'b');
  assert.ok(cacheKey(aliceProd, 'a/b').startsWith(cachePrefix(aliceProd)));
  assert.ok(!cacheKey(aliceProd, 'a/b').startsWith(cachePrefix(bobProd)));
});

test('invalid scopes and key parts are rejected instead of silently reading another scope', () => {
  assert.throws(() => assertSyncScope({ ...aliceProd, profile: 'staging' as never }), /profile/i);
  for (const badDid of ['', 'not-a-did', 'did:plc:', 'did:plc:has space', 'did:plc:a/b', 'DID:plc:a']) {
    assert.throws(() => assertSyncScope({ ...aliceProd, accountDid: badDid }), /DID/i);
  }
  for (const badSpace of [
    '',
    'at://did:plc:authority/space',
    'at:space/did:plc:authority/space',
    'at:space/did:plc:authority/space/key/extra',
    'at:space//space/key',
    'at:space/did:plc:authority/space/key with space',
    'at:space/did:plc:authority/space/key?query',
    'at:space/did:plc:authority/space/key#frag'
  ]) {
    assert.throws(() => assertSyncScope({ ...aliceProd, spaceUri: badSpace }), /Space URI/i);
  }

  for (const badKey of ['', '   ', '\uD800']) {
    assert.throws(() => cacheKey(aliceProd, badKey), /record key/i);
    assert.throws(() => outboxKey(aliceProd, badKey), /outbox entry id/i);
  }
});

test('in-memory store round-trips get, put, delete, list, and clear by prefix', async () => {
  const store = new InMemoryKeyValueStore();
  await store.put('b/two', '2');
  await store.put('a/one', '1');
  await store.put('a/three', '3');

  assert.equal(await store.get('a/one'), '1');
  assert.equal(await store.get('missing'), undefined);
  await store.put('a/one', 'updated');
  assert.equal(await store.get('a/one'), 'updated');
  assert.deepEqual(await store.listKeys('a/'), ['a/one', 'a/three']);
  assert.deepEqual(await store.listKeys(''), ['a/one', 'a/three', 'b/two']);
  assert.deepEqual(await store.listKeys('nope/'), []);

  await store.delete('a/one');
  await store.delete('never-there');
  assert.equal(await store.get('a/one'), undefined);
  assert.deepEqual(await store.listKeys('a/'), ['a/three']);

  await store.clearPrefix('a/');
  assert.deepEqual(await store.listKeys('a/'), []);
  assert.deepEqual(await store.listKeys(''), ['b/two']);

  await store.clearPrefix('');
  assert.deepEqual(await store.listKeys(''), []);

  await assert.rejects(() => store.put('', 'x'), /non-empty string/);
  await assert.rejects(() => store.put('key', 42 as never), /must be a string/);

  const other = new InMemoryKeyValueStore();
  assert.equal(await other.get('b/two'), undefined);
});

test('namespaced cache and outbox reads and clears never cross scopes', async () => {
  const store = new InMemoryKeyValueStore();
  const scopes = [aliceProd, aliceDev, bobProd, aliceProdCabin];
  for (const scope of scopes) {
    await store.put(cacheKey(scope, 'bc-0123'), `cache:${scope.profile}:${scope.accountDid}:${scope.spaceUri}`);
    await store.put(outboxKey(scope, 'entry-1'), `outbox:${scope.profile}:${scope.accountDid}:${scope.spaceUri}`);
  }

  assert.equal(await store.get(cacheKey(aliceProd, 'bc-0123')), `cache:prod:did:plc:alice:${spaceA}`);
  assert.equal(await store.get(cacheKey(bobProd, 'bc-0123')), `cache:prod:did:plc:bob:${spaceA}`);
  assert.equal(await store.get(cacheKey(aliceProdCabin, 'bc-0123')), `cache:prod:did:plc:alice:${spaceB}`);

  assert.deepEqual(await store.listKeys(cachePrefix(aliceProd)), [cacheKey(aliceProd, 'bc-0123')]);
  assert.deepEqual(await store.listKeys(outboxPrefix(aliceProd)), [outboxKey(aliceProd, 'entry-1')]);

  await store.clearPrefix(outboxPrefix(aliceProd));
  assert.deepEqual(await store.listKeys(outboxPrefix(aliceProd)), []);
  assert.deepEqual(await store.listKeys(cachePrefix(aliceProd)), [cacheKey(aliceProd, 'bc-0123')]);
  assert.deepEqual(await store.listKeys(scopePrefix(bobProd)).then((keys) => keys.length), 2);

  await store.clearPrefix(scopePrefix(aliceProd));
  assert.deepEqual(await store.listKeys(scopePrefix(aliceProd)), []);
  for (const scope of [aliceDev, bobProd, aliceProdCabin]) {
    assert.equal((await store.listKeys(scopePrefix(scope))).length, 2);
  }
});

test('missing and corrupted JSON values resolve safely', async () => {
  const store = new InMemoryKeyValueStore();
  const key = cacheKey(aliceProd, 'broken');

  assert.equal(await store.get(key), undefined);
  assert.equal(await getJson(store, key), undefined);

  await store.put(key, '{not valid json');
  assert.equal(await store.get(key), '{not valid json');
  assert.equal(await getJson(store, key), undefined);

  await putJson(store, key, { name: 'Oats', count: 2 });
  assert.deepEqual(await getJson<{ name: string; count: number }>(store, key), {
    name: 'Oats',
    count: 2
  });

  await store.delete(key);
  assert.equal(await getJson(store, key), undefined);
});

function createFakeDatabase(values = new Map<string, string>()) {
  let closed = false;
  const db = {
    objectStoreNames: { contains: () => true },
    close: () => {
      closed = true;
    },
    onversionchange: null as (() => void) | null,
    transaction: () => {
      if (closed) throw new DOMException('The database connection is closed', 'InvalidStateError');
      const store = {
        get: (key: string) => {
          const request: { result?: unknown; onsuccess?: () => void } = {};
          queueMicrotask(() => {
            request.result = values.get(key);
            request.onsuccess?.();
          });
          return request;
        },
        put: (value: string, key: string) => {
          values.set(key, value);
          return {};
        },
        delete: (key: string) => {
          values.delete(key);
          return {};
        },
        getAllKeys: () => {
          const request: { result?: unknown; onsuccess?: () => void } = {};
          queueMicrotask(() => {
            request.result = [...values.keys()];
            request.onsuccess?.();
          });
          return request;
        }
      };
      const tx = {
        oncomplete: undefined as (() => void) | undefined,
        abort: () => {},
        objectStore: () => store
      };
      queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()));
      return tx as unknown as IDBTransaction;
    }
  };
  return db as unknown as IDBDatabase;
}

test('IndexedDB adapter retries opening after a synchronous open failure', async () => {
  const db = createFakeDatabase();
  let openCalls = 0;
  const factory = {
    open: () => {
      openCalls += 1;
      if (openCalls === 1) throw new Error('transient open failure');
      const request: { result?: IDBDatabase; onsuccess?: () => void } = {};
      queueMicrotask(() => {
        request.result = db;
        request.onsuccess?.();
      });
      return request;
    }
  } as unknown as IDBFactory;

  const adapter = new IndexedDbKeyValueStore({ factory });
  await assert.rejects(() => adapter.get('key'), /transient open failure/);
  assert.equal(openCalls, 1);

  await adapter.put('key', 'value');
  assert.equal(await adapter.get('key'), 'value');
  assert.equal(openCalls, 2);
});

test('IndexedDB adapter closes a connection that succeeds after a blocked open', async () => {
  const db = createFakeDatabase();
  let openCalls = 0;
  let lateConnectionClosed = false;
  const factory = {
    open: () => {
      openCalls += 1;
      const request: {
        result?: IDBDatabase;
        onblocked?: () => void;
        onsuccess?: () => void;
      } = {};
      if (openCalls === 1) {
        queueMicrotask(() => {
          request.onblocked?.();
          queueMicrotask(() => {
            request.result = { close: () => (lateConnectionClosed = true) } as unknown as IDBDatabase;
            request.onsuccess?.();
          });
        });
      } else {
        queueMicrotask(() => {
          request.result = db;
          request.onsuccess?.();
        });
      }
      return request;
    }
  } as unknown as IDBFactory;

  const adapter = new IndexedDbKeyValueStore({ factory });
  await assert.rejects(() => adapter.get('key'), /blocked/);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(lateConnectionClosed, true);
  assert.equal(openCalls, 1);

  await adapter.put('key', 'value');
  assert.equal(await adapter.get('key'), 'value');
  assert.equal(openCalls, 2);
});

test('IndexedDB adapter reopens after versionchange closes the connection', async () => {
  const values = new Map<string, string>();
  const connections: IDBDatabase[] = [];
  const factory = {
    open: () => {
      const db = createFakeDatabase(values);
      connections.push(db);
      const request: { result?: IDBDatabase; onsuccess?: () => void } = {};
      queueMicrotask(() => {
        request.result = db;
        request.onsuccess?.();
      });
      return request;
    }
  } as unknown as IDBFactory;

  const adapter = new IndexedDbKeyValueStore({ factory });
  await adapter.put('key', 'value');
  assert.equal(connections.length, 1);

  const first = connections[0] as IDBDatabase & { onversionchange: (() => void) | null };
  assert.equal(typeof first.onversionchange, 'function');
  first.onversionchange?.();

  assert.equal(await adapter.get('key'), 'value');
  assert.equal(connections.length, 2);
});

test('IndexedDB adapter is inert until used and reports an unavailable environment', async () => {
  assert.equal(SYNC_DATABASE_NAME, 'pantry-sync-v1');
  assert.equal(SYNC_DATABASE_VERSION, 1);
  assert.equal(SYNC_OBJECT_STORE, 'key-value');

  const adapter = new IndexedDbKeyValueStore({ factory: null });
  assert.equal(typeof adapter.get, 'function');
  assert.equal(typeof adapter.put, 'function');
  assert.equal(typeof adapter.delete, 'function');
  assert.equal(typeof adapter.listKeys, 'function');
  assert.equal(typeof adapter.clearPrefix, 'function');

  await assert.rejects(() => adapter.get('key'), /IndexedDB is not available/);
  await assert.rejects(() => adapter.put('key', 'value'), /IndexedDB is not available/);
  await assert.rejects(() => adapter.delete('key'), /IndexedDB is not available/);
  await assert.rejects(() => adapter.listKeys('prefix'), /IndexedDB is not available/);
  await assert.rejects(() => adapter.clearPrefix('prefix'), /IndexedDB is not available/);
});
