import type { ItemKey } from './keys.ts';

export const PANTRY_SPACE_NSID = 'xyz.grrrck.pantry.space';
export const PANTRY_ITEM_NSID = 'xyz.grrrck.pantry.item';
export const PANTRY_MOVEMENT_NSID = 'xyz.grrrck.pantry.movement';
export const PANTRY_SHOPPING_PICK_NSID = 'xyz.grrrck.pantry.shoppingPick';

export const PANTRY_NSIDS = {
  space: PANTRY_SPACE_NSID,
  item: PANTRY_ITEM_NSID,
  movement: PANTRY_MOVEMENT_NSID,
  shoppingPick: PANTRY_SHOPPING_PICK_NSID
} as const;

/** Record collections declared by the Pantry Space type; excludes the space type NSID. */
export const PANTRY_RECORD_COLLECTIONS = {
  item: PANTRY_ITEM_NSID,
  movement: PANTRY_MOVEMENT_NSID,
  shoppingPick: PANTRY_SHOPPING_PICK_NSID
} as const;

/** Backwards-compatible alias for the record collections. */
export const PANTRY_COLLECTIONS = PANTRY_RECORD_COLLECTIONS;

export type PantryNsid = (typeof PANTRY_NSIDS)[keyof typeof PANTRY_NSIDS];
export type PantryCollection =
  (typeof PANTRY_RECORD_COLLECTIONS)[keyof typeof PANTRY_RECORD_COLLECTIONS];

/**
 * Repository coordinates for one authored record. A record's stable identity is
 * the pair `authorDid` + `recordKey`, since each member writes to their own PDS.
 */
export type RecordCoordinates = {
  authorDid: string;
  recordKey: string;
};

/**
 * Per-author item metadata, keyed logically by an ItemKey. Merging is
 * last-writer-wins by `updatedAt`, then `authorDid`, then `recordKey`; see
 * `src/lib/shared/metadata.ts`. A `deleted` record is a tombstone, not a
 * repository deletion.
 */
export type ItemMetadata = {
  itemKey: ItemKey;
  name: string;
  brand: string;
  size: string;
  image: string;
  barcode?: string;
  lowThreshold: number;
  /** True when `name` was typed by a member and must survive later lookup enrichment. */
  nameEdited: boolean;
  updatedAt: number;
  /** Tombstone flag; a winning deleted record hides the item without erasing history. */
  deleted?: boolean;
};

export type ItemMetadataRecord = ItemMetadata & RecordCoordinates;

/** Deterministic merge result for one item; deleted winners resolve to no entry. */
export type MergedItemMetadata = Omit<ItemMetadata, 'deleted'> & RecordCoordinates;

export type MovementSource = 'scan' | 'manual' | 'undo';

/** Reference to one authored movement record (for exact undo). */
export type MovementRef = {
  authorDid: string;
  recordKey: string;
};

export type UndoRef = MovementRef;

export type BatchId = string;

/**
 * Append-only per-author stock change. Quantity is derived by folding all
 * movements for an item; `delta` is the requested change, not a final count.
 */
export type StockMovement = {
  itemKey: ItemKey;
  itemName: string;
  delta: number;
  timestamp: number;
  source: MovementSource;
  /** Shared by every movement committed from one Put away review batch. */
  batchId?: BatchId;
  /** Movement this record reverses; undo cancels the referenced effect. */
  undoOf?: UndoRef;
};

export type StockMovementRecord = StockMovement & RecordCoordinates;

/** Optional marker making Put away batch idempotency checks cheap. */
export type BatchMarker = {
  batchId: BatchId;
  timestamp: number;
  itemKeys: ItemKey[];
};

export type BatchMarkerRecord = BatchMarker & RecordCoordinates;

/** Explicit shopping-list selection; never auto-populated from Low/Out. */
export type ShoppingPick = {
  itemKey: ItemKey;
  selected: boolean;
  timestamp: number;
};

export type ShoppingPickRecord = ShoppingPick & RecordCoordinates;

export function movementRef(movement: StockMovementRecord): MovementRef {
  return { authorDid: movement.authorDid, recordKey: movement.recordKey };
}

export function sameMovementRef(a: MovementRef, b: MovementRef): boolean {
  return a.authorDid === b.authorDid && a.recordKey === b.recordKey;
}
