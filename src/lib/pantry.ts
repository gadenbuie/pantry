import type { Movement, PantryFilter, PantryItem, PantrySort, StockStatus } from './types.ts';

const DAY = 86_400_000;

export function normalizeBarcode(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  // EAN-13 labels for US UPC-A products are commonly reported with a leading zero.
  return digits.length === 13 && digits.startsWith('0') ? digits.slice(1) : digits;
}

export function isValidBarcode(raw: string): boolean {
  const digits = normalizeBarcode(raw);
  if (!/^\d+$/.test(digits)) return false;
  if (digits.length === 8 || digits.length === 12 || digits.length === 13) {
    return hasValidGs1CheckDigit(digits);
  }
  return digits.length >= 6 && digits.length <= 18;
}

export function hasValidGs1CheckDigit(code: string): boolean {
  if (!/^\d+$/.test(code) || (code.length !== 8 && code.length !== 12 && code.length !== 13)) return false;
  let sum = 0;
  for (let i = code.length - 2; i >= 0; i--) {
    const distance = code.length - 2 - i;
    sum += Number(code[i]) * (distance % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10 === Number(code[code.length - 1]);
}

export function stockStatus(item: Pick<PantryItem, 'quantity' | 'lowThreshold'>): StockStatus {
  if (item.quantity <= 0) return 'out';
  if (item.quantity <= item.lowThreshold) return 'low';
  return 'ok';
}

export function statusLabel(status: StockStatus): string {
  if (status === 'out') return 'Out of stock';
  if (status === 'low') return 'Running low';
  return 'In stock';
}

export function filterAndSortItems(
  items: PantryItem[],
  movements: Movement[],
  options: { query?: string; filter?: PantryFilter; sort?: PantrySort; now?: number }
): PantryItem[] {
  const query = (options.query ?? '').trim().toLowerCase();
  const filter = options.filter ?? 'all';
  const sort = options.sort ?? 'name';
  const now = options.now ?? Date.now();
  const since28 = now - 28 * DAY;
  const usageByItem = new Map<string, number>();

  if (sort === 'usage') {
    for (const movement of movements) {
      if (!movement.undone && !movement.undoOf && movement.delta < 0 && movement.timestamp >= since28) {
        usageByItem.set(movement.itemId, (usageByItem.get(movement.itemId) ?? 0) + -movement.delta);
      }
    }
  }

  const filtered = items.filter((item) => {
    const status = stockStatus(item);
    if (filter === 'need' && status === 'ok') return false;
    if (filter === 'low' && status !== 'low') return false;
    if (filter === 'out' && status !== 'out') return false;
    if (query) {
      const haystack = `${item.name} ${item.brand} ${item.size} ${item.barcode ?? ''}`.toLowerCase();
      if (!query.split(/\s+/).every((word) => haystack.includes(word))) return false;
    }
    return true;
  });

  return filtered.sort((a, b) => {
    if (sort === 'quantity') return a.quantity - b.quantity || a.name.localeCompare(b.name);
    if (sort === 'recent') return b.updatedAt - a.updatedAt;
    if (sort === 'usage') return (usageByItem.get(b.id) ?? 0) - (usageByItem.get(a.id) ?? 0) || a.name.localeCompare(b.name);
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

export type UsageStats = {
  last7Days: number;
  last28Days: number;
  weeklyAverage: number;
  estimatedDaysLeft: number | null;
};

export function usageForItem(item: PantryItem, movements: Movement[], now = Date.now()): UsageStats {
  let last7Days = 0;
  let last28Days = 0;
  for (const movement of movements) {
    if (movement.itemId !== item.id || movement.undone || movement.undoOf || movement.delta >= 0) continue;
    const age = now - movement.timestamp;
    if (age <= 28 * DAY) last28Days += -movement.delta;
    if (age <= 7 * DAY) last7Days += -movement.delta;
  }
  const weeklyAverage = last28Days / 4;
  const estimatedDaysLeft = weeklyAverage > 0 ? Math.floor(item.quantity / (weeklyAverage / 7)) : null;
  return { last7Days, last28Days, weeklyAverage, estimatedDaysLeft };
}

export function formatQuantity(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '');
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const diff = now - timestamp;
  if (diff < 60_000) return 'Just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < DAY) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (diff < 2 * DAY) return 'Yesterday';
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d ago`;
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(timestamp);
}

export function shoppingListText(items: PantryItem[]): string {
  const sorted = [...items].sort((a, b) => {
    const rank = (item: PantryItem) => (stockStatus(item) === 'out' ? 0 : stockStatus(item) === 'low' ? 1 : 2);
    return rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
  if (!sorted.length) return 'Your grocery list is empty.';
  const lines = sorted.map((item) => {
    const label = [item.name, item.size].filter(Boolean).join(' · ');
    const status = stockStatus(item);
    const note = status === 'out' ? 'OUT' : status === 'low' ? `${item.quantity} left` : `have ${item.quantity}`;
    return `- ${label} (${note})`;
  });
  return `Grocery list\n${lines.join('\n')}`;
}
