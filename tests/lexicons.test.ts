import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import {
  PANTRY_NSIDS,
  PANTRY_RECORD_COLLECTIONS,
  PANTRY_ITEM_NSID,
  PANTRY_MOVEMENT_NSID,
  PANTRY_SHOPPING_PICK_NSID,
  PANTRY_SPACE_NSID
} from '../src/lib/shared/records.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const LEXICON_ROOT = resolve(REPO_ROOT, 'lexicons');
const VALIDATOR = resolve(REPO_ROOT, 'scripts/validate-lexicons.mjs');

const EXPECTED_NSIDS = [
  'xyz.grrrck.pantry.item',
  'xyz.grrrck.pantry.movement',
  'xyz.grrrck.pantry.shoppingPick',
  'xyz.grrrck.pantry.space'
];

const ITEM_FIELDS = [
  'itemKey',
  'name',
  'brand',
  'size',
  'image',
  'barcode',
  'lowThreshold',
  'nameEdited',
  'deleted',
  'updatedAt'
];
const MOVEMENT_FIELDS = ['itemKey', 'itemName', 'delta', 'timestamp', 'source', 'batchId', 'undoOf'];
const SHOPPING_PICK_FIELDS = ['itemKey', 'selected', 'timestamp'];

type LexiconDoc = {
  lexicon: number;
  id: string;
  defs: {
    main: {
      type: string;
      key: string;
      title?: string;
      description?: string;
      collections?: string[];
      record?: {
        type: string;
        required?: string[];
        properties: Record<string, any>;
      };
    };
  };
};

function lexiconPath(nsid: string): string {
  return `${nsid.split('.').join('/')}.json`;
}

function readLexicon(nsid: string): LexiconDoc {
  return JSON.parse(readFileSync(resolve(LEXICON_ROOT, lexiconPath(nsid)), 'utf8')) as LexiconDoc;
}

function listJsonFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) files.push(...listJsonFiles(fullPath));
    else if (entry.endsWith('.json')) files.push(fullPath);
  }
  return files;
}

function runValidator(root?: string) {
  const args = [VALIDATOR, ...(root ? [root] : [])];
  return spawnSync(process.execPath, args, { cwd: REPO_ROOT, encoding: 'utf8' });
}

function withLexiconFixture(
  mutate: (tempRoot: string, copyPath: (nsid: string) => string) => void,
  check: (result: ReturnType<typeof runValidator>) => void
) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pantry-lexicons-'));
  try {
    cpSync(LEXICON_ROOT, tempRoot, { recursive: true });
    const copyPath = (nsid: string) => join(tempRoot, lexiconPath(nsid));
    mutate(tempRoot, copyPath);
    check(runValidator(tempRoot));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

test('Pantry lexicon files exist at their NSID paths and parse as lexicon 1', () => {
  const files = listJsonFiles(LEXICON_ROOT)
    .map((file) => relative(LEXICON_ROOT, file).split(sep).join('/'))
    .sort();
  assert.deepEqual(files, EXPECTED_NSIDS.map(lexiconPath).sort());

  for (const nsid of EXPECTED_NSIDS) {
    const doc = readLexicon(nsid);
    assert.equal(doc.lexicon, 1, `${nsid} lexicon version`);
    assert.equal(doc.id, nsid, `${nsid} id matches path`);
    assert.ok(doc.defs?.main, `${nsid} has defs.main`);
    assert.equal(lexiconPath(doc.id), relative(LEXICON_ROOT, resolve(LEXICON_ROOT, lexiconPath(nsid))).split(sep).join('/'));
  }
});

test('lexicon NSIDs and space collections match shared record constants', () => {
  assert.deepEqual([...EXPECTED_NSIDS].sort(), Object.values(PANTRY_NSIDS).sort());

  const space = readLexicon(PANTRY_SPACE_NSID);
  const main = space.defs.main;
  assert.equal(main.type, 'space');
  assert.equal(main.key, 'tid');
  assert.equal(main.title, 'Pantry');
  assert.ok(typeof main.description === 'string' && main.description.length > 0);
  assert.deepEqual(main.collections, [
    PANTRY_RECORD_COLLECTIONS.item,
    PANTRY_RECORD_COLLECTIONS.movement,
    PANTRY_RECORD_COLLECTIONS.shoppingPick
  ]);
  assert.deepEqual(Object.values(PANTRY_RECORD_COLLECTIONS).sort(), [...main.collections].sort());
  const collections = main.collections as string[];
  assert.equal(collections.includes(PANTRY_SPACE_NSID), false, 'space type is not its own collection');
  assert.equal(
    (Object.values(PANTRY_RECORD_COLLECTIONS) as string[]).includes(PANTRY_SPACE_NSID),
    false
  );
});

test('item lexicon aligns with shared item metadata and keeps evolving fields optional', () => {
  const item = readLexicon(PANTRY_ITEM_NSID).defs.main;
  assert.equal(item.type, 'record');
  assert.equal(item.key, 'any');
  const record = item.record!;
  assert.equal(record.type, 'object');
  assert.deepEqual(Object.keys(record.properties).sort(), [...ITEM_FIELDS].sort());
  assert.deepEqual(record.required, ['itemKey']);
  for (const field of ITEM_FIELDS.filter((name) => name !== 'itemKey')) {
    assert.equal(record.required?.includes(field), false, `${field} stays optional for schema evolution`);
  }

  assert.equal(record.properties.itemKey.type, 'string');
  for (const field of ['name', 'brand', 'size', 'image', 'barcode']) {
    assert.equal(record.properties[field].type, 'string', `${field} type`);
  }
  assert.equal(record.properties.lowThreshold.type, 'integer');
  assert.equal(record.properties.lowThreshold.minimum, 0);
  assert.equal(record.properties.nameEdited.type, 'boolean');
  assert.equal(record.properties.deleted.type, 'boolean');
  assert.equal(record.properties.updatedAt.type, 'integer');
  assert.equal(record.properties.updatedAt.minimum, 0);
});

test('movement lexicon aligns with shared movement fields and allowed sources', () => {
  const movement = readLexicon(PANTRY_MOVEMENT_NSID).defs.main;
  assert.equal(movement.type, 'record');
  assert.equal(movement.key, 'tid');
  const record = movement.record!;
  assert.equal(record.type, 'object');
  assert.deepEqual(Object.keys(record.properties).sort(), [...MOVEMENT_FIELDS].sort());
  assert.deepEqual(record.required, ['itemKey', 'itemName', 'delta', 'timestamp', 'source']);
  for (const optionalField of ['batchId', 'undoOf']) {
    assert.equal(record.required?.includes(optionalField), false, `${optionalField} stays optional`);
  }

  assert.equal(record.properties.itemKey.type, 'string');
  assert.equal(record.properties.itemName.type, 'string');
  assert.equal(record.properties.delta.type, 'integer');
  assert.equal(record.properties.timestamp.type, 'integer');
  assert.equal(record.properties.timestamp.minimum, 0);
  assert.equal(record.properties.source.type, 'string');
  assert.deepEqual(record.properties.source.knownValues, ['scan', 'manual', 'undo']);
  assert.equal(record.properties.batchId.type, 'string');

  const undoOf = record.properties.undoOf;
  assert.equal(undoOf.type, 'object');
  assert.deepEqual(Object.keys(undoOf.properties).sort(), ['authorDid', 'recordKey']);
  assert.deepEqual(undoOf.required, ['authorDid', 'recordKey']);
  assert.equal(undoOf.properties.authorDid.type, 'string');
  assert.equal(undoOf.properties.recordKey.type, 'string');
});

test('shoppingPick lexicon aligns with shared explicit pick records', () => {
  const pick = readLexicon(PANTRY_SHOPPING_PICK_NSID).defs.main;
  assert.equal(pick.type, 'record');
  assert.equal(pick.key, 'any');
  const record = pick.record!;
  assert.equal(record.type, 'object');
  assert.deepEqual(Object.keys(record.properties).sort(), [...SHOPPING_PICK_FIELDS].sort());
  assert.deepEqual(record.required, ['itemKey', 'selected', 'timestamp']);
  assert.equal(record.properties.itemKey.type, 'string');
  assert.equal(record.properties.selected.type, 'boolean');
  assert.equal(record.properties.timestamp.type, 'integer');
  assert.equal(record.properties.timestamp.minimum, 0);
});

test('validate-lexicons script exits 0 and prints the valid NSID list', () => {
  const result = runValidator();
  assert.equal(result.status, 0, result.stderr);
  for (const nsid of EXPECTED_NSIDS) {
    assert.match(result.stdout, new RegExp(nsid.replaceAll('.', '\\.')));
  }
  assert.match(result.stdout, /Valid Pantry lexicons \(4\):/);
});

test('validate-lexicons rejects malformed JSON, bad ids, schema errors, and broken references', () => {
  withLexiconFixture(
    (_root, copyPath) => writeFileSync(copyPath(PANTRY_ITEM_NSID), '{ "lexicon": 1, '),
    (result) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /invalid JSON/);
    }
  );

  withLexiconFixture(
    (_root, copyPath) => {
      const doc = JSON.parse(readFileSync(copyPath(PANTRY_ITEM_NSID), 'utf8'));
      doc.id = 'xyz.grrrck.pantry.other';
      writeFileSync(copyPath(PANTRY_ITEM_NSID), JSON.stringify(doc));
    },
    (result) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /path does not match lexicon id/);
      assert.match(result.stderr, /Missing required Pantry lexicon xyz\.grrrck\.pantry\.item/);
    }
  );

  withLexiconFixture(
    (_root, copyPath) => {
      const doc = JSON.parse(readFileSync(copyPath(PANTRY_SPACE_NSID), 'utf8'));
      doc.lexicon = 2;
      writeFileSync(copyPath(PANTRY_SPACE_NSID), JSON.stringify(doc));
    },
    (result) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /"lexicon" must be 1/);
    }
  );

  withLexiconFixture(
    (_root, copyPath) => {
      const doc = JSON.parse(readFileSync(copyPath(PANTRY_ITEM_NSID), 'utf8'));
      doc.defs.main.record.required.push('notAField');
      writeFileSync(copyPath(PANTRY_ITEM_NSID), JSON.stringify(doc));
    },
    (result) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /required: unknown property "notAField"/);
    }
  );

  withLexiconFixture(
    (_root, copyPath) => {
      const doc = JSON.parse(readFileSync(copyPath(PANTRY_MOVEMENT_NSID), 'utf8'));
      doc.defs.main.record.properties.delta.type = 'bogus';
      doc.defs.main.record.properties.source.knownValues = [];
      writeFileSync(copyPath(PANTRY_MOVEMENT_NSID), JSON.stringify(doc));
    },
    (result) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /unsupported or missing schema type "bogus"/);
      assert.match(result.stderr, /knownValues: must be a non-empty array/);
    }
  );

  withLexiconFixture(
    (_root, copyPath) => {
      const doc = JSON.parse(readFileSync(copyPath(PANTRY_SPACE_NSID), 'utf8'));
      doc.defs.main.collections = ['xyz.grrrck.pantry.item', 'xyz.grrrck.pantry.missing'];
      writeFileSync(copyPath(PANTRY_SPACE_NSID), JSON.stringify(doc));
    },
    (result) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /collection xyz\.grrrck\.pantry\.missing has no matching record lexicon/);
      assert.match(result.stderr, /space main must use key "tid", title "Pantry", and collections/);
    }
  );

  withLexiconFixture(
    (_root, copyPath) => {
      const doc = JSON.parse(readFileSync(copyPath(PANTRY_MOVEMENT_NSID), 'utf8'));
      doc.defs.main.key = 'any';
      writeFileSync(copyPath(PANTRY_MOVEMENT_NSID), JSON.stringify(doc));
    },
    (result) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /movement lexicon must use key "tid"/);
    }
  );

  withLexiconFixture(
    (_root, copyPath) => {
      const doc = JSON.parse(readFileSync(copyPath(PANTRY_SHOPPING_PICK_NSID), 'utf8'));
      doc.defs.main.record.required.push('itemKey');
      writeFileSync(copyPath(PANTRY_SHOPPING_PICK_NSID), JSON.stringify(doc));
    },
    (result) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /required: duplicate field "itemKey"/);
    }
  );

  withLexiconFixture(
    (root) => rmSync(join(root, lexiconPath(PANTRY_SHOPPING_PICK_NSID))),
    (result) => {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Missing required Pantry lexicon xyz\.grrrck\.pantry\.shoppingPick/);
    }
  );
});
