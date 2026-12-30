import { writable } from 'svelte/store';
import { normalizeBarcode } from '../pantry.ts';
import { DATA_PROFILE, STORAGE_KEYS } from '../profile.ts';
import type { Movement, MovementSource, PantryData, PantryItem, QueuedScan } from '../types.ts';
import {
  fail,
  ok,
  type ApplyScanQueueResult,
  type PantryCreateInput,
  type PantryCreateResult,
  type PantryItemPatch,
  type RepositoryResult,
  type SyncPantryRepository
} from './pantryRepository.ts';

const STORAGE_KEY = STORAGE_KEYS.data;
const LEGACY_STORAGE_KEY = 'pantry-data-v1';
const DATA_PROFILE_IS_PROD = DATA_PROFILE === 'prod';
const MAX_MOVEMENTS = 10_000;

export function uid(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function cleanNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function sanitizeData(raw: unknown): PantryData | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<PantryData>;
  if (!Array.isArray(candidate.items)) return null;

  const now = Date.now();
  const items: PantryItem[] = [];
  for (const entry of candidate.items) {
    if (!entry || typeof entry.name !== 'string' || !entry.name.trim()) continue;
    const created = typeof entry.createdAt === 'number' ? entry.createdAt : now;
    items.push({
      id: typeof entry.id === 'string' && entry.id ? entry.id : uid(),
      barcode: entry.barcode ? normalizeBarcode(String(entry.barcode)) || undefined : undefined,
      name: entry.name.trim().slice(0, 160),
      brand: typeof entry.brand === 'string' ? entry.brand.trim().slice(0, 100) : '',
      size: typeof entry.size === 'string' ? entry.size.trim().slice(0, 80) : '',
      image: typeof entry.image === 'string' && /^https?:\/\//.test(entry.image) ? entry.image : '',
      quantity: cleanNumber(entry.quantity, 0, 0, 9999),
      lowThreshold: cleanNumber(entry.lowThreshold, 1, 0, 999),
      createdAt: created,
      updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : created
    });
  }

  const movements: Movement[] = [];
  if (Array.isArray(candidate.movements)) {
    for (const entry of candidate.movements) {
      if (!entry || typeof entry.itemId !== 'string' || typeof entry.itemName !== 'string') continue;
      if (!Number.isFinite(entry.delta) || entry.delta === 0) continue;
      movements.push({
        id: typeof entry.id === 'string' ? entry.id : uid(),
        itemId: entry.itemId,
        itemName: entry.itemName,
        delta: Math.round(entry.delta),
        quantityAfter: cleanNumber(entry.quantityAfter, 0, 0, 9999),
        timestamp: typeof entry.timestamp === 'number' ? entry.timestamp : now,
        source: entry.source === 'scan' || entry.source === 'undo' ? entry.source : 'manual',
        ...(entry.undone ? { undone: true } : {}),
        ...(typeof entry.undoOf === 'string' ? { undoOf: entry.undoOf } : {}),
        ...(typeof entry.batchId === 'string' ? { batchId: entry.batchId } : {})
      });
      // Keep orphaned history too: item names are snapshotted on every movement.
    }
  }

  movements.sort((a, b) => b.timestamp - a.timestamp);
  return { version: 1, items, movements: movements.slice(0, MAX_MOVEMENTS) };
}

function loadInitial(): PantryData {
  if (typeof window === 'undefined') return { version: 1, items: [], movements: [] };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const legacy = DATA_PROFILE_IS_PROD && !raw ? localStorage.getItem(LEGACY_STORAGE_KEY) : null;
    const source = raw ?? legacy;
    if (!source) return { version: 1, items: [], movements: [] };
    return sanitizeData(JSON.parse(source)) ?? { version: 1, items: [], movements: [] };
  } catch {
    return { version: 1, items: [], movements: [] };
  }
}

/**
 * Local-only pantry repository preserving the existing localStorage storage:
 * key `pantry-{profile}-data-v1`, `{ version: 1, items, movements }` JSON shape,
 * and the original write/subscribe timing. Every method completes synchronously.
 */
export function createLocalPantryRepository(): SyncPantryRepository {
  const store = writable<PantryData>(loadInitial());
  store.subscribe((value) => {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    } catch (error) {
      console.warn('Could not save pantry data', error);
    }
  });

  function commit(mutator: (current: PantryData) => PantryData) {
    store.update(mutator);
  }

  function pushMovement(
    data: PantryData,
    item: PantryItem,
    delta: number,
    source: MovementSource,
    now: number,
    extra: Partial<Movement> = {}
  ): Movement {
    const movement: Movement = {
      id: uid(),
      itemId: item.id,
      itemName: item.name,
      delta,
      quantityAfter: item.quantity,
      timestamp: now,
      source,
      ...extra
    };
    data.movements = [movement, ...data.movements].slice(0, MAX_MOVEMENTS);
    return movement;
  }

  return {
    subscribe(listener) {
      return store.subscribe(listener);
    },

    load() {
      let snapshot: PantryData = { version: 1, items: [], movements: [] };
      const unsubscribe = store.subscribe((value) => {
        snapshot = value;
      });
      unsubscribe();
      return snapshot;
    },

    findByBarcode(barcode: string): PantryItem | undefined {
      const normalized = normalizeBarcode(barcode);
      let found: PantryItem | undefined;
      const unsubscribe = store.subscribe((data) => {
        found = data.items.find((item) => item.barcode === normalized);
      });
      unsubscribe();
      return found;
    },

    adjustItem(id: string, requestedDelta: number, source: MovementSource = 'manual') {
      if (!Number.isFinite(requestedDelta) || requestedDelta === 0) {
        return fail<Movement | null>('invalid-input', 'Delta must be a non-zero finite number');
      }
      const deltaInt = Math.round(requestedDelta);
      let result: Movement | null = null;
      let found = false;
      commit((data) => {
        const item = data.items.find((entry) => entry.id === id);
        if (!item) return data;
        found = true;
        const now = Date.now();
        const nextQuantity = Math.min(9999, Math.max(0, item.quantity + deltaInt));
        const actualDelta = nextQuantity - item.quantity;
        if (actualDelta === 0) return data;
        const updated: PantryItem = { ...item, quantity: nextQuantity, updatedAt: now };
        const items = data.items.map((entry) => (entry.id === id ? updated : entry));
        const next = { ...data, items };
        result = pushMovement(next, updated, actualDelta, source, now);
        return next;
      });
      if (!found) return fail<Movement | null>('not-found', `Pantry item not found: ${id}`);
      return ok(result);
    },

    createItem(
      input: PantryCreateInput,
      initialQuantity = 0,
      source: MovementSource = 'manual'
    ): RepositoryResult<PantryCreateResult> {
      const now = Date.now();
      const quantity = cleanNumber(initialQuantity, 0, 0, 9999);
      const item: PantryItem = {
        id: uid(),
        name: input.name.trim().slice(0, 160) || 'Unnamed item',
        brand: (input.brand ?? '').trim().slice(0, 100),
        size: (input.size ?? '').trim().slice(0, 80),
        image: input.image && /^https?:\/\//.test(input.image) ? input.image : '',
        barcode: input.barcode ? normalizeBarcode(input.barcode) || undefined : undefined,
        quantity,
        lowThreshold: cleanNumber(input.lowThreshold, 0, 0, 999),
        createdAt: now,
        updatedAt: now
      };
      let movement: Movement | null = null;
      commit((data) => {
        const next: PantryData = { ...data, items: [item, ...data.items] };
        if (quantity > 0) movement = pushMovement(next, item, quantity, source, now);
        return next;
      });
      return ok({ item, movement });
    },

    applyScanQueue(queueItems: QueuedScan[], batchId: string) {
      const result: ApplyScanQueueResult = {
        applied: false,
        unitsAdded: 0,
        createdItems: 0,
        updatedItems: 0
      };
      const pending = queueItems.filter((entry) => entry.count > 0);
      if (!pending.length) return ok(result);
      const now = Date.now();

      commit((data) => {
        // If the app crashed after saving the pantry but before clearing the queue,
        // retrying the same batch must be a no-op rather than double-adding stock.
        if (batchId && data.movements.some((movement) => movement.batchId === batchId)) {
          return data;
        }

        let items = [...data.items];
        const newMovements: Movement[] = [];

        pending.forEach((entry, index) => {
          const count = cleanNumber(entry.count, 1, 1, 9999);
          const barcode = entry.barcode ? normalizeBarcode(entry.barcode) : '';
          const existingIndex = barcode ? items.findIndex((item) => item.barcode === barcode) : -1;
          const timestamp = now + index;

          if (existingIndex >= 0) {
            const current = items[existingIndex];
            const quantity = Math.min(9999, current.quantity + count);
            const delta = quantity - current.quantity;
            const updated: PantryItem = {
              ...current,
              name: entry.nameEdited ? entry.name.trim().slice(0, 160) || current.name : current.name,
              brand: entry.brand.trim().slice(0, 100),
              size: entry.size.trim().slice(0, 80),
              image: /^https?:\/\//.test(entry.image) ? entry.image : current.image,
              lowThreshold: cleanNumber(entry.lowThreshold, current.lowThreshold, 0, 999),
              quantity,
              updatedAt: now
            };
            items = items.map((item, idx) => (idx === existingIndex ? updated : item));
            if (delta > 0) {
              newMovements.push({
                id: uid(),
                itemId: updated.id,
                itemName: updated.name,
                delta,
                quantityAfter: quantity,
                timestamp,
                source: 'scan',
                ...(batchId ? { batchId } : {})
              });
              result.unitsAdded += delta;
            }
            result.updatedItems += 1;
          } else {
            const item: PantryItem = {
              id: uid(),
              name: entry.name.trim().slice(0, 160) || 'Unnamed item',
              brand: entry.brand.trim().slice(0, 100),
              size: entry.size.trim().slice(0, 80),
              image: /^https?:\/\//.test(entry.image) ? entry.image : '',
              ...(barcode ? { barcode } : {}),
              quantity: count,
              lowThreshold: cleanNumber(entry.lowThreshold, 0, 0, 999),
              createdAt: now,
              updatedAt: now
            };
            items = [item, ...items];
            newMovements.push({
              id: uid(),
              itemId: item.id,
              itemName: item.name,
              delta: count,
              quantityAfter: count,
              timestamp,
              source: 'scan',
              ...(batchId ? { batchId } : {})
            });
            result.unitsAdded += count;
            result.createdItems += 1;
          }
        });

        newMovements.sort((a, b) => b.timestamp - a.timestamp);
        result.applied = true;
        return {
          ...data,
          items,
          movements: [...newMovements, ...data.movements].slice(0, MAX_MOVEMENTS)
        };
      });

      return ok(result);
    },

    updateItem(id: string, patch: PantryItemPatch) {
      let updatedItem: PantryItem | null = null;
      commit((data) => {
        const now = Date.now();
        const items = data.items.map((item) => {
          if (item.id !== id) return item;
          const updated: PantryItem = {
            ...item,
            ...(patch.name !== undefined ? { name: patch.name.trim().slice(0, 160) || item.name } : {}),
            ...(patch.brand !== undefined ? { brand: patch.brand.trim().slice(0, 100) } : {}),
            ...(patch.size !== undefined ? { size: patch.size.trim().slice(0, 80) } : {}),
            ...(patch.image !== undefined ? { image: /^https?:\/\//.test(patch.image) ? patch.image : '' } : {}),
            ...(patch.barcode !== undefined ? { barcode: normalizeBarcode(patch.barcode) || undefined } : {}),
            ...(patch.lowThreshold !== undefined ? { lowThreshold: cleanNumber(patch.lowThreshold, 1, 0, 999) } : {}),
            updatedAt: now
          };
          updatedItem = updated;
          return updated;
        });
        return { ...data, items };
      });
      return ok<PantryItem | null>(updatedItem);
    },

    deleteItem(id: string) {
      let removed = false;
      commit((data) => {
        const items = data.items.filter((item) => {
          if (item.id === id) {
            removed = true;
            return false;
          }
          return true;
        });
        return { ...data, items };
      });
      return ok(removed);
    },

    undoMovement(movementId: string) {
      let undone = false;
      commit((data) => {
        const original = data.movements.find((entry) => entry.id === movementId);
        if (!original || original.undone || original.undoOf) return data;
        const item = data.items.find((entry) => entry.id === original.itemId);
        if (!item) return data;
        const now = Date.now();
        const nextQuantity = Math.min(9999, Math.max(0, item.quantity - original.delta));
        const actualDelta = nextQuantity - item.quantity;
        const marked = data.movements.map((entry) =>
          entry.id === movementId ? { ...entry, undone: true } : entry
        );
        const updatedItem: PantryItem = { ...item, quantity: nextQuantity, updatedAt: now };
        const next: PantryData = {
          ...data,
          items: data.items.map((entry) => (entry.id === item.id ? updatedItem : entry)),
          movements: marked
        };
        if (actualDelta !== 0) pushMovement(next, updatedItem, actualDelta, 'undo', now, { undoOf: movementId });
        undone = true;
        return next;
      });
      return ok(undone);
    },

    replaceData(next: PantryData) {
      store.set({ version: 1, items: next.items, movements: next.movements.slice(0, MAX_MOVEMENTS) });
      return ok(undefined);
    },

    importData(raw: unknown) {
      const sanitized = sanitizeData(raw);
      if (!sanitized) return fail<PantryData>('invalid-input', 'Invalid pantry data');
      store.set({
        version: 1,
        items: sanitized.items,
        movements: sanitized.movements.slice(0, MAX_MOVEMENTS)
      });
      return ok(sanitized);
    },

    loadDemo() {
      const now = Date.now();
      const demo = [
        { name: 'Oat milk', brand: 'Oatly', size: '64 fl oz', quantity: 3, lowThreshold: 1 },
        { name: 'Honey Nut Cheerios', brand: 'General Mills', size: '19.5 oz box', quantity: 1, lowThreshold: 1 },
        { name: 'Pasta penne', brand: 'Barilla', size: '16 oz', quantity: 5, lowThreshold: 2 },
        { name: 'Crushed tomatoes', brand: 'Muir Glen', size: '28 oz can', quantity: 0, lowThreshold: 2 },
        { name: 'Peanut butter', brand: "Smucker's", size: '16 oz', quantity: 2, lowThreshold: 1 },
        { name: 'Brown rice', brand: 'Lundberg', size: '2 lb bag', quantity: 1, lowThreshold: 1 },
        { name: 'Black beans', brand: 'Goya', size: '15.5 oz can', quantity: 6, lowThreshold: 2 },
        { name: 'Olive oil', brand: 'California Olive Ranch', size: '25.4 fl oz', quantity: 1, lowThreshold: 1 }
      ];
      const items: PantryItem[] = [];
      const movements: Movement[] = [];
      demo.forEach((entry, index) => {
        const item: PantryItem = {
          ...entry,
          id: uid(),
          barcode: undefined,
          image: '',
          createdAt: now - (40 - index) * 86_400_000,
          updatedAt: now - index * 3_600_000
        };
        items.push(item);
        if (item.quantity > 0) {
          const initial: Movement = {
            id: uid(),
            itemId: item.id,
            itemName: item.name,
            delta: item.quantity,
            quantityAfter: item.quantity,
            timestamp: item.createdAt,
            source: 'manual'
          };
          movements.push(initial);
        }
        // A little realistic usage history makes weekly insights useful in demo mode.
        const weeklyUnits = [1, 1, 2, 0, 1, 1, 2, 0][index];
        for (let week = 1; week <= 3; week++) {
          for (let n = 0; n < weeklyUnits; n++) {
            movements.push({
              id: uid(),
              itemId: item.id,
              itemName: item.name,
              delta: -1,
              quantityAfter: Math.max(item.quantity, item.quantity + n),
              timestamp: now - week * 7 * 86_400_000 - n * 86_400_000 - index * 3_600_000,
              source: 'manual'
            });
          }
        }
      });
      movements.sort((a, b) => b.timestamp - a.timestamp);
      store.set({ version: 1, items, movements: movements.slice(0, MAX_MOVEMENTS) });
      return ok(undefined);
    }
  };
}

/** Shared local-only repository backing the app's `pantry` facade. */
export const localPantryRepository = createLocalPantryRepository();
