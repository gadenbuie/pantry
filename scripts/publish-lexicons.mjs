#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@atproto/lex';
import { validateLexiconDirectory } from './validate-lexicons.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LEXICON_ROOT = resolve(SCRIPT_DIR, '..', 'lexicons');
export const LEXICON_COLLECTION = 'com.atproto.lexicon.schema';
export const LEXICON_AUTHORITY_DOMAIN = 'pantry.grrrck.xyz';
export const LEXICON_TXT_NAME = `_lexicon.${LEXICON_AUTHORITY_DOMAIN}`;
export const LEXICON_TXT_PREFIX = 'did=';
export const PUBLISH_ENV = Object.freeze({
  pdsUrl: 'PANTRY_PUBLISH_PDS_URL',
  identifier: 'PANTRY_PUBLISH_IDENTIFIER',
  password: 'PANTRY_PUBLISH_PASSWORD',
  expectedDid: 'PANTRY_LEXICON_DID'
});
const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;

export const HELP_TEXT = `Publish the Pantry AT Protocol Lexicon schemas (dry-run by default).

Usage:
  node scripts/publish-lexicons.mjs [--dry-run] [--did <did>]
  node scripts/publish-lexicons.mjs --publish [--did <did>]
  node scripts/publish-lexicons.mjs --help

The lexicons under lexicons/xyz/grrrck/pantry/ are validated and published as
com.atproto.lexicon.schema records with each NSID as the record key. The
authority domain is ${LEXICON_AUTHORITY_DOMAIN}; its DNS TXT record must be:
  ${LEXICON_TXT_NAME}  TXT  "${LEXICON_TXT_PREFIX}<authority-did>"

Dry run (default, and with --dry-run):
  Validates the four Pantry lexicons, prints every NSID and the DNS TXT record
  to create, and makes no network request. Pass --did <did> (or set
  ${PUBLISH_ENV.expectedDid}) to print the exact TXT value.

Live publish (requires explicit --publish and operator-provided credentials):
  Set these environment variables before running; never commit or print them:
    ${PUBLISH_ENV.pdsUrl}      PDS origin, for example https://bsky.social
    ${PUBLISH_ENV.identifier}  Authority account handle or DID
    ${PUBLISH_ENV.password}    Authority account app password

  Optional: --did <did> or ${PUBLISH_ENV.expectedDid} asserts that the signed-in
  account matches the expected publisher DID before any record is written.

  Publishing writes/updates the four records in the authority account's own
  repository. It is idempotent (re-running updates the same record keys), but
  published Lexicon identifiers are effectively permanent: use compatible
  evolution or new NSIDs for breaking changes. This script never changes DNS.
`;

export class LexiconPublishError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'LexiconPublishError';
    this.kind = options.kind ?? 'error';
    this.status = options.status;
    this.code = options.code;
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function assertDid(value, label = 'DID') {
  if (typeof value !== 'string' || !DID_PATTERN.test(value)) {
    throw new LexiconPublishError(`Invalid ${label}: ${JSON.stringify(value)}`, {
      kind: 'config',
      code: 'InvalidDid'
    });
  }
  return value;
}

/**
 * Validate the lexicon directory and return sorted schema records ready to
 * put under com.atproto.lexicon.schema with the NSID as the record key.
 */
export function buildLexiconSchemaRecords(lexiconRoot = DEFAULT_LEXICON_ROOT) {
  const validation = validateLexiconDirectory(lexiconRoot);
  if (!validation.ok) {
    throw new LexiconPublishError(
      `Lexicon validation failed:\n${validation.errors.map((error) => `- ${error}`).join('\n')}`,
      { kind: 'validation', code: 'InvalidLexicons' }
    );
  }

  const root = resolve(lexiconRoot);
  const documents = collectJsonFiles(root).map((filePath) => {
    const raw = readFileSync(filePath, 'utf8');
    const doc = JSON.parse(raw);
    return { doc, filePath: relative(root, filePath).split(sep).join('/') };
  });

  return documents
    .map(({ doc }) => ({
      nsid: doc.id,
      rkey: doc.id,
      collection: LEXICON_COLLECTION,
      record: {
        $type: LEXICON_COLLECTION,
        ...doc
      }
    }))
    .sort((a, b) => a.nsid.localeCompare(b.nsid));
}

export function formatTxtRecord(did) {
  const value = did ? `${LEXICON_TXT_PREFIX}${assertDid(did, 'publisher DID')}` : `${LEXICON_TXT_PREFIX}<authority-account-did>`;
  return {
    name: LEXICON_TXT_NAME,
    type: 'TXT',
    value,
    line: `${LEXICON_TXT_NAME} TXT "${value}"`
  };
}

export function formatDryRun(records, did) {
  const txt = formatTxtRecord(did);
  const lines = [
    'Pantry Lexicon publication — DRY RUN (no network request)',
    '',
    `Validated Pantry lexicons (${records.length}):`
  ];
  for (const item of records) {
    lines.push(`  - ${item.nsid}  (collection ${item.collection}, rkey ${item.rkey})`);
  }
  lines.push(
    '',
    'Publish these schema records in the authority account repository:',
    `  Collection: ${LEXICON_COLLECTION}`,
    '  Record key: the NSID for each record',
    '  Record: the lexicon JSON document plus $type "com.atproto.lexicon.schema"',
    '',
    'DNS TXT record to add or retain:',
    `  Name:  ${txt.name}`,
    '  Type:  TXT',
    `  Value: ${txt.value}`,
    `  Zone:  ${txt.line}`
  );
  if (!did) {
    lines.push(
      '',
      'Pass --did <did> (or set ' + PUBLISH_ENV.expectedDid + ') to print the exact TXT value.'
    );
  }
  lines.push(
    '',
    'No records were published and no DNS record was changed.',
    'Run with --publish and operator-provided credentials only with explicit operator authorization.'
  );
  return lines.join('\n');
}

export function parsePublishArgs(argv) {
  const options = { mode: 'dry-run', did: undefined, explicitDryRun: false, explicitPublish: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--publish') {
      options.explicitPublish = true;
      options.mode = 'publish';
    } else if (arg === '--dry-run') {
      options.explicitDryRun = true;
    } else if (arg === '--did') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new LexiconPublishError('--did requires a DID value', { kind: 'usage' });
      }
      options.did = value;
      index += 1;
    } else if (arg.startsWith('--did=')) {
      const value = arg.slice('--did='.length);
      if (!value) throw new LexiconPublishError('--did requires a DID value', { kind: 'usage' });
      options.did = value;
    } else {
      throw new LexiconPublishError(`Unknown argument: ${arg}`, { kind: 'usage' });
    }
  }
  if (options.explicitDryRun && options.explicitPublish) {
    throw new LexiconPublishError('Choose either --dry-run or --publish, not both', { kind: 'usage' });
  }
  if (options.did !== undefined) options.did = assertDid(options.did, '--did value');
  return options;
}

function normalizePdsUrl(value) {
  if (!value || !value.trim()) {
    throw new LexiconPublishError(
      `${PUBLISH_ENV.pdsUrl} is required for --publish (for example https://bsky.social)`,
      { kind: 'config', code: 'MissingCredentials' }
    );
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new LexiconPublishError(`${PUBLISH_ENV.pdsUrl} must be a valid http(s) URL`, {
      kind: 'config',
      code: 'InvalidPdsUrl'
    });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new LexiconPublishError(`${PUBLISH_ENV.pdsUrl} must use http or https`, {
      kind: 'config',
      code: 'InvalidPdsUrl'
    });
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new LexiconPublishError(`${PUBLISH_ENV.pdsUrl} must be an origin without path, query, hash, or credentials`, {
      kind: 'config',
      code: 'InvalidPdsUrl'
    });
  }
  return url.origin;
}

export function readPublishConfig(env = process.env, explicitDid) {
  const missing = [PUBLISH_ENV.pdsUrl, PUBLISH_ENV.identifier, PUBLISH_ENV.password].filter((name) => {
    const value = env[name];
    return typeof value !== 'string' || value.trim() === '';
  });
  if (missing.length > 0) {
    throw new LexiconPublishError(
      `--publish requires operator-provided credentials in the environment: missing ${missing.join(', ')}. No live action was taken.`,
      { kind: 'config', code: 'MissingCredentials' }
    );
  }
  const pdsUrl = normalizePdsUrl(env[PUBLISH_ENV.pdsUrl]);
  const expectedDidRaw = explicitDid ?? env[PUBLISH_ENV.expectedDid];
  const expectedDid = expectedDidRaw ? assertDid(expectedDidRaw, 'expected publisher DID') : undefined;
  return {
    pdsUrl,
    identifier: env[PUBLISH_ENV.identifier].trim(),
    password: env[PUBLISH_ENV.password],
    expectedDid
  };
}

async function createSession(pdsUrl, identifier, password, fetchImpl = globalThis.fetch) {
  let response;
  try {
    response = await fetchImpl(`${pdsUrl}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier, password })
    });
  } catch (error) {
    throw new LexiconPublishError(`Could not reach the PDS to sign in: ${error instanceof Error ? error.message : String(error)}`, {
      kind: 'network',
      code: 'PdsUnreachable',
      cause: error
    });
  }
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const code = isPlainObject(body) && typeof body.error === 'string' ? body.error : undefined;
    const message = isPlainObject(body) && typeof body.message === 'string' ? body.message : response.statusText;
    throw new LexiconPublishError(
      `PDS sign-in failed (${response.status}${code ? ` ${code}` : ''}): ${message || 'unknown error'}`,
      { kind: 'auth', code, status: response.status }
    );
  }
  if (
    !isPlainObject(body) ||
    typeof body.did !== 'string' ||
    !DID_PATTERN.test(body.did) ||
    typeof body.accessJwt !== 'string' ||
    body.accessJwt.length === 0
  ) {
    throw new LexiconPublishError('PDS sign-in response did not include a valid DID and access token', {
      kind: 'auth',
      code: 'InvalidSessionResponse',
      status: response.status
    });
  }
  return { did: body.did, accessJwt: body.accessJwt };
}

/**
 * Publish all validated schema records. Uses the official @atproto/lex Client
 * over an authenticated fetch handler; credentials are only sent to pdsUrl and
 * are never logged.
 */
export async function publishLexicons({
  records,
  pdsUrl,
  identifier,
  password,
  expectedDid,
  fetchImpl = globalThis.fetch,
  onPublished
} = {}) {
  const session = await createSession(pdsUrl, identifier, password, fetchImpl);
  if (expectedDid && session.did !== expectedDid) {
    throw new LexiconPublishError(
      `Signed-in account ${session.did} does not match expected publisher DID ${expectedDid}; no records were written`,
      { kind: 'config', code: 'DidMismatch' }
    );
  }

  const agent = {
    did: session.did,
    fetchHandler: async (path, init) => {
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${session.accessJwt}`);
      return fetchImpl(new URL(path, pdsUrl), { ...init, headers });
    }
  };
  const client = new Client(agent);
  const published = [];
  for (const item of records) {
    const response = await client.putRecord(item.record, item.rkey);
    const body = response.body;
    published.push({
      nsid: item.nsid,
      uri: body?.uri ?? `at://${session.did}/${item.collection}/${item.rkey}`,
      cid: body?.cid
    });
    onPublished?.({ nsid: item.nsid, uri: published.at(-1).uri });
  }
  return { did: session.did, published };
}

export async function runCli(argv = process.argv.slice(2), { env = process.env, stdout = process.stdout, stderr = process.stderr, fetchImpl = globalThis.fetch } = {}) {
  let options;
  try {
    options = parsePublishArgs(argv);
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    stderr.write('Run with --help for usage.\n');
    return 2;
  }
  if (options.help) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  let records;
  try {
    records = buildLexiconSchemaRecords();
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  if (options.mode === 'dry-run') {
    let did = options.did;
    if (did === undefined && typeof env[PUBLISH_ENV.expectedDid] === 'string' && env[PUBLISH_ENV.expectedDid].trim()) {
      did = env[PUBLISH_ENV.expectedDid].trim();
    }
    try {
      stdout.write(`${formatDryRun(records, did)}\n`);
      return 0;
    } catch (error) {
      stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }

  let config;
  try {
    config = readPublishConfig(env, options.did);
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  try {
    const result = await publishLexicons({
      records,
      ...config,
      fetchImpl,
      onPublished: ({ nsid, uri }) => stdout.write(`Published ${nsid} -> ${uri}\n`)
    });
    const txt = formatTxtRecord(result.did);
    stdout.write(
      `\nPublished ${result.published.length} Pantry lexicon schema records as ${result.did}.\n` +
        `DNS TXT record to add or retain:\n  Name:  ${txt.name}\n  Type:  TXT\n  Value: ${txt.value}\n` +
        `Verify with: dig +short TXT ${txt.name}\n`
    );
    return 0;
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  const code = await runCli();
  if (code !== 0) process.exitCode = code;
}
