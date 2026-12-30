import type { ItemKey } from './keys.ts';
import type { ItemMetadataRecord, MergedItemMetadata } from './records.ts';

export type MetadataOrderKey = {
  updatedAt: number;
  authorDid: string;
  recordKey: string;
};

/** Code-unit comparison, independent of locale, so every device agrees. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic metadata ordering: later `updatedAt` wins; ties fall back to
 * the lexicographically greater author DID and then record key.
 */
export function compareMetadataLWW(a: MetadataOrderKey, b: MetadataOrderKey): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1;
  const byAuthor = compareText(a.authorDid, b.authorDid);
  if (byAuthor !== 0) return byAuthor;
  return compareText(a.recordKey, b.recordKey);
}

export function selectLatestMetadata(records: readonly ItemMetadataRecord[]): ItemMetadataRecord | null {
  let winner: ItemMetadataRecord | null = null;
  for (const record of records) {
    if (!winner || compareMetadataLWW(record, winner) > 0) winner = record;
  }
  return winner;
}

function newestEditedName(records: readonly ItemMetadataRecord[]): ItemMetadataRecord | null {
  let best: ItemMetadataRecord | null = null;
  for (const record of records) {
    if (record.deleted === true || !record.nameEdited || !record.name.trim()) continue;
    if (!best || compareMetadataLWW(record, best) > 0) best = record;
  }
  return best;
}

function assertSingleItemKey(records: readonly ItemMetadataRecord[]): void {
  if (!records.length) return;
  const first = records[0].itemKey;
  if (records.some((record) => record.itemKey !== first)) {
    throw new Error('Metadata records for different item keys must be merged per key');
  }
}

/** True when the winning metadata record is a delete tombstone. */
export function isMetadataDeleted(records: readonly ItemMetadataRecord[]): boolean {
  const winner = selectLatestMetadata(records);
  return winner?.deleted === true;
}

/**
 * Merge all authors' metadata records for one logical item. Returns null when
 * there are no records or the latest record is a delete tombstone. A member's
 * typed name (`nameEdited`) survives later non-edited lookup enrichment.
 */
export function mergeItemMetadata(records: readonly ItemMetadataRecord[]): MergedItemMetadata | null {
  if (!records.length) return null;
  assertSingleItemKey(records);
  const winner = selectLatestMetadata(records);
  if (!winner || winner.deleted === true) return null;

  const preserved = newestEditedName(records);
  const nameRecord = preserved ?? winner;
  return {
    itemKey: winner.itemKey,
    name: nameRecord.name,
    nameEdited: nameRecord.nameEdited,
    brand: winner.brand,
    size: winner.size,
    image: winner.image,
    ...(winner.barcode !== undefined ? { barcode: winner.barcode } : {}),
    lowThreshold: winner.lowThreshold,
    updatedAt: winner.updatedAt,
    authorDid: winner.authorDid,
    recordKey: winner.recordKey
  };
}

/** Merge metadata records grouped by item key, omitting tombstoned items. */
export function mergeAllItemMetadata(records: readonly ItemMetadataRecord[]): Map<ItemKey, MergedItemMetadata> {
  const grouped = new Map<ItemKey, ItemMetadataRecord[]>();
  for (const record of records) {
    const group = grouped.get(record.itemKey);
    if (group) group.push(record);
    else grouped.set(record.itemKey, [record]);
  }
  const merged = new Map<ItemKey, MergedItemMetadata>();
  for (const [key, group] of grouped) {
    const item = mergeItemMetadata(group);
    if (item) merged.set(key, item);
  }
  return merged;
}
