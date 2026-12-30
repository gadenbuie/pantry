/**
 * Small async key/value boundary for shared sync cache and outbox data.
 *
 * Local-only pantry data stays in localStorage. Shared sync data lives here so
 * browser code uses IndexedDB while tests use the in-memory adapter.
 */
export interface KeyValueStore {
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  listKeys(prefix: string): Promise<string[]>;
  clearPrefix(prefix: string): Promise<void>;
}

/** In-memory adapter for tests and non-browser code. */
export class InMemoryKeyValueStore implements KeyValueStore {
  private readonly entries = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.entries.get(key);
  }

  async put(key: string, value: string): Promise<void> {
    if (typeof key !== 'string' || !key) throw new TypeError('Key must be a non-empty string');
    if (typeof value !== 'string') throw new TypeError('Value must be a string');
    this.entries.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) keys.push(key);
    }
    return keys.sort();
  }

  async clearPrefix(prefix: string): Promise<void> {
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }
}

export const SYNC_DATABASE_NAME = 'pantry-sync-v1';
export const SYNC_DATABASE_VERSION = 1;
export const SYNC_OBJECT_STORE = 'key-value';

export interface IndexedDbKeyValueStoreOptions {
  databaseName?: string;
  version?: number;
  storeName?: string;
  /** Inject an IDBFactory in browser/tests; `null` forces the unavailable path. */
  factory?: IDBFactory | null;
}

/**
 * Thin IndexedDB adapter. Construction never touches IndexedDB; the database is
 * opened lazily on first use, so importing this module is safe in Node tests.
 */
export class IndexedDbKeyValueStore implements KeyValueStore {
  private readonly databaseName: string;
  private readonly version: number;
  private readonly storeName: string;
  private readonly factory: IDBFactory | null | undefined;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(options: IndexedDbKeyValueStoreOptions = {}) {
    this.databaseName = options.databaseName ?? SYNC_DATABASE_NAME;
    this.version = options.version ?? SYNC_DATABASE_VERSION;
    this.storeName = options.storeName ?? SYNC_OBJECT_STORE;
    this.factory = options.factory;
  }

  private resolveFactory(): IDBFactory | null {
    if (this.factory !== undefined) return this.factory;
    return typeof indexedDB === 'undefined' ? null : indexedDB;
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    const factory = this.resolveFactory();
    if (!factory) {
      return Promise.reject(new Error('IndexedDB is not available'));
    }

    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      let request: IDBOpenDBRequest;
      try {
        request = factory.open(this.databaseName, this.version);
      } catch (error) {
        fail(error instanceof Error ? error : new Error('Could not open IndexedDB database'));
        return;
      }

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          // onblocked already rejected this open; do not leak the late connection.
          db.close();
          return;
        }
        settled = true;
        db.onversionchange = () => {
          db.close();
          if (this.dbPromise === promise) this.dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        fail(request.error ?? new Error('Could not open IndexedDB database'));
      };
      request.onblocked = () => {
        fail(new Error('IndexedDB database open was blocked'));
      };
    });
    this.dbPromise = promise;
    promise.catch(() => {
      if (this.dbPromise === promise) this.dbPromise = null;
    });
    return promise;
  }

  private async transaction<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => T
  ): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(this.storeName, mode);
      const store = tx.objectStore(this.storeName);
      let result!: T;
      let failed = false;

      try {
        result = run(store);
      } catch (error) {
        failed = true;
        try {
          tx.abort();
        } catch {
          // Transaction already finished; the original error still wins.
        }
        reject(error);
        return;
      }

      tx.oncomplete = () => resolve(result);
      tx.onerror = () => {
        if (!failed) reject(tx.error ?? new Error('IndexedDB transaction failed'));
      };
      tx.onabort = () => {
        if (!failed) reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      };
    });
  }

  async get(key: string): Promise<string | undefined> {
    const db = await this.open();
    return new Promise<string | undefined>((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readonly');
      const request = tx.objectStore(this.storeName).get(key);
      let value: string | undefined;
      request.onsuccess = () => {
        // Treat non-string values (for example schema drift or corruption) as missing.
        value = typeof request.result === 'string' ? request.result : undefined;
      };
      tx.oncomplete = () => resolve(value);
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB read failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB read aborted'));
    });
  }

  async put(key: string, value: string): Promise<void> {
    if (typeof key !== 'string' || !key) throw new TypeError('Key must be a non-empty string');
    if (typeof value !== 'string') throw new TypeError('Value must be a string');
    await this.transaction('readwrite', (store) => {
      store.put(value, key);
    });
  }

  async delete(key: string): Promise<void> {
    await this.transaction('readwrite', (store) => {
      store.delete(key);
    });
  }

  async listKeys(prefix: string): Promise<string[]> {
    const db = await this.open();
    return new Promise<string[]>((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readonly');
      const request = tx.objectStore(this.storeName).getAllKeys();
      let keys: string[] = [];
      request.onsuccess = () => {
        keys = request.result.filter(
          (key): key is string => typeof key === 'string' && key.startsWith(prefix)
        );
        keys.sort();
      };
      tx.oncomplete = () => resolve(keys);
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB key listing failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB key listing aborted'));
    });
  }

  async clearPrefix(prefix: string): Promise<void> {
    await this.transaction('readwrite', (store) => {
      const request = store.getAllKeys();
      request.onsuccess = () => {
        for (const key of request.result) {
          if (typeof key === 'string' && key.startsWith(prefix)) store.delete(key);
        }
      };
    });
  }
}

/** Read and parse a JSON value; missing or corrupted entries resolve to undefined. */
export async function getJson<T>(
  store: KeyValueStore,
  key: string
): Promise<T | undefined> {
  const raw = await store.get(key);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/** Serialize a JSON value into the store. */
export async function putJson<T>(
  store: KeyValueStore,
  key: string,
  value: T
): Promise<void> {
  await store.put(key, JSON.stringify(value));
}
