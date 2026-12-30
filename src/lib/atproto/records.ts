import { isValidBarcode, normalizeBarcode } from '../pantry.ts';
import { assertRecordKey, isItemKey, isValidRecordKey } from '../shared/keys.ts';
import type { ItemKey } from '../shared/keys.ts';
import {
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID,
  PANTRY_SHOPPING_PICK_NSID
} from '../shared/records.ts';
import type {
  ItemMetadata,
  ItemMetadataRecord,
  MovementSource,
  RecordCoordinates,
  ShoppingPick,
  ShoppingPickRecord,
  StockMovement,
  StockMovementRecord,
  UndoRef
} from '../shared/records.ts';

export { assertRecordKey, isValidRecordKey };

export const MAX_NAME_LENGTH = 160;
export const MAX_BRAND_LENGTH = 100;
export const MAX_SIZE_LENGTH = 80;
export const MAX_IMAGE_LENGTH = 2048;
export const MAX_BATCH_ID_LENGTH = 80;
export const MAX_LOW_THRESHOLD = 999;
/** Largest millisecond timestamp accepted (the JavaScript Date range). */
export const MAX_TIMESTAMP = 8_640_000_000_000_000;

const TID_PATTERN = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;
const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;

/** Lexicon-shaped item metadata record payload (repository coordinates are external). */
export type WireItemRecord = {
  $type: typeof PANTRY_ITEM_NSID;
  itemKey: ItemKey;
  name?: string;
  brand?: string;
  size?: string;
  image?: string;
  barcode?: string;
  lowThreshold?: number;
  nameEdited?: boolean;
  deleted?: boolean;
  updatedAt?: number;
};

/** Lexicon-shaped stock movement record payload (repository coordinates are external). */
export type WireMovementRecord = {
  $type: typeof PANTRY_MOVEMENT_NSID;
  itemKey: ItemKey;
  itemName: string;
  delta: number;
  timestamp: number;
  source: MovementSource;
  batchId?: string;
  undoOf?: UndoRef;
};

/** Lexicon-shaped shopping pick record payload (repository coordinates are external). */
export type WireShoppingPickRecord = {
  $type: typeof PANTRY_SHOPPING_PICK_NSID;
  itemKey: ItemKey;
  selected: boolean;
  timestamp: number;
};

export type WireRecord = WireItemRecord | WireMovementRecord | WireShoppingPickRecord;
export type DomainRecord = ItemMetadataRecord | StockMovementRecord | ShoppingPickRecord;

/** Raised when a wire or domain record is malformed for its Pantry lexicon. */
export class WireRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WireRecordError';
  }
}

/** Validate an atproto TID (13-character sortable base32 record key). */
export function isValidTid(value: unknown): value is string {
  return typeof value === 'string' && TID_PATTERN.test(value);
}

export function assertTid(value: unknown, label = 'TID'): asserts value is string {
  if (!isValidTid(value)) throw new WireRecordError(`Invalid ${label}`);
}

function isValidDid(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false;
  if (value.endsWith(':') || value.endsWith('%')) return false;
  return DID_PATTERN.test(value);
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fieldValue(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecordObject(value)) throw new WireRecordError(`${label} record must be an object`);
  return value;
}

function expectWireObject(
  value: unknown,
  expectedType: string,
  label: string
): Record<string, unknown> {
  const obj = asRecord(value, `${label} wire`);
  if (fieldValue(obj, '$type') !== expectedType) {
    throw new WireRecordError(`${label} wire record must have $type ${expectedType}`);
  }
  return obj;
}

function parseCoordinates(value: unknown, kind: 'item' | 'movement' | 'shoppingPick'): RecordCoordinates {
  if (!isRecordObject(value)) throw new WireRecordError('Record coordinates must be an object');
  const authorDid = fieldValue(value, 'authorDid');
  if (!isValidDid(authorDid)) throw new WireRecordError('Invalid authorDid coordinate');
  const recordKey = fieldValue(value, 'recordKey');
  if (!isValidRecordKey(recordKey)) throw new WireRecordError('Invalid recordKey coordinate');
  if (kind === 'movement' && !isValidTid(recordKey)) {
    throw new WireRecordError('Movement record key must be a TID');
  }
  return { authorDid, recordKey };
}

function requireStringField(obj: Record<string, unknown>, key: string): string {
  const value = fieldValue(obj, key);
  if (value === undefined) throw new WireRecordError(`Missing required field ${key}`);
  if (typeof value !== 'string') throw new WireRecordError(`${key} must be a string`);
  return value;
}

function optionalStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = fieldValue(obj, key);
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new WireRecordError(`${key} must be a string`);
  return value;
}

function requireBooleanField(obj: Record<string, unknown>, key: string): boolean {
  const value = fieldValue(obj, key);
  if (value === undefined) throw new WireRecordError(`Missing required field ${key}`);
  if (typeof value !== 'boolean') throw new WireRecordError(`${key} must be a boolean`);
  return value;
}

function optionalBooleanField(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = fieldValue(obj, key);
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new WireRecordError(`${key} must be a boolean`);
  return value;
}

function requireIntegerField(obj: Record<string, unknown>, key: string): number {
  const value = fieldValue(obj, key);
  if (value === undefined) throw new WireRecordError(`Missing required field ${key}`);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WireRecordError(`${key} must be a finite integer`);
  }
  return Math.round(value);
}

function optionalIntegerField(obj: Record<string, unknown>, key: string): number | undefined {
  const value = fieldValue(obj, key);
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WireRecordError(`${key} must be a finite integer`);
  }
  return Math.round(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sanitizeText(value: string, maxLength: number): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim();
}

function sanitizeImage(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_IMAGE_LENGTH) return '';
  if (!/^https?:\/\/[^\s\u0000-\u001f\u007f-\u009f]+$/.test(trimmed)) return '';
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? trimmed : '';
  } catch {
    return '';
  }
}

function sanitizeBarcode(value: string): string | undefined {
  const normalized = normalizeBarcode(value);
  return normalized && isValidBarcode(normalized) ? normalized : undefined;
}

function requireItemKeyField(obj: Record<string, unknown>, key = 'itemKey'): ItemKey {
  const value = requireStringField(obj, key);
  if (!isItemKey(value)) throw new WireRecordError(`${key} must be a valid item key`);
  return value;
}

function isMovementSource(value: string): value is MovementSource {
  return value === 'scan' || value === 'manual' || value === 'undo';
}

function parseUndoRef(value: unknown): UndoRef {
  if (!isRecordObject(value)) throw new WireRecordError('undoOf must be an object');
  const authorDid = requireStringField(value, 'authorDid');
  if (!isValidDid(authorDid)) throw new WireRecordError('undoOf.authorDid must be a valid DID');
  const recordKey = requireStringField(value, 'recordKey');
  if (!isValidRecordKey(recordKey)) throw new WireRecordError('undoOf.recordKey must be a valid record key');
  return { authorDid, recordKey };
}

type ParsedItemFields = Omit<ItemMetadata, 'deleted'> & { deleted?: boolean };

function parseItemFields(obj: Record<string, unknown>): ParsedItemFields {
  const itemKey = requireItemKeyField(obj);
  const name = sanitizeText(optionalStringField(obj, 'name') ?? '', MAX_NAME_LENGTH);
  const brand = sanitizeText(optionalStringField(obj, 'brand') ?? '', MAX_BRAND_LENGTH);
  const size = sanitizeText(optionalStringField(obj, 'size') ?? '', MAX_SIZE_LENGTH);
  const image = sanitizeImage(optionalStringField(obj, 'image') ?? '');
  const barcodeRaw = optionalStringField(obj, 'barcode');
  const barcode = barcodeRaw !== undefined ? sanitizeBarcode(barcodeRaw) : undefined;
  const lowThreshold = clamp(optionalIntegerField(obj, 'lowThreshold') ?? 0, 0, MAX_LOW_THRESHOLD);
  const nameEdited = optionalBooleanField(obj, 'nameEdited') ?? false;
  const deleted = optionalBooleanField(obj, 'deleted');
  const updatedAt = clamp(optionalIntegerField(obj, 'updatedAt') ?? 0, 0, MAX_TIMESTAMP);

  return {
    itemKey,
    name,
    brand,
    size,
    image,
    ...(barcode !== undefined ? { barcode } : {}),
    lowThreshold,
    nameEdited,
    ...(deleted !== undefined ? { deleted } : {}),
    updatedAt
  };
}

type ParsedMovementFields = Omit<StockMovement, 'batchId' | 'undoOf'> & {
  batchId?: string;
  undoOf?: UndoRef;
};

function parseMovementFields(obj: Record<string, unknown>): ParsedMovementFields {
  const itemKey = requireItemKeyField(obj);
  const itemName = sanitizeText(requireStringField(obj, 'itemName'), MAX_NAME_LENGTH);
  const delta = clamp(
    requireIntegerField(obj, 'delta'),
    -Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER
  );
  const timestamp = clamp(requireIntegerField(obj, 'timestamp'), 0, MAX_TIMESTAMP);
  const sourceRaw = requireStringField(obj, 'source');
  if (!isMovementSource(sourceRaw)) {
    throw new WireRecordError('source must be one of scan, manual, undo');
  }

  const batchIdRaw = optionalStringField(obj, 'batchId');
  let batchId: string | undefined;
  if (batchIdRaw !== undefined) {
    const cleaned = sanitizeText(batchIdRaw, MAX_BATCH_ID_LENGTH);
    if (cleaned) batchId = cleaned;
  }

  const undoOfRaw = fieldValue(obj, 'undoOf');
  const undoOf = undoOfRaw !== undefined ? parseUndoRef(undoOfRaw) : undefined;

  return {
    itemKey,
    itemName,
    delta,
    timestamp,
    source: sourceRaw,
    ...(batchId !== undefined ? { batchId } : {}),
    ...(undoOf !== undefined ? { undoOf } : {})
  };
}

function parseShoppingPickFields(obj: Record<string, unknown>): ShoppingPick {
  const itemKey = requireItemKeyField(obj);
  const selected = requireBooleanField(obj, 'selected');
  const timestamp = clamp(requireIntegerField(obj, 'timestamp'), 0, MAX_TIMESTAMP);
  return { itemKey, selected, timestamp };
}

export function itemMetadataToWire(record: ItemMetadata): WireItemRecord {
  const fields = parseItemFields(asRecord(record, 'item'));
  return {
    $type: PANTRY_ITEM_NSID,
    itemKey: fields.itemKey,
    name: fields.name,
    brand: fields.brand,
    size: fields.size,
    image: fields.image,
    ...(fields.barcode !== undefined ? { barcode: fields.barcode } : {}),
    lowThreshold: fields.lowThreshold,
    nameEdited: fields.nameEdited,
    ...(fields.deleted !== undefined ? { deleted: fields.deleted } : {}),
    updatedAt: fields.updatedAt
  };
}

export function wireToItemMetadata(wire: unknown, coordinates: RecordCoordinates): ItemMetadataRecord {
  const obj = expectWireObject(wire, PANTRY_ITEM_NSID, 'item');
  const coords = parseCoordinates(coordinates, 'item');
  return { ...parseItemFields(obj), ...coords };
}

export function tryWireToItemMetadata(
  wire: unknown,
  coordinates: RecordCoordinates
): ItemMetadataRecord | null {
  try {
    return wireToItemMetadata(wire, coordinates);
  } catch (error) {
    if (error instanceof WireRecordError) return null;
    throw error;
  }
}

export function movementToWire(record: StockMovement): WireMovementRecord {
  const fields = parseMovementFields(asRecord(record, 'movement'));
  return {
    $type: PANTRY_MOVEMENT_NSID,
    itemKey: fields.itemKey,
    itemName: fields.itemName,
    delta: fields.delta,
    timestamp: fields.timestamp,
    source: fields.source,
    ...(fields.batchId !== undefined ? { batchId: fields.batchId } : {}),
    ...(fields.undoOf !== undefined ? { undoOf: fields.undoOf } : {})
  };
}

export function wireToMovement(wire: unknown, coordinates: RecordCoordinates): StockMovementRecord {
  const obj = expectWireObject(wire, PANTRY_MOVEMENT_NSID, 'movement');
  const coords = parseCoordinates(coordinates, 'movement');
  return { ...parseMovementFields(obj), ...coords };
}

export function tryWireToMovement(
  wire: unknown,
  coordinates: RecordCoordinates
): StockMovementRecord | null {
  try {
    return wireToMovement(wire, coordinates);
  } catch (error) {
    if (error instanceof WireRecordError) return null;
    throw error;
  }
}

export function shoppingPickToWire(record: ShoppingPick): WireShoppingPickRecord {
  const fields = parseShoppingPickFields(asRecord(record, 'shoppingPick'));
  return {
    $type: PANTRY_SHOPPING_PICK_NSID,
    itemKey: fields.itemKey,
    selected: fields.selected,
    timestamp: fields.timestamp
  };
}

export function wireToShoppingPick(wire: unknown, coordinates: RecordCoordinates): ShoppingPickRecord {
  const obj = expectWireObject(wire, PANTRY_SHOPPING_PICK_NSID, 'shoppingPick');
  const coords = parseCoordinates(coordinates, 'shoppingPick');
  return { ...parseShoppingPickFields(obj), ...coords };
}

export function tryWireToShoppingPick(
  wire: unknown,
  coordinates: RecordCoordinates
): ShoppingPickRecord | null {
  try {
    return wireToShoppingPick(wire, coordinates);
  } catch (error) {
    if (error instanceof WireRecordError) return null;
    throw error;
  }
}

export function domainToWire(record: ItemMetadata): WireItemRecord;
export function domainToWire(record: StockMovement): WireMovementRecord;
export function domainToWire(record: ShoppingPick): WireShoppingPickRecord;
export function domainToWire(record: ItemMetadata | StockMovement | ShoppingPick): WireRecord {
  const obj = asRecord(record, 'domain');
  if (fieldValue(obj, 'delta') !== undefined || fieldValue(obj, 'source') !== undefined) {
    return movementToWire(record as StockMovement);
  }
  if (fieldValue(obj, 'selected') !== undefined) {
    return shoppingPickToWire(record as ShoppingPick);
  }
  return itemMetadataToWire(record as ItemMetadata);
}

export function wireToDomain(
  wire: WireItemRecord,
  coordinates: RecordCoordinates
): ItemMetadataRecord;
export function wireToDomain(
  wire: WireMovementRecord,
  coordinates: RecordCoordinates
): StockMovementRecord;
export function wireToDomain(
  wire: WireShoppingPickRecord,
  coordinates: RecordCoordinates
): ShoppingPickRecord;
export function wireToDomain(wire: unknown, coordinates: RecordCoordinates): DomainRecord;
export function wireToDomain(wire: unknown, coordinates: RecordCoordinates): DomainRecord {
  const obj = asRecord(wire, 'wire');
  const type = fieldValue(obj, '$type');
  if (type === PANTRY_ITEM_NSID) return wireToItemMetadata(wire, coordinates);
  if (type === PANTRY_MOVEMENT_NSID) return wireToMovement(wire, coordinates);
  if (type === PANTRY_SHOPPING_PICK_NSID) return wireToShoppingPick(wire, coordinates);
  throw new WireRecordError(`Unsupported wire record $type: ${String(type ?? 'missing')}`);
}

export function tryWireToDomain(
  wire: WireItemRecord,
  coordinates: RecordCoordinates
): ItemMetadataRecord | null;
export function tryWireToDomain(
  wire: WireMovementRecord,
  coordinates: RecordCoordinates
): StockMovementRecord | null;
export function tryWireToDomain(
  wire: WireShoppingPickRecord,
  coordinates: RecordCoordinates
): ShoppingPickRecord | null;
export function tryWireToDomain(
  wire: unknown,
  coordinates: RecordCoordinates
): DomainRecord | null;
export function tryWireToDomain(
  wire: unknown,
  coordinates: RecordCoordinates
): DomainRecord | null {
  try {
    return wireToDomain(wire, coordinates);
  } catch (error) {
    if (error instanceof WireRecordError) return null;
    throw error;
  }
}
