import { normalizeBarcode } from './pantry.ts';
import { STORAGE_KEYS } from './profile.ts';
import type { ProductInfo } from './types.ts';

const CACHE_KEY = STORAGE_KEYS.lookup;
const CACHE_TTL = 1000 * 60 * 60 * 24 * 90;
type CacheEntry = { value: ProductInfo | null; expires: number };

const memoryCache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ProductInfo | null>>();
let persistentLoaded = false;
const persistentCache = new Map<string, CacheEntry>();

function loadPersistent() {
  if (persistentLoaded || typeof window === 'undefined') return;
  persistentLoaded = true;
  try {
    const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}') as Record<string, CacheEntry>;
    for (const [key, entry] of Object.entries(parsed)) persistentCache.set(key, entry);
  } catch {
    // Corrupt cache is harmless.
  }
}

function savePersistent() {
  if (typeof window === 'undefined') return;
  try {
    const entries = [...persistentCache.entries()].slice(-500);
    localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Storage may be full; memory cache still works.
  }
}

function getCached(barcode: string): { hit: boolean; value: ProductInfo | null } {
  loadPersistent();
  const entry = memoryCache.get(barcode) ?? persistentCache.get(barcode);
  if (!entry || entry.expires < Date.now()) return { hit: false, value: null };
  return { hit: true, value: entry.value };
}

function setCached(barcode: string, value: ProductInfo | null) {
  // Cache misses briefly (12 hours) so retrying later can find newly added products.
  const entry = { value, expires: Date.now() + (value ? CACHE_TTL : CACHE_TTL / 12) };
  memoryCache.set(barcode, entry);
  persistentCache.set(barcode, entry);
  savePersistent();
}

class LookupUnavailableError extends Error {}

async function fromOpenFoodFacts(barcode: string): Promise<ProductInfo | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7500);
  try {
    const fields = 'product_name,product_name_en,brands,quantity,image_front_small_url,image_url,product_type';
    const response = await fetch(
      `https://world.openfoodfacts.org/api/v3.6/product/${encodeURIComponent(barcode)}.json?product_type=all&fields=${fields}`,
      { signal: controller.signal, redirect: 'follow' }
    );
    if (response.status === 404) return null;
    // Do not turn offline errors, timeouts, or rate limits into 12-hour negative cache entries.
    if (!response.ok) throw new LookupUnavailableError();
    const data = (await response.json()) as {
      status?: string | number;
      product?: {
        product_name?: string;
        product_name_en?: string;
        brands?: string;
        quantity?: string;
        image_front_small_url?: string;
        image_url?: string;
      };
    };
    const p = data?.product;
    const name = (p?.product_name || p?.product_name_en || '').trim();
    // v3.6 can return "success_with_warnings" (for example when normalizing a UPC to EAN-13).
    if (!p || !name || data.status === 'failure') return null;
    return {
      barcode,
      name,
      brand: (p.brands ?? '').split(',')[0].trim(),
      size: (p.quantity ?? '').trim(),
      image: p.image_front_small_url || p.image_url || ''
    };
  } catch (error) {
    if (error instanceof LookupUnavailableError) throw error;
    throw new LookupUnavailableError();
  } finally {
    clearTimeout(timer);
  }
}

export function lookupProduct(rawBarcode: string, force = false): Promise<ProductInfo | null> {
  const barcode = normalizeBarcode(rawBarcode);
  if (!force) {
    const cached = getCached(barcode);
    if (cached.hit) return Promise.resolve(cached.value);
  }
  const pending = inflight.get(barcode);
  if (pending) return pending;

  const request = fromOpenFoodFacts(barcode)
    .then(
      (product) => {
        setCached(barcode, product);
        return product;
      },
      () => null
    )
    .finally(() => inflight.delete(barcode));

  inflight.set(barcode, request);
  return request;
}
