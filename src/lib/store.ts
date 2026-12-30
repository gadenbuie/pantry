import { localPantryRepository, sanitizeData, uid } from './repository/localPantryRepository.ts';
import type { RepositoryResult, SyncPantryRepository } from './repository/pantryRepository.ts';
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
