import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import {
  PANTRY_AUTHORITY,
  REPUBLISH_HELP,
  parseRepublishArgs,
  promptHidden
} from '../scripts/republish-lexicons.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = resolve(REPO_ROOT, 'scripts/republish-lexicons.mjs');
const DID = 'did:plc:72jpccg3u3vbohc67rqrplei';
const EXPECTED_NSIDS = [
  'xyz.grrrck.pantry.item',
  'xyz.grrrck.pantry.movement',
  'xyz.grrrck.pantry.shoppingPick',
  'xyz.grrrck.pantry.space'
];

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of [
    'PANTRY_PUBLISH_PDS_URL',
    'PANTRY_PUBLISH_IDENTIFIER',
    'PANTRY_PUBLISH_PASSWORD',
    'PANTRY_LEXICON_DID'
  ]) {
    delete env[name];
  }
  return { ...env, ...extra };
}

async function runScript(args: string[], env: NodeJS.ProcessEnv = cleanEnv()) {
  try {
    const result = await execFileAsync(process.execPath, [SCRIPT, ...args], { env });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

interface FakePdsCall {
  path: string;
  authorization: string | null;
  body: Record<string, unknown> | null;
}

async function startFakePds() {
  const calls: FakePdsCall[] = [];
  const stored = new Map<string, Record<string, unknown>>();
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: Record<string, unknown> | null = null;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
    calls.push({ path: req.url ?? '', authorization: req.headers.authorization ?? null, body });
    res.setHeader('content-type', 'application/json');

    if (req.url === '/xrpc/com.atproto.server.createSession' && req.method === 'POST') {
      res.end(
        JSON.stringify({
          did: DID,
          handle: 'grrrck.xyz',
          accessJwt: 'secret-access-token',
          refreshJwt: 'secret-refresh-token'
        })
      );
      return;
    }
    if (req.url === '/xrpc/com.atproto.repo.putRecord' && req.method === 'POST') {
      const collection = body?.collection;
      const rkey = body?.rkey;
      const record = body?.record;
      if (
        typeof collection !== 'string' ||
        typeof rkey !== 'string' ||
        typeof record !== 'object' ||
        record === null ||
        Array.isArray(record)
      ) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'InvalidRequest', message: 'bad putRecord' }));
        return;
      }
      stored.set(`${collection}/${rkey}`, record as Record<string, unknown>);
      res.end(
        JSON.stringify({
          uri: `at://${String(body?.repo)}/${collection}/${rkey}`,
          cid: 'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        })
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'NotFound', message: 'not found' }));
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    stored,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  };
}

test('republish helper defaults match the Pantry authority and package.json exposes the npm script', () => {
  assert.deepEqual(PANTRY_AUTHORITY, {
    pdsUrl: 'https://inkcap.us-east.host.bsky.network',
    identifier: 'grrrck.xyz',
    did: DID
  });
  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.['republish-lexicons'], 'node scripts/republish-lexicons.mjs');
  assert.match(REPUBLISH_HELP, /npm run republish-lexicons/);
  assert.match(REPUBLISH_HELP, /dry run is the default/i);
  assert.match(REPUBLISH_HELP, /app password/i);
});

test('republish --help prints defaults, workflow, safety notes, and DNS TXT', async () => {
  const result = await execFileAsync('npm', ['run', '--silent', 'republish-lexicons', '--', '--help'], {
    cwd: REPO_ROOT,
    env: cleanEnv()
  });
  const out = result.stdout;
  assert.match(out, /Pantry Lexicon republisher/);
  assert.match(out, /npm run republish-lexicons/);
  assert.match(out, /npm run republish-lexicons -- --publish/);
  assert.match(out, /--help/);
  assert.match(out, /grrrck\.xyz/);
  assert.ok(out.includes(DID));
  assert.ok(out.includes('https://inkcap.us-east.host.bsky.network'));
  assert.ok(out.includes('_lexicon.pantry.grrrck.xyz'));
  assert.ok(out.includes(`"did=${DID}"`));
  assert.match(out, /hidden/i);
  assert.match(out, /never\s+printed/i);
});

test('default dry run explains each step, prints all lexicons + TXT, and makes no network call', async () => {
  const fake = await startFakePds();
  try {
    const env = cleanEnv({
      PANTRY_PUBLISH_PDS_URL: fake.url,
      PANTRY_PUBLISH_PASSWORD: 'should-not-be-used'
    });
    const result = await runScript([], env);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /dry run \(no network\)/);
    assert.match(result.stdout, /\[1\/5\] Validating/);
    assert.match(result.stdout, /\[2\/5\] Preparing/);
    assert.match(result.stdout, /\[3\/5\] Preparing the DNS TXT/);
    assert.match(result.stdout, /\[4\/5\] Publish step skipped/);
    assert.match(result.stdout, /\[5\/5\] Done/);
    for (const nsid of EXPECTED_NSIDS) assert.ok(result.stdout.includes(nsid), nsid);
    assert.ok(result.stdout.includes('_lexicon.pantry.grrrck.xyz'));
    assert.ok(result.stdout.includes(`did=${DID}`));
    assert.match(result.stdout, /no network request/i);
    assert.equal(fake.calls.length, 0, 'dry run must not contact the PDS');
    assert.equal(result.stdout.includes('should-not-be-used'), false);
  } finally {
    await fake.close();
  }
});

test('default dry run prints the configured authority defaults with no env overrides', async () => {
  const result = await runScript([], cleanEnv());
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Authority: grrrck\.xyz \(did:plc:72jpccg3u3vbohc67rqrplei\)/);
  assert.match(result.stdout, /PDS:\s+https:\/\/inkcap\.us-east\.host\.bsky\.network/);
  assert.ok(result.stdout.includes(`Value: did=${DID}`));
});

test('--publish with env password publishes idempotently with progress and no secret output', async () => {
  const fake = await startFakePds();
  try {
    const env = cleanEnv({
      PANTRY_PUBLISH_PDS_URL: fake.url,
      PANTRY_PUBLISH_PASSWORD: 'app-password-secret-value'
    });
    const first = await runScript(['--publish'], env);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /LIVE PUBLISH \(--publish\)/);
    assert.match(first.stdout, /\[3\/5\] Signing in/);
    assert.match(first.stdout, /\[4\/5\] Publishing 4 schema records/);
    assert.match(first.stdout, /\[5\/5\] Done — 4 Pantry lexicon schema records published/);
    assert.equal(fake.stored.size, 4);
    const puts = fake.calls.filter((call) => call.path === '/xrpc/com.atproto.repo.putRecord');
    assert.equal(puts.length, 4);
    assert.deepEqual(puts.map((call) => call.body?.rkey).sort(), [...EXPECTED_NSIDS].sort());
    for (const call of puts) {
      assert.equal(call.authorization, 'Bearer secret-access-token');
      assert.equal(call.body?.collection, 'com.atproto.lexicon.schema');
      const record = call.body?.record as Record<string, unknown>;
      assert.equal(record.$type, 'com.atproto.lexicon.schema');
      assert.equal(record.lexicon, 1);
      assert.equal(record.id, call.body?.rkey);
    }
    assert.ok(first.stdout.includes(`_lexicon.pantry.grrrck.xyz  TXT  "did=${DID}"`));
    assert.equal(first.stdout.includes('app-password-secret-value'), false);
    assert.equal(first.stdout.includes('secret-access-token'), false);
    assert.equal(first.stderr.includes('app-password-secret-value'), false);

    const second = await runScript(['--publish'], env);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(fake.calls.filter((call) => call.path === '/xrpc/com.atproto.repo.putRecord').length, 8);
    assert.equal(fake.stored.size, 4);
  } finally {
    await fake.close();
  }
});

test('--publish without password refuses in a non-interactive shell before any network call', async () => {
  const fake = await startFakePds();
  try {
    const result = await runScript(
      ['--publish'],
      cleanEnv({ PANTRY_PUBLISH_PDS_URL: fake.url })
    );
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Cannot prompt for an app password without a terminal/);
    assert.match(result.stderr, /PANTRY_PUBLISH_PASSWORD/);
    assert.equal(fake.calls.length, 0);
  } finally {
    await fake.close();
  }
});

test('republish args reject unknown flags, conflicting modes, and invalid DIDs', () => {
  assert.throws(() => parseRepublishArgs(['--bogus']), /Unknown argument/);
  assert.throws(() => parseRepublishArgs(['--dry-run', '--publish']), /not both/);
  assert.throws(() => parseRepublishArgs(['--did']), /requires a DID value/);
  assert.throws(() => parseRepublishArgs(['--did', 'not-a-did']), /Invalid --did/);
  assert.equal(parseRepublishArgs(['--publish']).mode, 'publish');
  assert.equal(parseRepublishArgs([]).mode, 'dry-run');
});

test('promptHidden reads a secret without echoing it and restores terminal mode', async () => {
  const input = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode(mode: boolean): void;
    rawModes: boolean[];
  };
  input.isTTY = true;
  input.rawModes = [];
  input.setRawMode = (mode: boolean) => {
    input.rawModes.push(mode);
  };
  const output = new PassThrough();
  let rendered = '';
  output.on('data', (chunk) => {
    rendered += String(chunk);
  });
  const pending = promptHidden('Password (hidden): ', input, output);
  input.write('abc');
  input.write('\u007f');
  input.write('d\r');
  const value = await pending;
  assert.equal(value, 'abd');
  assert.deepEqual(input.rawModes, [true, false]);
  assert.match(rendered, /Password \(hidden\): /);
  assert.equal(rendered.includes('abd'), false, 'typed secret must not be echoed');
  assert.equal(rendered.endsWith('\n'), true);
});

test('promptHidden cancels on Ctrl+C and rejects without a TTY', async () => {
  const input = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode(mode: boolean): void;
  };
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough();
  const pending = promptHidden('Password: ', input, output);
  input.write('\u0003');
  await assert.rejects(pending, /Cancelled/);

  const nonTty = new PassThrough() as PassThrough & { isTTY?: boolean };
  await assert.rejects(
    () => promptHidden('Password: ', nonTty, new PassThrough()),
    /without a terminal/
  );
});
