import { isValidBarcode, normalizeBarcode } from '../pantry.ts';

export const BARCODE_ITEM_KEY_PREFIX = 'bc-';
export const MANUAL_ITEM_KEY_PREFIX = 'manual-';

export type BarcodeItemKey = `${typeof BARCODE_ITEM_KEY_PREFIX}${string}`;
export type ManualItemKey = `${typeof MANUAL_ITEM_KEY_PREFIX}${string}`;
export type ItemKey = BarcodeItemKey | ManualItemKey;

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const BARCODE_KEY_PATTERN = /^bc-(\d{6,18})$/;
const MANUAL_KEY_PATTERN = /^manual-([0-7][0-9A-HJKMNP-TV-Z]{25})$/;
const RECORD_KEY_PATTERN = /^[A-Za-z0-9._:~-]{1,512}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_ULID_TIME = 0xffff_ffff_ffff;

/**
 * Logical item key shared by every household member for a barcoded product:
 * `bc-{normalizedBarcode}`. Returns null when the barcode is not valid.
 */
export function barcodeItemKey(rawBarcode: string): BarcodeItemKey | null {
  if (typeof rawBarcode !== 'string') return null;
  const normalized = normalizeBarcode(rawBarcode);
  if (!normalized || !isValidBarcode(normalized)) return null;
  return `${BARCODE_ITEM_KEY_PREFIX}${normalized}` as BarcodeItemKey;
}

export function isUlid(value: unknown): value is string {
  return typeof value === 'string' && ULID_PATTERN.test(value);
}

export function isBarcodeItemKey(value: unknown): value is BarcodeItemKey {
  if (typeof value !== 'string') return false;
  const match = BARCODE_KEY_PATTERN.exec(value);
  if (!match) return false;
  // Require the canonical normalized form, so an EAN-13 leading zero is stored
  // as its UPC-A form and malformed keys cannot smuggle extra characters.
  const digits = match[1];
  return normalizeBarcode(digits) === digits && isValidBarcode(digits);
}

export function isManualItemKey(value: unknown): value is ManualItemKey {
  if (typeof value !== 'string') return false;
  const match = MANUAL_KEY_PATTERN.exec(value);
  return match ? isUlid(match[1]) : false;
}

export function isItemKey(value: unknown): value is ItemKey {
  return isBarcodeItemKey(value) || isManualItemKey(value);
}

export function assertItemKey(value: unknown, label = 'item key'): asserts value is ItemKey {
  if (!isItemKey(value)) throw new Error(`Invalid ${label}: ${describe(value)}`);
}

function encodeUlidTime(time: number): string {
  const clamped = Math.max(0, Math.min(MAX_ULID_TIME, Math.trunc(Number.isFinite(time) ? time : Date.now())));
  let remaining = clamped;
  let encoded = '';
  for (let i = 0; i < 10; i++) {
    encoded = ULID_ALPHABET[remaining % 32] + encoded;
    remaining = Math.floor(remaining / 32);
  }
  return encoded;
}

function encodeUlidRandom(bytes: Uint8Array): string {
  // 80 random bits -> exactly 16 Crockford base32 characters.
  let value = 0n;
  for (let i = 0; i < 10; i++) value = (value << 8n) | BigInt(bytes[i] ?? 0);
  let encoded = '';
  for (let i = 0; i < 16; i++) {
    encoded = ULID_ALPHABET[Number(value & 31n)] + encoded;
    value >>= 5n;
  }
  return encoded;
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

/**
 * Generate a unique, time-sortable manual item key: `manual-{ULID}`.
 * `now` and `randomBytes` are injectable for deterministic tests and do not
 * change production behavior (10 random bytes = 80 bits of entropy).
 */
export function createManualItemKey(now = Date.now(), random: Uint8Array = randomBytes(10)): ManualItemKey {
  const key = `${MANUAL_ITEM_KEY_PREFIX}${encodeUlidTime(now)}${encodeUlidRandom(random)}` as ManualItemKey;
  if (!isManualItemKey(key)) throw new Error('Generated invalid manual item key');
  return key;
}

/**
 * Validate an atproto-style repository record key (rkey). Rejects path or
 * delimiter characters and JavaScript prototype-pollution keys.
 */
export function isValidRecordKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!RECORD_KEY_PATTERN.test(value)) return false;
  if (value === '.' || value === '..') return false;
  return !UNSAFE_KEYS.has(value);
}

export function assertRecordKey(value: unknown, label = 'record key'): asserts value is string {
  if (!isValidRecordKey(value)) throw new Error(`Invalid ${label}: ${describe(value)}`);
}

function describe(value: unknown): string {
  if (typeof value === 'string') return value.length > 80 ? `${value.slice(0, 77)}...` : JSON.stringify(value);
  return typeof value;
}
