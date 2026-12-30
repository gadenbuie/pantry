import {
  MAX_BATCH_ID_LENGTH,
  MAX_BRAND_LENGTH,
  MAX_IMAGE_LENGTH,
  MAX_LOW_THRESHOLD,
  MAX_NAME_LENGTH,
  MAX_SIZE_LENGTH,
  itemMetadataToWire,
  movementToWire,
  wireToDomain,
  type WireItemRecord,
  type WireMovementRecord
} from '../atproto/records.ts';
import { isValidBarcode, normalizeBarcode } from '../pantry.ts';
import {
  barcodeItemKey,
  createManualItemKey,
  isItemKey,
  isManualItemKey,
  type ItemKey
} from '../shared/keys.ts';
import {
  PANTRY_RECORD_COLLECTIONS,
  type ItemMetadata,
  type StockMovement
} from '../shared/records.ts';
import type { PantryData, PantryItem } from '../types.ts';
import type { SharedPantryRepository } from '../repository/sharedPantryRepository.ts';
import { fail, ok, type RepositoryResult } from '../repository/pantryRepository.ts';

export const SEED_PLAN_VERSION = 1;
export const SEED_MAX_QUANTITY = 9999;

const VALIDATION_DID = 'did:plc:seed';
const VALIDATION_MOVEMENT_KEY = '3jzfcijpj2z2a';

export type SeedMode = 'seed' | 'merge';

/**
 * One local pantry item offered to the converter. `nameEdited` is preserved
 * only when the source knows it; local-only PantryData item rows do not store
 * that flag, so it defaults to false there.
 */
export type SeedSourceItem = Pick<
  PantryItem,
  'name' | 'brand' | 'size' | 'image' | 'quantity' | 'lowThreshold'
> &
  Partial<Pick<PantryItem, 'id' | 'barcode' | 'createdAt' | 'updatedAt'>> & {
    nameEdited?: boolean;
  };

export type SeedSource = PantryData | readonly PantryItem[] | readonly SeedSourceItem[];

export type SeedPlanOp =
  | {
      collection: typeof PANTRY_RECORD_COLLECTIONS.item;
      recordKey: ItemKey;
      record: WireItemRecord;
    }
  | {
      collection: typeof PANTRY_RECORD_COLLECTIONS.movement;
      record: WireMovementRecord;
    };

export type SeedPlanResult = {
  /** Unique resolved shared item keys converted from the source. */
  items: number;
  /** New keys written with item metadata. */
  createdItems: number;
  /** Existing shared keys that received a quantity movement only. */
  mergedItems: number;
  /** Opening/merge movements written (positive-quantity items only). */
  movements: number;
  /** Sum of movement deltas requested by the source. */
  unitsAdded: number;
  /** Local items whose current quantity was zero. */
  zeroQuantityItems: number;
};

export type SeedPlan = {
  version: typeof SEED_PLAN_VERSION;
  operationId: string;
  mode: SeedMode;
  ops: SeedPlanOp[];
  result: SeedPlanResult;
};

export type SeedApplyResult = SeedPlanResult & {
  applied: boolean;
  alreadyApplied: boolean;
};

export type SeedSharedPantryOptions = {
  mode: SeedMode;
  /** Stable caller operation id; doubles as movement `batchId` and marker key. */
  operationId: string;
  /** Injectable clock in milliseconds (number or function). */
  now?: number | (() => number);
  /** Injectable 10-byte random source for deterministic manual item keys in tests. */
  random?: (length: number) => Uint8Array;
};

export type BuildSeedPlanOptions = {
  mode: SeedMode;
  operationId: string;
  /** Visible shared item keys; merge adds movement only for keys in this set. */
  existingItemKeys?: Iterable<string>;
  now?: number | (() => number);
  random?: (length: number) => Uint8Array;
};

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim();
}

function cleanImage(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_IMAGE_LENGTH) return '';
  if (!/^https?:\/\/[^\s\u0000-\u001f\u007f-\u009f]+$/.test(trimmed)) return '';
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? trimmed : '';
  } catch {
    return '';
  }
}

function sanitizeBarcode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = normalizeBarcode(value);
  return normalized && isValidBarcode(normalized) ? normalized : undefined;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function resolveNow(now: number | (() => number) | undefined): number {
  const raw = typeof now === 'function' ? now() : now ?? Date.now();
  return clampInt(raw, 0, 0, Number.MAX_SAFE_INTEGER);
}

function normalizeOperationId(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Seed operationId is required');
  const cleaned = cleanText(raw, MAX_BATCH_ID_LENGTH);
  if (!cleaned) throw new Error('Seed operationId is required');
  return cleaned;
}

function sourceItems(source: SeedSource): readonly SeedSourceItem[] {
  if (!source) return [];
  if (Array.isArray(source)) return source as readonly SeedSourceItem[];
  const items = (source as PantryData).items;
  return Array.isArray(items) ? items : [];
}

type GroupedItem = {
  itemKey: ItemKey;
  barcode?: string;
  item: SeedSourceItem;
  quantity: number;
};

function resolveExistingKeys(keys: Iterable<string> | undefined): Set<string> {
  const existing = new Set<string>();
  if (!keys) return existing;
  for (const key of keys) {
    if (isItemKey(key)) existing.add(key);
  }
  return existing;
}

/**
 * Pure conversion of a local pantry snapshot into shared item metadata and
 * opening movements. It never mutates the source snapshot.
 *
 * - Barcoded items use `bc-{normalizedBarcode}`. Duplicate local rows that
 *   resolve to the same key are aggregated into one metadata/movement set so a
 *   batch-id fold cannot suppress one of them.
 * - Barcode-free (or invalid-barcode) items preserve an existing valid shared
 *   `manual-{ULID}` key from `item.id` (folded shared view or backup) so
 *   restore/re-seed merges instead of duplicating; local-only items with
 *   arbitrary ids get fresh `manual-{ULID}` keys that avoid existing shared
 *   keys, reserved source keys, and earlier keys in this plan.
 * - Positive quantities produce one `source: 'manual'` movement with
 *   `batchId: operationId`; zero-quantity new items still get metadata only.
 * - In merge mode, keys already visible in the shared pantry receive a movement
 *   only (preserving existing shared metadata); zero quantity adds nothing.
 */
export function buildSeedPlan(
  source: SeedSource,
  options: BuildSeedPlanOptions
): SeedPlan {
  const mode = options.mode;
  if (mode !== 'seed' && mode !== 'merge') {
    throw new Error(`Invalid seed mode: ${String(mode)}`);
  }
  const operationId = normalizeOperationId(options.operationId);
  const now = resolveNow(options.now);
  const existingKeys = resolveExistingKeys(options.existingItemKeys);
  const usedKeys = new Set<string>(existingKeys);
  const grouped = new Map<ItemKey, GroupedItem>();
  const items = sourceItems(source);
  const reservedManualKeys = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (sanitizeBarcode(item.barcode)) continue;
    if (typeof item.id === 'string' && isManualItemKey(item.id)) {
      reservedManualKeys.add(item.id);
    }
  }
  let manualNonce = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const barcode = sanitizeBarcode(item.barcode);
    let itemKey: ItemKey;
    if (barcode) {
      const barcodeKey = barcodeItemKey(barcode);
      if (!barcodeKey) continue;
      itemKey = barcodeKey;
    } else if (typeof item.id === 'string' && isManualItemKey(item.id)) {
      itemKey = item.id;
    } else {
      do {
        const seedTime = now + manualNonce;
        manualNonce += 1;
        itemKey = options.random
          ? createManualItemKey(seedTime, options.random(10))
          : createManualItemKey(seedTime);
      } while (usedKeys.has(itemKey) || reservedManualKeys.has(itemKey));
    }
    usedKeys.add(itemKey);

    const quantity = clampInt(item.quantity, 0, 0, SEED_MAX_QUANTITY);
    const existing = grouped.get(itemKey);
    if (existing) {
      existing.quantity = Math.min(SEED_MAX_QUANTITY, existing.quantity + quantity);
      continue;
    }
    grouped.set(itemKey, {
      itemKey,
      ...(barcode ? { barcode } : {}),
      item,
      quantity
    });
  }

  const ops: SeedPlanOp[] = [];
  const result: SeedPlanResult = {
    items: grouped.size,
    createdItems: 0,
    mergedItems: 0,
    movements: 0,
    unitsAdded: 0,
    zeroQuantityItems: 0
  };

  for (const entry of grouped.values()) {
    const item = entry.item;
    const isExistingShared = mode === 'merge' && existingKeys.has(entry.itemKey);
    const name = cleanText(item.name, MAX_NAME_LENGTH) || 'Unnamed item';
    const brand = cleanText(item.brand, MAX_BRAND_LENGTH);
    const size = cleanText(item.size, MAX_SIZE_LENGTH);
    const image = cleanImage(item.image);
    const lowThreshold = clampInt(item.lowThreshold, 0, 0, MAX_LOW_THRESHOLD);
    const quantity = entry.quantity;

    if (isExistingShared) {
      result.mergedItems += 1;
      if (quantity === 0) {
        result.zeroQuantityItems += 1;
        continue;
      }
      const movement: StockMovement = {
        itemKey: entry.itemKey,
        itemName: name,
        delta: quantity,
        timestamp: now,
        source: 'manual',
        batchId: operationId
      };
      ops.push({
        collection: PANTRY_RECORD_COLLECTIONS.movement,
        record: movementToWire(movement)
      });
      result.movements += 1;
      result.unitsAdded += quantity;
      continue;
    }

    const metadata: ItemMetadata = {
      itemKey: entry.itemKey,
      name,
      brand,
      size,
      image,
      ...(entry.barcode !== undefined ? { barcode: entry.barcode } : {}),
      lowThreshold,
      nameEdited: item.nameEdited === true,
      updatedAt: now
    };
    const wireItem = itemMetadataToWire(metadata);
    ops.push({
      collection: PANTRY_RECORD_COLLECTIONS.item,
      recordKey: entry.itemKey,
      record: wireItem
    });
    result.createdItems += 1;
    if (quantity === 0) {
      result.zeroQuantityItems += 1;
      continue;
    }
    const movement: StockMovement = {
      itemKey: entry.itemKey,
      itemName: wireItem.name || metadata.name,
      delta: quantity,
      timestamp: now,
      source: 'manual',
      batchId: operationId
    };
    ops.push({
      collection: PANTRY_RECORD_COLLECTIONS.movement,
      record: movementToWire(movement)
    });
    result.movements += 1;
    result.unitsAdded += quantity;
  }

  return {
    version: SEED_PLAN_VERSION,
    operationId,
    mode,
    ops,
    result
  };
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Validate a serialized or in-memory seed plan; returns null for malformed input. */
export function parseSeedPlan(raw: unknown): SeedPlan | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Partial<SeedPlan>;
  if (candidate.version !== SEED_PLAN_VERSION) return null;
  let operationId: string;
  try {
    operationId = normalizeOperationId(candidate.operationId);
  } catch {
    return null;
  }
  if (operationId !== candidate.operationId) return null;
  if (candidate.mode !== 'seed' && candidate.mode !== 'merge') return null;
  if (!candidate.result || typeof candidate.result !== 'object') return null;
  const result = candidate.result as Partial<SeedPlanResult>;
  if (
    !isCount(result.items) ||
    !isCount(result.createdItems) ||
    !isCount(result.mergedItems) ||
    !isCount(result.movements) ||
    !isCount(result.unitsAdded) ||
    !isCount(result.zeroQuantityItems)
  ) {
    return null;
  }
  if (!Array.isArray(candidate.ops)) return null;
  const ops: SeedPlanOp[] = [];
  for (const value of candidate.ops) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const op = value as Partial<SeedPlanOp> & { record?: unknown; recordKey?: unknown };
    if (op.collection === PANTRY_RECORD_COLLECTIONS.item) {
      if (typeof op.recordKey !== 'string' || !isItemKey(op.recordKey)) return null;
      if (!op.record || typeof op.record !== 'object' || Array.isArray(op.record)) return null;
      const record = op.record as Partial<WireItemRecord>;
      if (record.$type !== PANTRY_RECORD_COLLECTIONS.item) return null;
      if (record.itemKey !== op.recordKey) return null;
      try {
        wireToDomain(record, { authorDid: VALIDATION_DID, recordKey: op.recordKey });
      } catch {
        return null;
      }
      ops.push({
        collection: PANTRY_RECORD_COLLECTIONS.item,
        recordKey: op.recordKey,
        record: record as WireItemRecord
      });
    } else if (op.collection === PANTRY_RECORD_COLLECTIONS.movement) {
      if (op.recordKey !== undefined) return null;
      if (!op.record || typeof op.record !== 'object' || Array.isArray(op.record)) return null;
      const record = op.record as Partial<WireMovementRecord>;
      if (record.$type !== PANTRY_RECORD_COLLECTIONS.movement) return null;
      try {
        wireToDomain(record, {
          authorDid: VALIDATION_DID,
          recordKey: VALIDATION_MOVEMENT_KEY
        });
      } catch {
        return null;
      }
      ops.push({
        collection: PANTRY_RECORD_COLLECTIONS.movement,
        record: record as WireMovementRecord
      });
    } else {
      return null;
    }
  }
  return {
    version: SEED_PLAN_VERSION,
    operationId,
    mode: candidate.mode,
    ops,
    result: {
      items: result.items,
      createdItems: result.createdItems,
      mergedItems: result.mergedItems,
      movements: result.movements,
      unitsAdded: result.unitsAdded,
      zeroQuantityItems: result.zeroQuantityItems
    }
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return typeof error === 'string' ? error : 'Unknown seed error';
}

/**
 * Convert local-only pantry items into shared records in the Space behind
 * `repository` (seed an empty Space, or merge into an existing shared pantry).
 * Local-only storage is never read through or modified here; the caller passes
 * a read-only snapshot.
 */
export async function seedSharedPantry(
  repository: SharedPantryRepository,
  source: SeedSource,
  options: SeedSharedPantryOptions
): Promise<RepositoryResult<SeedApplyResult>> {
  try {
    if (!repository || typeof repository.applySeedPlan !== 'function') {
      return fail<SeedApplyResult>('invalid-input', 'A shared pantry repository is required');
    }
    return await repository.applySeedPlan((existingItemKeys) =>
      buildSeedPlan(source, {
        mode: options.mode,
        operationId: options.operationId,
        existingItemKeys,
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.random ? { random: options.random } : {})
      })
    );
  } catch (error) {
    return fail<SeedApplyResult>('invalid-input', `Could not seed shared pantry: ${errorMessage(error)}`);
  }
}
