#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PANTRY_NSIDS, PANTRY_RECORD_COLLECTIONS } from '../src/lib/shared/records.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_LEXICON_ROOT = resolve(SCRIPT_DIR, '..', 'lexicons');
// Authority segments are lowercase reverse-DNS labels; the final name segment
// allows the camelCase used by record lexicons such as `shoppingPick`.
const NSID_PATTERN = /^(?:[a-z][a-z0-9-]*\.)+[a-zA-Z][a-zA-Z0-9]*$/;
const RECORD_KEY_TYPES = new Set(['any', 'tid', 'nsid']);
const LITERAL_KEY_PATTERN = /^literal:[A-Za-z0-9._:~-]{1,512}$/;
const EXPECTED_NSIDS = Object.values(PANTRY_NSIDS);
const EXPECTED_SPACE_COLLECTIONS = [
  PANTRY_RECORD_COLLECTIONS.item,
  PANTRY_RECORD_COLLECTIONS.movement,
  PANTRY_RECORD_COLLECTIONS.shoppingPick
];

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRecordKeyType(value) {
  return typeof value === 'string' && (RECORD_KEY_TYPES.has(value) || LITERAL_KEY_PATTERN.test(value));
}

function validateKeyType(value, path, errors) {
  if (!isRecordKeyType(value)) {
    errors.push(`${path}: invalid lexicon key type ${JSON.stringify(value)}`);
  }
}

function validateSchema(schema, path, errors) {
  if (!isPlainObject(schema)) {
    errors.push(`${path}: schema must be an object`);
    return;
  }
  const type = schema.type;
  const allowedTypes = new Set(['string', 'boolean', 'integer', 'number', 'object']);
  if (!allowedTypes.has(type)) {
    errors.push(`${path}: unsupported or missing schema type ${JSON.stringify(type)}`);
    return;
  }

  if (schema.description !== undefined && typeof schema.description !== 'string') {
    errors.push(`${path}.description: must be a string`);
  }

  if (type === 'string') {
    if (schema.knownValues !== undefined) {
      if (!Array.isArray(schema.knownValues) || schema.knownValues.length === 0) {
        errors.push(`${path}.knownValues: must be a non-empty array`);
      } else {
        const seen = new Set();
        for (const value of schema.knownValues) {
          if (typeof value !== 'string') {
            errors.push(`${path}.knownValues: values must be strings`);
          } else if (seen.has(value)) {
            errors.push(`${path}.knownValues: duplicate value ${JSON.stringify(value)}`);
          }
          seen.add(value);
        }
        if (schema.default !== undefined && !schema.knownValues.includes(schema.default)) {
          errors.push(`${path}.default: must be one of knownValues`);
        }
      }
    }
  }

  if (type === 'integer' || type === 'number') {
    if (type === 'integer' && schema.minimum !== undefined && !Number.isInteger(schema.minimum)) {
      errors.push(`${path}.minimum: must be an integer`);
    }
    if (schema.minimum !== undefined && typeof schema.minimum !== 'number') {
      errors.push(`${path}.minimum: must be a number`);
    }
  }

  if (type === 'object') {
    if (!isPlainObject(schema.properties)) {
      errors.push(`${path}.properties: object properties must be an object`);
      return;
    }
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required)) {
        errors.push(`${path}.required: must be an array`);
      } else {
        const seen = new Set();
        for (const field of schema.required) {
          if (typeof field !== 'string') {
            errors.push(`${path}.required: fields must be strings`);
          } else if (seen.has(field)) {
            errors.push(`${path}.required: duplicate field ${JSON.stringify(field)}`);
          } else if (!(field in schema.properties)) {
            errors.push(`${path}.required: unknown property ${JSON.stringify(field)}`);
          }
          seen.add(field);
        }
      }
    }
    for (const [field, propSchema] of Object.entries(schema.properties)) {
      validateSchema(propSchema, `${path}.properties.${field}`, errors);
    }
  }
}

/**
 * Validate one parsed lexicon document against its path and available records.
 * Returns a list of human-readable errors (empty when valid).
 */
export function validateLexiconDocument(doc, filePath, options = {}) {
  const errors = [];
  const { lexiconRoot, availableRecordNsids } = options;

  if (!isPlainObject(doc)) {
    return [`${filePath}: lexicon root must be a JSON object`];
  }
  if (doc.lexicon !== 1) {
    errors.push(`${filePath}: "lexicon" must be 1`);
  }
  if (typeof doc.id !== 'string' || !NSID_PATTERN.test(doc.id)) {
    errors.push(`${filePath}: "id" must be a valid NSID`);
  } else if (lexiconRoot) {
    const rel = relative(lexiconRoot, filePath).split(sep).join('/');
    const expectedRel = `${doc.id.split('.').join('/')}.json`;
    if (rel !== expectedRel) {
      errors.push(`${filePath}: path does not match lexicon id ${doc.id} (expected ${expectedRel})`);
    }
  }

  if (!isPlainObject(doc.defs)) {
    errors.push(`${filePath}: "defs" must be an object`);
    return errors;
  }
  const main = doc.defs.main;
  if (!isPlainObject(main)) {
    errors.push(`${filePath}: "defs.main" must be an object`);
    return errors;
  }

  if (main.type === 'space') {
    if (typeof main.title !== 'string' || !main.title.trim()) {
      errors.push(`${filePath}: space main requires a non-empty "title"`);
    }
    if (typeof main.description !== 'string' || !main.description.trim()) {
      errors.push(`${filePath}: space main requires a non-empty "description"`);
    }
    validateKeyType(main.key, `${filePath}: space main.key`, errors);
    if (!Array.isArray(main.collections) || main.collections.length === 0) {
      errors.push(`${filePath}: space main requires a non-empty "collections" array`);
    } else {
      const seen = new Set();
      for (const collection of main.collections) {
        if (typeof collection !== 'string' || !NSID_PATTERN.test(collection)) {
          errors.push(`${filePath}: invalid collection NSID ${JSON.stringify(collection)}`);
          continue;
        }
        if (seen.has(collection)) {
          errors.push(`${filePath}: duplicate collection ${collection}`);
        }
        seen.add(collection);
      }
      if (doc.id === PANTRY_NSIDS.space) {
        if (
          main.key !== 'tid' ||
          main.title !== 'Pantry' ||
          seen.size !== EXPECTED_SPACE_COLLECTIONS.length ||
          EXPECTED_SPACE_COLLECTIONS.some((collection) => !seen.has(collection))
        ) {
          errors.push(
            `${filePath}: space main must use key "tid", title "Pantry", and collections ${EXPECTED_SPACE_COLLECTIONS.join(', ')}`
          );
        }
      }
    }
    if (availableRecordNsids) {
      const collections = Array.isArray(main.collections) ? main.collections : [];
      for (const collection of collections) {
        if (typeof collection === 'string' && !availableRecordNsids.has(collection)) {
          errors.push(`${filePath}: collection ${collection} has no matching record lexicon`);
        }
      }
    }
    return errors;
  }

  if (main.type === 'record') {
    validateKeyType(main.key, `${filePath}: record main.key`, errors);
    if (!isPlainObject(main.record)) {
      errors.push(`${filePath}: record main requires a "record" object schema`);
      return errors;
    }
    if (main.record.type !== 'object') {
      errors.push(`${filePath}: record schema must have type "object"`);
    }
    if (doc.id === PANTRY_NSIDS.item && main.key !== 'any') {
      errors.push(`${filePath}: item lexicon must use key "any"`);
    }
    if (doc.id === PANTRY_NSIDS.movement && main.key !== 'tid') {
      errors.push(`${filePath}: movement lexicon must use key "tid"`);
    }
    if (doc.id === PANTRY_NSIDS.shoppingPick && main.key !== 'any') {
      errors.push(`${filePath}: shoppingPick lexicon must use key "any"`);
    }
    validateSchema(main.record, `${filePath}: defs.main.record`, errors);
    return errors;
  }

  errors.push(`${filePath}: unsupported defs.main.type ${JSON.stringify(main.type)}`);
  return errors;
}

function collectJsonFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir).sort()) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      files.push(...collectJsonFiles(fullPath));
    } else if (entry.endsWith('.json')) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * Load, parse, and cross-validate a directory of Pantry Lexicon JSON files.
 */
export function validateLexiconDirectory(lexiconRoot = DEFAULT_LEXICON_ROOT) {
  const root = resolve(lexiconRoot);
  const errors = [];
  const documents = [];
  const nsids = [];

  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return { ok: false, errors: [`Lexicon directory not found: ${root}`], nsids };
  }

  const files = collectJsonFiles(root);
  if (files.length === 0) errors.push(`No lexicon JSON files found under ${root}`);

  for (const filePath of files) {
    let doc;
    try {
      doc = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (error) {
      errors.push(`${filePath}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    documents.push({ doc, filePath });
  }

  const recordNsids = new Set();
  const seenIds = new Set();
  for (const { doc, filePath } of documents) {
    const id = isPlainObject(doc) && typeof doc.id === 'string' ? doc.id : null;
    if (id) {
      if (seenIds.has(id)) errors.push(`${filePath}: duplicate lexicon id ${id}`);
      seenIds.add(id);
      if (doc.defs?.main?.type === 'record') recordNsids.add(id);
    }
  }

  for (const { doc, filePath } of documents) {
    errors.push(...validateLexiconDocument(doc, filePath, { lexiconRoot: root, availableRecordNsids: recordNsids }));
    if (isPlainObject(doc) && typeof doc.id === 'string') nsids.push(doc.id);
  }

  for (const expected of EXPECTED_NSIDS) {
    if (!seenIds.has(expected)) errors.push(`Missing required Pantry lexicon ${expected}`);
  }
  for (const id of seenIds) {
    if (!EXPECTED_NSIDS.includes(id)) errors.push(`Unexpected lexicon id ${id} (expected only ${EXPECTED_NSIDS.join(', ')})`);
  }

  nsids.sort();
  return { ok: errors.length === 0, errors, nsids };
}

function main() {
  const root = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_LEXICON_ROOT;
  const result = validateLexiconDirectory(root);
  if (!result.ok) {
    console.error('Lexicon validation failed:');
    for (const error of result.errors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Valid Pantry lexicons (${result.nsids.length}): ${result.nsids.join(', ')}`);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main();
}
