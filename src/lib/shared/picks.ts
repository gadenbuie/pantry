import type { ItemKey } from './keys.ts';
import type { ShoppingPickRecord } from './records.ts';

export type PickOrderKey = {
  timestamp: number;
  authorDid: string;
  recordKey: string;
  selected?: boolean;
};

/** Code-unit comparison, independent of locale, so every device agrees. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic shopping-pick ordering: later `timestamp` wins; ties fall back
 * to the lexicographically greater author DID, then record key. An otherwise
 * identical duplicate identity prefers `selected: true`, so conflicting copies
 * of one record still resolve the same way regardless of input order.
 */
export function compareShoppingPickLWW(a: PickOrderKey, b: PickOrderKey): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
  const byAuthor = compareText(a.authorDid, b.authorDid);
  if (byAuthor !== 0) return byAuthor;
  const byKey = compareText(a.recordKey, b.recordKey);
  if (byKey !== 0) return byKey;
  return Number(a.selected === true) - Number(b.selected === true);
}

function assertSingleItemKey(records: readonly ShoppingPickRecord[]): void {
  if (!records.length) return;
  const first = records[0].itemKey;
  if (records.some((record) => record.itemKey !== first)) {
    throw new Error('Shopping pick records for different item keys must be merged per key');
  }
}

/** Winning pick record for one item key, or null when there are no records. */
export function selectLatestShoppingPick(
  records: readonly ShoppingPickRecord[]
): ShoppingPickRecord | null {
  assertSingleItemKey(records);
  let winner: ShoppingPickRecord | null = null;
  for (const record of records) {
    if (!winner || compareShoppingPickLWW(record, winner) > 0) winner = record;
  }
  return winner;
}

/**
 * Merge all authors' pick records per item key, keeping the winning record for
 * every mentioned key (including explicit `selected: false` deselections).
 * Keys with no pick records are absent; nothing is derived from stock status.
 */
export function mergeShoppingPicks(
  records: readonly ShoppingPickRecord[]
): Map<ItemKey, ShoppingPickRecord> {
  const grouped = new Map<ItemKey, ShoppingPickRecord[]>();
  for (const record of records) {
    const group = grouped.get(record.itemKey);
    if (group) group.push(record);
    else grouped.set(record.itemKey, [record]);
  }
  const merged = new Map<ItemKey, ShoppingPickRecord>();
  for (const [key, group] of grouped) {
    const winner = selectLatestShoppingPick(group);
    if (winner) merged.set(key, winner);
  }
  return merged;
}

/** Item keys whose winning pick is explicitly selected, in key order. */
export function selectedShoppingPickKeys(records: readonly ShoppingPickRecord[]): ItemKey[] {
  return [...mergeShoppingPicks(records).values()]
    .filter((pick) => pick.selected)
    .map((pick) => pick.itemKey)
    .sort(compareText);
}
