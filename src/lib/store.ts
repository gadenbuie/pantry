import { localPantryRepository, sanitizeData, uid } from './repository/localPantryRepository.ts';
import {
  activeRepository,
  type ActivePantryRepository
} from './repository/activeRepository.ts';
import type { Awaitable } from './repository/pantryRepository.ts';
import type {
  ApplyScanQueueResult,
  PantryCreateInput,
  PantryCreateResult,
  PantryItemPatch,
  RepositoryResult,
  SyncPantryRepository
} from './repository/pantryRepository.ts';
import type { Movement, MovementSource, PantryData, PantryItem, QueuedScan } from './types.ts';

export { sanitizeData, uid };

function valueOr<T>(result: RepositoryResult<T>, fallback: T): T {
  return result.ok ? result.value : fallback;
}

function unwrap<T>(result: RepositoryResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

/**
 * Svelte-store-compatible facade over a synchronous pantry repository. The
 * exported method signatures match the original localStorage store so UI and
 * tests are unchanged; local persistence lives in the local adapter.
 */
export function createPantryFacade(repository: SyncPantryRepository) {
  return {
    subscribe: repository.subscribe,

    findByBarcode(barcode: string): PantryItem | undefined {
      return repository.findByBarcode(barcode);
    },

    adjustItem(id: string, requestedDelta: number, source: MovementSource = 'manual'): Movement | null {
      return valueOr(repository.adjustItem(id, requestedDelta, source), null);
    },

    createItem(
      input: { name: string; brand?: string; size?: string; image?: string; barcode?: string; lowThreshold?: number },
      initialQuantity = 0,
      source: MovementSource = 'manual'
    ): { item: PantryItem; movement: Movement | null } {
      return unwrap(repository.createItem(input, initialQuantity, source));
    },

    applyScanQueue(
      queueItems: QueuedScan[],
      batchId: string
    ): { applied: boolean; unitsAdded: number; createdItems: number; updatedItems: number } {
      return unwrap(repository.applyScanQueue(queueItems, batchId));
    },

    updateItem(
      id: string,
      patch: Partial<Pick<PantryItem, 'name' | 'brand' | 'size' | 'image' | 'barcode' | 'lowThreshold'>>
    ): void {
      repository.updateItem(id, patch);
    },

    deleteItem(id: string): void {
      repository.deleteItem(id);
    },

    undoMovement(movementId: string): boolean {
      return valueOr(repository.undoMovement(movementId), false);
    },

    replaceData(next: PantryData): void {
      repository.replaceData(next);
    },

    loadDemo(): void {
      repository.loadDemo();
    }
  };
}

export type PantryFacade = ReturnType<typeof createPantryFacade>;

export const pantry = createPantryFacade(localPantryRepository);

/**
 * Active-mode facade used by the app UI. It keeps the existing call shapes but
 * awaits repository writes so local-only and shared Space backing work through
 * one store contract; local mode still resolves immediately from localStorage.
 */
export function createActivePantryFacade(repository: ActivePantryRepository) {
  async function valueOr<T>(result: Awaitable<RepositoryResult<T>>, fallback: T): Promise<T> {
    const settled = await result;
    return settled.ok ? settled.value : fallback;
  }

  async function unwrap<T>(result: Awaitable<RepositoryResult<T>>): Promise<T> {
    const settled = await result;
    if (!settled.ok) throw new Error(settled.error.message);
    return settled.value;
  }

  return {
    subscribe: repository.subscribe,

    findByBarcode(barcode: string): PantryItem | undefined {
      return repository.findByBarcode(barcode);
    },

    adjustItem(
      id: string,
      requestedDelta: number,
      source: MovementSource = 'manual'
    ): Promise<Movement | null> {
      return valueOr(repository.adjustItem(id, requestedDelta, source), null);
    },

    createItem(
      input: PantryCreateInput,
      initialQuantity = 0,
      source: MovementSource = 'manual'
    ): Promise<PantryCreateResult> {
      return unwrap(repository.createItem(input, initialQuantity, source));
    },

    applyScanQueue(
      queueItems: QueuedScan[],
      batchId: string
    ): Promise<ApplyScanQueueResult> {
      return unwrap(repository.applyScanQueue(queueItems, batchId));
    },

    async updateItem(id: string, patch: PantryItemPatch): Promise<void> {
      await unwrap(repository.updateItem(id, patch));
    },

    async deleteItem(id: string): Promise<void> {
      await unwrap(repository.deleteItem(id));
    },

    undoMovement(movementId: string): Promise<boolean> {
      return valueOr(repository.undoMovement(movementId), false);
    },

    async replaceData(next: PantryData): Promise<void> {
      await unwrap(repository.replaceData(next));
    },

    async importData(raw: unknown): Promise<PantryData> {
      return await unwrap(repository.importData(raw));
    },

    async loadDemo(): Promise<void> {
      await unwrap(repository.loadDemo());
    }
  };
}

export type ActivePantryFacade = ReturnType<typeof createActivePantryFacade>;

export const activePantry = createActivePantryFacade(activeRepository);
