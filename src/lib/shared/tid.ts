/**
 * AT Protocol TID helpers: 13-character lowercase base32-sortable record keys.
 * TIDs encode a 53-bit microsecond timestamp followed by a 10-bit clock id.
 */
export const TID_ALPHABET = '234567abcdefghijklmnopqrstuvwxyz';
export const TID_LENGTH = 13;

const TID_PATTERN = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;
const MAX_TID_MICROS = (1n << 53n) - 1n;
const MAX_CLOCK_ID = 0x3ff;

/** Validate an atproto TID (13-character sortable base32 record key). */
export function isValidTid(value: unknown): value is string {
  return typeof value === 'string' && TID_PATTERN.test(value);
}

function encodeTid(value: bigint): string {
  let remaining = value;
  let encoded = '';
  for (let i = 0; i < TID_LENGTH; i++) {
    encoded = TID_ALPHABET[Number(remaining & 31n)] + encoded;
    remaining >>= 5n;
  }
  return encoded;
}

function decodeTid(tid: string): bigint {
  let value = 0n;
  for (let i = 0; i < tid.length; i++) {
    value = (value << 5n) | BigInt(TID_ALPHABET.indexOf(tid[i] ?? ''));
  }
  return value;
}

/**
 * Generate the next atproto TID for `nowMs` (milliseconds) and a 10-bit clock
 * id. When `previous` is supplied, the result is strictly greater than it so a
 * persisted last TID keeps keys monotonic and unique across reloads, including
 * with a fixed clock and random source.
 */
export function nextTid(nowMs: number, clockId: number, previous?: string): string {
  const safeNow = Number.isFinite(nowMs) ? Math.max(0, Math.trunc(nowMs)) : 0;
  const safeClock = Number.isFinite(clockId)
    ? Math.trunc(clockId) & MAX_CLOCK_ID
    : 0;
  let micros = BigInt(safeNow) * 1000n;
  if (micros > MAX_TID_MICROS) micros = MAX_TID_MICROS;

  if (previous !== undefined && isValidTid(previous)) {
    const previousMicros = decodeTid(previous) >> 10n;
    if (micros <= previousMicros) micros = previousMicros + 1n;
  }
  if (micros > MAX_TID_MICROS) {
    throw new Error('TID timestamp overflow');
  }

  const tid = encodeTid((micros << 10n) | BigInt(safeClock));
  if (!isValidTid(tid)) throw new Error('Generated invalid TID');
  return tid;
}
