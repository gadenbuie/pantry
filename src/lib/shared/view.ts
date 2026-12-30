import { foldAllMovements } from './fold.ts';
import type { FoldedMovement } from './fold.ts';
import type { ItemKey } from './keys.ts';
import { mergeAllItemMetadata } from './metadata.ts';
import { mergeShoppingPicks } from './picks.ts';
import type {
  ItemMetadataRecord,
  MovementRef,
  ShoppingPickRecord,
  StockMovementRecord
} from './records.ts';
import type { Movement, PantryData, PantryItem } from '../types.ts';

export type SharedPantryRecords = {
  metadata?: readonly ItemMetadataRecord[];
  movements?: readonly StockMovementRecord[];
  picks?: readonly ShoppingPickRecord[];
};

export type SharedPantryView = {
  data: PantryData;
  /** Visible item IDs whose winning pick record is `selected: true`. */
  selectedShoppingIds: string[];
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Stable pantry view id for one authored movement record. */
export function sharedMovementId(ref: MovementRef): string {
  return `${ref.authorDid}/${ref.recordKey}`;
}

function toViewMovement(entry: FoldedMovement, undone: boolean): Movement {
  const { movement } = entry;
  return {
    id: sharedMovementId(movement),
    itemId: movement.itemKey,
    itemName: movement.itemName,
    delta: entry.effectiveDelta,
    quantityAfter: entry.quantityAfter,
    timestamp: movement.timestamp,
    source: movement.source,
    ...(undone ? { undone: true } : {}),
    ...(movement.undoOf ? { undoOf: sharedMovementId(movement.undoOf) } : {}),
    ...(movement.batchId !== undefined ? { batchId: movement.batchId } : {})
  };
}

function foldToViewMovements(
  folds: ReadonlyMap<ItemKey, { movements: FoldedMovement[] }>
): Movement[] {
  const entries: Array<{ entry: FoldedMovement; undone: boolean }> = [];

  for (const fold of folds.values()) {
    const byId = new Map<string, { entry: FoldedMovement; undone: boolean }>();
    const reversed = new Set<string>();
    for (const entry of fold.movements) {
      const current = { entry, undone: false };
      entries.push(current);
      byId.set(sharedMovementId(entry.movement), current);

      const target = entry.movement.undoOf;
      if (target) {
        const targetId = sharedMovementId(target);
        const targetEntry = byId.get(targetId);
        // Mirror the fold: only an earlier unreversed target is reversed, and
        // an undo before its target (or a duplicate) does nothing.
        if (targetEntry && !reversed.has(targetId)) {
          reversed.add(targetId);
          targetEntry.undone = true;
        }
      }
    }
  }

  // Existing PantryData history is newest-first.
  return entries
    .map(({ entry, undone }) => toViewMovement(entry, undone))
    .sort((a, b) => {
      if (a.timestamp !== b.timestamp) return b.timestamp - a.timestamp;
      const byItem = compareText(b.itemId, a.itemId);
      if (byItem !== 0) return byItem;
      return compareText(b.id, a.id);
    });
}

/**
 * Fold shared metadata, movements, and explicit shopping picks into the
 * existing `PantryData` shape plus resolved selected shopping IDs.
 *
 * - Items come only from non-deleted merged metadata; tombstones hide items
 *   while their folded movement history stays in `data.movements`.
 * - Quantity is always derived by folding movements; status and usage come
 *   from the resulting items and movements using the existing pantry helpers.
 * - Shopping picks are explicit-only and resolved only against visible items.
 */
export function buildSharedPantryView(records: SharedPantryRecords): SharedPantryView {
  const metadataList = records.metadata ?? [];
  const movementList = records.movements ?? [];
  const pickList = records.picks ?? [];

  const mergedMetadata = mergeAllItemMetadata(metadataList);
  const folds = foldAllMovements(movementList);
  const movements = foldToViewMovements(folds);

  const items: PantryItem[] = [];
  for (const [itemKey, metadata] of mergedMetadata) {
    const fold = folds.get(itemKey);
    const quantity = fold?.quantity ?? 0;
    const movementTimes = fold?.movements.map((entry) => entry.movement.timestamp) ?? [];
    const firstMovementAt = movementTimes.length ? Math.min(...movementTimes) : null;
    const lastMovementAt = movementTimes.length ? Math.max(...movementTimes) : null;
    const createdAt = firstMovementAt ?? metadata.updatedAt;
    const updatedAt = lastMovementAt !== null ? Math.max(metadata.updatedAt, lastMovementAt) : metadata.updatedAt;

    items.push({
      id: itemKey,
      ...(metadata.barcode !== undefined ? { barcode: metadata.barcode } : {}),
      name: metadata.name,
      brand: metadata.brand,
      size: metadata.size,
      image: metadata.image,
      quantity,
      lowThreshold: metadata.lowThreshold,
      createdAt,
      updatedAt
    });
  }
  items.sort((a, b) => compareText(a.id, b.id));

  const visibleIds = new Set(items.map((item) => item.id));
  const selectedShoppingIds = [...mergeShoppingPicks(pickList).values()]
    .filter((pick) => pick.selected && visibleIds.has(pick.itemKey))
    .map((pick) => pick.itemKey as string)
    .sort(compareText);

  return {
    data: { version: 1, items, movements },
    selectedShoppingIds
  };
}
