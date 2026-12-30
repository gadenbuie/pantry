import type { Movement, MovementSource, PantryData, PantryItem, QueuedScan } from '../types.ts';

/**
 * A repository call may complete synchronously (the local adapter) or return a
 * promise (future shared/remote adapters). Callers that must stay synchronous
 * consume the local adapter's `SyncPantryRepository` shape.
 */
export type Awaitable<T> = T | Promise<T>;

export type RepositoryErrorCode =
  | 'invalid-input'
  | 'not-found'
  | 'conflict'
  | 'storage'
  | 'unavailable'
  | 'unsupported'
  | 'auth'
  | 'transient';

export type RepositoryError = {
  code: RepositoryErrorCode;
  message: string;
  cause?: unknown;
};

/** Uniform result envelope for repository operations that can fail. */
export type RepositoryResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RepositoryError };

export function ok<T>(value: T): RepositoryResult<T> {
  return { ok: true, value };
}

export function fail<T = never>(
  code: RepositoryErrorCode,
  message: string,
  cause?: unknown
): RepositoryResult<T> {
  return { ok: false, error: cause === undefined ? { code, message } : { code, message, cause } };
}

export type PantryListener = (data: PantryData) => void;
export type PantryUnsubscribe = () => void;

export type PantryCreateInput = {
  name: string;
  brand?: string;
  size?: string;
  image?: string;
  barcode?: string;
  lowThreshold?: number;
};

export type PantryItemPatch = Partial<
  Pick<PantryItem, 'name' | 'brand' | 'size' | 'image' | 'barcode' | 'lowThreshold'>
>;

export type PantryCreateResult = {
  item: PantryItem;
  movement: Movement | null;
};

export type ApplyScanQueueResult = {
  applied: boolean;
  unitsAdded: number;
  createdItems: number;
  updatedItems: number;
};

/**
 * Storage boundary between Pantry UI/stores and persistence. It exposes the
 * household pantry view and the operations the UI needs; no AT Protocol or
 * transport types appear here. Shared-mode sync plugs in by implementing this
 * interface.
 */
export interface PantryRepository {
  /** Subscribe to the current pantry snapshot; listeners are called immediately. */
  subscribe(listener: PantryListener): Awaitable<PantryUnsubscribe>;
  /** Load and return the current pantry snapshot. */
  load(): Awaitable<PantryData>;
  findByBarcode(barcode: string): Awaitable<PantryItem | undefined>;
  adjustItem(
    id: string,
    requestedDelta: number,
    source?: MovementSource
  ): Awaitable<RepositoryResult<Movement | null>>;
  createItem(
    input: PantryCreateInput,
    initialQuantity?: number,
    source?: MovementSource
  ): Awaitable<RepositoryResult<PantryCreateResult>>;
  updateItem(id: string, patch: PantryItemPatch): Awaitable<RepositoryResult<PantryItem | null>>;
  deleteItem(id: string): Awaitable<RepositoryResult<boolean>>;
  undoMovement(movementId: string): Awaitable<RepositoryResult<boolean>>;
  applyScanQueue(
    queueItems: QueuedScan[],
    batchId: string
  ): Awaitable<RepositoryResult<ApplyScanQueueResult>>;
  replaceData(next: PantryData): Awaitable<RepositoryResult<void>>;
  /** Validate and replace the pantry from a parsed backup payload. */
  importData(raw: unknown): Awaitable<RepositoryResult<PantryData>>;
  loadDemo(): Awaitable<RepositoryResult<void>>;
}

/**
 * The same contract with synchronous returns, as implemented by the local
 * localStorage adapter and consumed by the existing synchronous facade.
 */
export type SyncPantryRepository = {
  [K in keyof PantryRepository]: PantryRepository[K] extends (
    ...args: infer Args
  ) => Awaitable<infer Result>
    ? (...args: Args) => Result
    : never;
};
