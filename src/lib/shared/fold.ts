import type { ItemKey } from './keys.ts';
import type { StockMovementRecord } from './records.ts';

export const MIN_QUANTITY = 0;
export const MAX_QUANTITY = 9999;

/** Code-unit comparison, independent of locale, so every device agrees. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type MovementOrderKey = {
  timestamp: number;
  authorDid: string;
  recordKey: string;
};

/**
 * Deterministic fold order: ascending timestamp, then author DID, then record
 * key. Record identity is (authorDid, recordKey); the content tie-break keeps
 * conflicting duplicates of one identity deterministic regardless of input
 * order.
 */
export function compareMovementOrder(a: StockMovementRecord, b: StockMovementRecord): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
  const byAuthor = compareText(a.authorDid, b.authorDid);
  if (byAuthor !== 0) return byAuthor;
  const byKey = compareText(a.recordKey, b.recordKey);
  if (byKey !== 0) return byKey;
  return compareMovementContent(a, b);
}

function compareMovementContent(a: StockMovementRecord, b: StockMovementRecord): number {
  const keys: Array<keyof StockMovementRecord> = [
    'itemKey',
    'itemName',
    'delta',
    'timestamp',
    'source',
    'authorDid',
    'recordKey',
    'batchId',
    'undoOf'
  ];
  for (const key of keys) {
    if (key === 'undoOf') {
      const byAuthor = compareText(a.undoOf?.authorDid ?? '', b.undoOf?.authorDid ?? '');
      if (byAuthor !== 0) return byAuthor;
      const byUndoKey = compareText(a.undoOf?.recordKey ?? '', b.undoOf?.recordKey ?? '');
      if (byUndoKey !== 0) return byUndoKey;
      const hasA = a.undoOf ? 1 : 0;
      const hasB = b.undoOf ? 1 : 0;
      if (hasA !== hasB) return hasA - hasB;
      continue;
    }
    if (key === 'delta' || key === 'timestamp') {
      const av = Number.isFinite(a[key]) ? a[key] : 0;
      const bv = Number.isFinite(b[key]) ? b[key] : 0;
      if (av !== bv) return av < bv ? -1 : 1;
      continue;
    }
    const byText = compareText(String(a[key] ?? ''), String(b[key] ?? ''));
    if (byText !== 0) return byText;
  }
  return 0;
}

export function clampQuantity(quantity: number): number {
  if (!Number.isFinite(quantity)) return MIN_QUANTITY;
  return Math.min(MAX_QUANTITY, Math.max(MIN_QUANTITY, quantity));
}

export type FoldedMovement = {
  movement: StockMovementRecord;
  /**
   * Actual clamped change this record made to the folded quantity. Zero for
   * duplicate movements, suppressed batch duplicates, and no-op undos.
   */
  effectiveDelta: number;
  quantityAfter: number;
};

export type FoldedHistory = {
  quantity: number;
  /** Unique movements in fold order, including no-ops, with effective deltas. */
  movements: FoldedMovement[];
};

export type ItemMovementFold = FoldedHistory & { itemKey: ItemKey };

function movementIdentity(authorDid: string, recordKey: string): string {
  return `${authorDid}\u0000${recordKey}`;
}

/**
 * Collapse duplicate copies of one movement identity before folding. Normally
 * copies agree; if they do not, the deterministic order picks the canonical
 * record so input order never matters.
 */
function uniqueMovements(records: readonly StockMovementRecord[]): StockMovementRecord[] {
  const byIdentity = new Map<string, StockMovementRecord>();
  for (const record of records) {
    const identity = movementIdentity(record.authorDid, record.recordKey);
    const existing = byIdentity.get(identity);
    if (!existing || compareMovementOrder(record, existing) < 0) {
      byIdentity.set(identity, record);
    }
  }
  return [...byIdentity.values()].sort(compareMovementOrder);
}

/**
 * Fold one item's movements into a derived quantity.
 *
 * Algorithm:
 * 1. Deduplicate by stable movement identity (author DID + record key) and
 *    sort by (timestamp, author DID, record key).
 * 2. Walk the sorted movements with quantity starting at 0.
 * 3. A normal movement is applied once per (author, batchId, itemKey); later
 *    copies from the same Put away batch are no-ops, so replaying a batch
 *    cannot change quantity. Its effective delta is the actual clamped change:
 *    `clamp(qty + delta, 0, 9999) - qty`.
 * 4. An undo reverses the referenced movement's effective clamped delta at the
 *    undo's own position. Missing or later targets are no-ops; each target can
 *    be reversed at most once, so duplicate undo refs are no-ops; undoing a
 *    movement with effective delta 0 adds nothing and cannot create stock.
 */
function foldSorted(records: readonly StockMovementRecord[]): FoldedHistory {
  const effectives = new Map<string, number>();
  const reversedTargets = new Set<string>();
  const folded: FoldedMovement[] = [];
  const seenBatchItems = new Set<string>();
  let quantity = 0;

  for (const movement of records) {
    const identity = movementIdentity(movement.authorDid, movement.recordKey);
    let effectiveDelta = 0;

    if (movement.undoOf) {
      const targetIdentity = movementIdentity(movement.undoOf.authorDid, movement.undoOf.recordKey);
      const targetEffective = effectives.get(targetIdentity);
      if (targetEffective !== undefined && !reversedTargets.has(targetIdentity)) {
        reversedTargets.add(targetIdentity);
        const requested = -targetEffective;
        const next = clampQuantity(quantity + requested);
        effectiveDelta = next - quantity;
        quantity = next;
      }
      // Missing/later target or a duplicate undo lands here with effectiveDelta 0.
      effectives.set(identity, effectiveDelta);
    } else {
      let suppressed = false;
      if (movement.batchId !== undefined) {
        const batchKey = `${movement.authorDid}\u0000${movement.batchId}\u0000${movement.itemKey}`;
        if (seenBatchItems.has(batchKey)) suppressed = true;
        else seenBatchItems.add(batchKey);
      }
      if (!suppressed) {
        const delta = Number.isFinite(movement.delta) ? movement.delta : 0;
        const next = clampQuantity(quantity + delta);
        effectiveDelta = next - quantity;
        quantity = next;
      }
      effectives.set(identity, effectiveDelta);
    }

    folded.push({ movement, effectiveDelta, quantityAfter: quantity });
  }

  return { quantity, movements: folded };
}

function assertSingleItemKey(records: readonly StockMovementRecord[]): void {
  if (!records.length) return;
  const first = records[0].itemKey;
  if (records.some((record) => record.itemKey !== first)) {
    throw new Error('Movement records for different item keys must be folded per key');
  }
}

/** Fold records for a single logical item; empty input yields quantity 0. */
export function foldItemMovements(records: readonly StockMovementRecord[]): FoldedHistory {
  assertSingleItemKey(records);
  return foldSorted(uniqueMovements(records));
}

/** Fold all movements grouped by item key. */
export function foldAllMovements(
  records: readonly StockMovementRecord[]
): Map<ItemKey, ItemMovementFold> {
  const grouped = new Map<ItemKey, StockMovementRecord[]>();
  for (const record of records) {
    const group = grouped.get(record.itemKey);
    if (group) group.push(record);
    else grouped.set(record.itemKey, [record]);
  }
  const result = new Map<ItemKey, ItemMovementFold>();
  for (const [itemKey, group] of grouped) {
    result.set(itemKey, { itemKey, ...foldItemMovements(group) });
  }
  return result;
}
