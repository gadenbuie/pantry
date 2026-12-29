export type PantryItem = {
  id: string;
  barcode?: string;
  name: string;
  brand: string;
  size: string;
  image: string;
  quantity: number;
  lowThreshold: number;
  createdAt: number;
  updatedAt: number;
};

export type MovementSource = 'scan' | 'manual' | 'undo';

export type Movement = {
  id: string;
  itemId: string;
  itemName: string;
  delta: number;
  quantityAfter: number;
  timestamp: number;
  source: MovementSource;
  undone?: boolean;
  undoOf?: string;
  /** Batch identifier used to make scan-queue finalization idempotent. */
  batchId?: string;
};

export type PantryData = {
  version: 1;
  items: PantryItem[];
  movements: Movement[];
};

export type StockStatus = 'out' | 'low' | 'ok';
export type PantryFilter = 'all' | 'need' | 'low' | 'out';
export type PantrySort = 'name' | 'quantity' | 'recent' | 'usage';
export type ScanMode = 'add' | 'use' | 'check';

export type ProductInfo = {
  barcode: string;
  name: string;
  brand: string;
  size: string;
  image: string;
};

export type QueueLookupState = 'idle' | 'loading' | 'done';

export type QueuedScan = {
  /** Normalized barcode when present, otherwise a unique manual-item key. */
  key: string;
  barcode?: string;
  name: string;
  brand: string;
  size: string;
  image: string;
  lowThreshold: number;
  count: number;
  nameEdited: boolean;
  lookupState: QueueLookupState;
  createdAt: number;
  updatedAt: number;
};

export type ScanQueueData = {
  version: 1;
  items: QueuedScan[];
  reviewIndex: number;
  batchId: string;
  updatedAt: number;
};

export type ToastMessage = {
  id: string;
  text: string;
  detail?: string;
  undoMovementId?: string;
};
