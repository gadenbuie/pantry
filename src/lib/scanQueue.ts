import { get, writable } from 'svelte/store';
import { lookupProduct } from './lookup.ts';
import { normalizeBarcode } from './pantry.ts';
import { STORAGE_KEYS } from './profile.ts';
import type { ProductInfo, QueueLookupState, QueuedScan, ScanQueueData } from './types.ts';

const QUEUE_STORAGE_KEY = STORAGE_KEYS.scanQueue;
const MAX_ITEMS = 500;

export type RepeatScanGuard = { code: string; misses: number } | null;

export type ScanQueueStorage = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * Optional shared-mode batch detector. It receives the persisted queue batch id
 * and items and resolves true only when that whole batch is committed in the
 * active shared repository/cache; false or errors keep the queue untouched.
 */
export type SharedBatchDetector = (
  batchId: string,
  items: QueuedScan[]
) => boolean | Promise<boolean>;

function browserStorage(): ScanQueueStorage | null {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return null;
  return localStorage;
}

/**
 * Blocks continuous re-reads of one queued barcode until 4 consecutive decoded
 * frames without it, so pulling a label away rearms identical-package scans.
 */
export function updateRepeatScanGuard(
  guard: RepeatScanGuard,
  normalizedCode: string | null
): { guard: RepeatScanGuard; blocked: boolean } {
  if (!normalizedCode) {
    if (!guard) return { guard: null, blocked: false };
    const misses = guard.misses + 1;
    return misses >= 4 ? { guard: null, blocked: false } : { guard: { ...guard, misses }, blocked: true };
  }
  if (guard && guard.code === normalizedCode) return { guard, blocked: true };
  return { guard, blocked: false };
}

export type QueueScanInput = {
  barcode?: string;
  key?: string;
  name?: string;
  brand?: string;
  size?: string;
  image?: string;
  lowThreshold?: number;
  count?: number;
  lookupState?: QueueLookupState;
  nameEdited?: boolean;
};

function makeId(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function cleanInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function cleanImage(value: unknown): string {
  return typeof value === 'string' && /^https?:\/\//.test(value) ? value : '';
}

export function createEmptyScanQueue(): ScanQueueData {
  return { version: 1, items: [], reviewIndex: 0, batchId: makeId(), updatedAt: Date.now() };
}

export function sanitizeScanQueue(raw: unknown): ScanQueueData | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<ScanQueueData>;
  if (!Array.isArray(candidate.items)) return null;

  const now = Date.now();
  const items: QueuedScan[] = [];
  for (const entry of candidate.items) {
    if (!entry || typeof entry !== 'object') continue;
    const barcode = entry.barcode ? normalizeBarcode(String(entry.barcode)) || undefined : undefined;
    const key = barcode || (typeof entry.key === 'string' && entry.key ? entry.key.slice(0, 80) : makeId());
    const normalized: QueuedScan = {
      key,
      ...(barcode ? { barcode } : {}),
      name: cleanText(entry.name, 160),
      brand: cleanText(entry.brand, 100),
      size: cleanText(entry.size, 80),
      image: cleanImage(entry.image),
      lowThreshold: cleanInt(entry.lowThreshold, 0, 0, 999),
      count: cleanInt(entry.count, 1, 1, 9999),
      nameEdited: Boolean(entry.nameEdited),
      // An interrupted lookup from before a reload should be retried.
      lookupState: entry.lookupState === 'done' ? 'done' : 'idle',
      createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : now,
      updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : now
    };

    const existingIndex = items.findIndex((item) => item.key === key);
    if (existingIndex >= 0) {
      const prev = items[existingIndex];
      items[existingIndex] = {
        ...prev,
        count: Math.min(9999, prev.count + normalized.count),
        name: !prev.nameEdited && normalized.nameEdited ? normalized.name : prev.name || normalized.name,
        brand: prev.brand || normalized.brand,
        size: prev.size || normalized.size,
        image: prev.image || normalized.image,
        nameEdited: prev.nameEdited || normalized.nameEdited,
        lookupState: prev.lookupState === 'done' || normalized.lookupState === 'done' ? 'done' : 'idle',
        updatedAt: Math.max(prev.updatedAt, normalized.updatedAt)
      };
    } else {
      items.push(normalized);
    }
    if (items.length >= MAX_ITEMS) break;
  }

  const reviewIndex = cleanInt(candidate.reviewIndex, 0, 0, Math.max(0, items.length - 1));
  return {
    version: 1,
    items,
    reviewIndex,
    batchId: typeof candidate.batchId === 'string' && candidate.batchId ? candidate.batchId.slice(0, 80) : makeId(),
    updatedAt: typeof candidate.updatedAt === 'number' ? candidate.updatedAt : now
  };
}

export function addScanToQueue(queue: ScanQueueData, input: QueueScanInput, now = Date.now()): ScanQueueData {
  const barcode = input.barcode ? normalizeBarcode(input.barcode) || undefined : undefined;
  const key = barcode || input.key || `manual-${makeId()}`;
  const count = cleanInt(input.count, 1, 1, 9999);
  const existing = queue.items.find((item) => item.key === key);
  let items: QueuedScan[];

  if (existing) {
    // Repeated scans only increment the count; never overwrite confirmed or typed details.
    items = queue.items.map((item) =>
      item.key === key ? { ...item, count: Math.min(9999, item.count + count), updatedAt: now } : item
    );
  } else {
    const entry: QueuedScan = {
      key,
      ...(barcode ? { barcode } : {}),
      name: cleanText(input.name, 160),
      brand: cleanText(input.brand, 100),
      size: cleanText(input.size, 80),
      image: cleanImage(input.image),
      lowThreshold: cleanInt(input.lowThreshold, 0, 0, 999),
      count,
      nameEdited: Boolean(input.nameEdited),
      lookupState: input.lookupState ?? (barcode ? 'idle' : 'done'),
      createdAt: now,
      updatedAt: now
    };
    items = [...queue.items, entry].slice(0, MAX_ITEMS);
  }

  return { ...queue, items, updatedAt: now };
}

export function decrementScanInQueue(queue: ScanQueueData, key: string, now = Date.now()): ScanQueueData {
  const target = queue.items.find((item) => item.key === key);
  if (!target) return queue;
  if (target.count > 1) {
    return {
      ...queue,
      updatedAt: now,
      items: queue.items.map((item) => (item.key === key ? { ...item, count: item.count - 1, updatedAt: now } : item))
    };
  }
  const removedIndex = queue.items.findIndex((item) => item.key === key);
  const items = queue.items.filter((item) => item.key !== key);
  const reviewIndex =
    removedIndex < queue.reviewIndex
      ? queue.reviewIndex - 1
      : Math.min(queue.reviewIndex, Math.max(0, items.length - 1));
  return { ...queue, items, reviewIndex, updatedAt: now };
}

export function productIntoQueue(
  queue: ScanQueueData,
  rawBarcode: string,
  product: ProductInfo | null,
  now = Date.now()
): ScanQueueData {
  const barcode = normalizeBarcode(rawBarcode);
  return {
    ...queue,
    updatedAt: now,
    items: queue.items.map((item) => {
      if (item.barcode !== barcode || item.lookupState === 'done') return item;
      return {
        ...item,
        ...(product
          ? {
              name: item.nameEdited ? item.name : product.name || item.name,
              brand: item.brand || product.brand,
              size: item.size || product.size,
              image: item.image || product.image
            }
          : {}),
        lookupState: 'done',
        updatedAt: now
      };
    })
  };
}

export function rawPantryHasBatch(rawPantryJson: string | null, batchId: string): boolean {
  if (!rawPantryJson || !batchId) return false;
  try {
    const parsed = JSON.parse(rawPantryJson) as { movements?: Array<{ batchId?: unknown } | null> };
    return Array.isArray(parsed?.movements) && parsed.movements.some((movement) => movement?.batchId === batchId);
  } catch {
    return false;
  }
}

function loadInitialQueue(storage: ScanQueueStorage | null): ScanQueueData {
  if (!storage) return createEmptyScanQueue();
  try {
    const raw = storage.getItem(QUEUE_STORAGE_KEY);
    const clean = raw ? sanitizeScanQueue(JSON.parse(raw)) : null;
    if (!clean) return createEmptyScanQueue();
    // Crash recovery: if the batch is already in saved pantry movements, the
    // previous run died between committing the pantry and clearing the queue.
    // Drop the stale queue now so it is never applied or edited a second time.
    if (clean.items.length && rawPantryHasBatch(storage.getItem(STORAGE_KEYS.data), clean.batchId)) {
      return createEmptyScanQueue();
    }
    return clean;
  } catch {
    return createEmptyScanQueue();
  }
}

export function createScanQueueStore(options: { storage?: ScanQueueStorage | null } = {}) {
  const storage = options.storage === undefined ? browserStorage() : options.storage;
  const store = writable<ScanQueueData>(loadInitialQueue(storage));
  store.subscribe((value) => {
    if (!storage) return;
    try {
      storage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(value));
    } catch (error) {
      console.warn('Could not save scan queue', error);
    }
  });

  function lookupBarcode(barcode: string) {
    lookupProduct(barcode).then((product) => {
      store.update((current) => productIntoQueue(current, barcode, product));
    });
  }

  const api = {
    subscribe: store.subscribe,

    addScan(input: QueueScanInput): { key: string; isNew: boolean; count: number } {
      const barcode = input.barcode ? normalizeBarcode(input.barcode) || undefined : undefined;
      const key = barcode || input.key || `manual-${makeId()}`;
      const before = get(store);
      const existing = before.items.find((item) => item.key === key);
      const count = existing ? Math.min(9999, existing.count + cleanInt(input.count, 1, 1, 9999)) : cleanInt(input.count, 1, 1, 9999);
      store.update((current) => addScanToQueue(current, { ...input, key }));

      const queued = get(store).items.find((item) => item.key === key);
      if (barcode && queued?.lookupState === 'idle') {
        api.setLookupLoading(barcode);
        lookupBarcode(barcode);
      }
      return { key, isNew: !existing, count };
    },

    addManualScan(): string {
      const key = `manual-${makeId()}`;
      store.update((current) => {
        const next = addScanToQueue(current, { key, lookupState: 'done' });
        return { ...next, reviewIndex: next.items.findIndex((item) => item.key === key) };
      });
      return key;
    },

    setLookupLoading(rawBarcode: string) {
      const barcode = normalizeBarcode(rawBarcode);
      store.update((current) => ({
        ...current,
        items: current.items.map((item) =>
          item.barcode === barcode && item.lookupState === 'idle' ? { ...item, lookupState: 'loading' } : item
        )
      }));
    },

    setLookupResult(rawBarcode: string, product: ProductInfo | null) {
      store.update((current) => productIntoQueue(current, rawBarcode, product));
    },

    refreshPendingLookups() {
      const pending = get(store).items.filter((item) => item.barcode && item.lookupState !== 'done');
      if (!pending.length) return;
      store.update((current) => ({
        ...current,
        items: current.items.map((item) =>
          item.barcode && item.lookupState === 'idle' ? { ...item, lookupState: 'loading' } : item
        )
      }));
      for (const item of pending) {
        if (item.barcode) lookupBarcode(item.barcode);
      }
    },

    retryLookup(rawBarcode: string) {
      const barcode = normalizeBarcode(rawBarcode);
      if (!barcode) return;
      store.update((current) => ({
        ...current,
        items: current.items.map((item) => (item.barcode === barcode ? { ...item, lookupState: 'loading' } : item))
      }));
      lookupBarcode(barcode);
    },

    updateItem(
      key: string,
      patch: Partial<Pick<QueuedScan, 'name' | 'brand' | 'size' | 'image' | 'lowThreshold' | 'count' | 'nameEdited'>>
    ) {
      const now = Date.now();
      store.update((current) => ({
        ...current,
        updatedAt: now,
        items: current.items.map((item) => {
          if (item.key !== key) return item;
          return {
            ...item,
            ...(patch.name !== undefined ? { name: patch.name.slice(0, 160) } : {}),
            ...(patch.brand !== undefined ? { brand: patch.brand.slice(0, 100) } : {}),
            ...(patch.size !== undefined ? { size: patch.size.slice(0, 80) } : {}),
            ...(patch.image !== undefined ? { image: cleanImage(patch.image) } : {}),
            ...(patch.lowThreshold !== undefined ? { lowThreshold: cleanInt(patch.lowThreshold, item.lowThreshold, 0, 999) } : {}),
            ...(patch.count !== undefined ? { count: cleanInt(patch.count, item.count, 1, 9999) } : {}),
            ...(patch.nameEdited !== undefined ? { nameEdited: patch.nameEdited } : {}),
            updatedAt: now
          };
        })
      }));
    },

    decrementItem(key: string): number | null {
      const target = get(store).items.find((item) => item.key === key);
      if (!target) return null;
      const remaining = Math.max(0, target.count - 1);
      store.update((current) => decrementScanInQueue(current, key));
      return remaining;
    },

    removeItem(key: string) {
      store.update((current) => {
        const removedIndex = current.items.findIndex((item) => item.key === key);
        if (removedIndex < 0) return current;
        const items = current.items.filter((item) => item.key !== key);
        const reviewIndex =
          removedIndex < current.reviewIndex
            ? current.reviewIndex - 1
            : Math.min(current.reviewIndex, Math.max(0, items.length - 1));
        return { ...current, items, reviewIndex, updatedAt: Date.now() };
      });
    },

    setReviewIndex(index: number) {
      store.update((current) => ({
        ...current,
        reviewIndex: cleanInt(index, 0, 0, Math.max(0, current.items.length - 1))
      }));
    },

    clear() {
      store.set(createEmptyScanQueue());
    },

    /**
     * Register (or clear) the shared-mode batch detector and check the current
     * persisted queue once. Local-only callers never register one, so local
     * crash recovery and storage behavior stay unchanged.
     */
    async setSharedBatchDetector(detector: SharedBatchDetector | null): Promise<boolean> {
      if (!detector) return false;
      const snapshot = get(store);
      if (!snapshot.items.length) return false;
      let committed = false;
      try {
        committed = await detector(snapshot.batchId, snapshot.items);
      } catch {
        return false;
      }
      if (!committed) return false;
      const current = get(store);
      if (current.batchId !== snapshot.batchId || current.updatedAt !== snapshot.updatedAt) {
        return false;
      }
      store.set(createEmptyScanQueue());
      return true;
    }
  };

  return api;
}

export const scanQueue = createScanQueueStore();
