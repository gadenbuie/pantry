import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { resolve } from 'node:path';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = resolve(REPO_ROOT, 'scripts/publish-lexicons.mjs');
const EXPECTED_NSIDS = [
  'xyz.grrrck.pantry.item',
  'xyz.grrrck.pantry.movement',
  'xyz.grrrck.pantry.shoppingPick',
  'xyz.grrrck.pantry.space'
];
const DID = 'did:plc:operatordid1234567890abcd';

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
          handle: 'pantry-authority.test',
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

test('publish-lexicons --help documents dry-run, publish guard, credentials, and DNS TXT', async () => {
  const result = await runScript(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /dry-run by default/i);
  assert.match(result.stdout, /--publish/);
  assert.match(result.stdout, /PANTRY_PUBLISH_PDS_URL/);
  assert.match(result.stdout, /PANTRY_PUBLISH_IDENTIFIER/);
  assert.match(result.stdout, /PANTRY_PUBLISH_PASSWORD/);
  assert.match(result.stdout, /_lexicon\.pantry\.grrrck\.xyz/);
  assert.match(result.stdout, /did=/);
});

test('dry-run prints all four lexicons and DNS TXT format without any network call', async () => {
  const fake = await startFakePds();
  try {
    const result = await runScript(
      ['--dry-run', '--did', DID],
      cleanEnv({ PANTRY_PUBLISH_PDS_URL: fake.url, PANTRY_PUBLISH_IDENTIFIER: 'operator.test', PANTRY_PUBLISH_PASSWORD: 'should-not-be-used' })
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /DRY RUN/);
    for (const nsid of EXPECTED_NSIDS) {
      assert.ok(result.stdout.includes(nsid), `dry run should print ${nsid}`);
    }
    assert.match(result.stdout, /com\.atproto\.lexicon\.schema/);
    assert.match(result.stdout, /_lexicon\.pantry\.grrrck\.xyz/);
    assert.ok(result.stdout.includes(`did=${DID}`));
    assert.ok(result.stdout.includes(`_lexicon.pantry.grrrck.xyz TXT "did=${DID}"`));
    assert.match(result.stdout, /No records were published and no DNS record was changed/);
    assert.equal(fake.calls.length, 0, 'dry run must not touch the PDS');
    assert.equal(result.stdout.includes('should-not-be-used'), false, 'dry run must not print credentials');
  } finally {
    await fake.close();
  }
});

test('dry-run without a DID prints the TXT record template', async () => {
  const result = await runScript(['--dry-run']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /_lexicon\.pantry\.grrrck\.xyz/);
  assert.match(result.stdout, /did=<authority-account-did>/);
  assert.match(result.stdout, /Pass --did <did>/);
});

test('live publish refuses without explicit --publish or credentials and writes nothing', async () => {
  const fake = await startFakePds();
  try {
    const noPublish = await runScript(
      [],
      cleanEnv({ PANTRY_PUBLISH_PDS_URL: fake.url, PANTRY_PUBLISH_IDENTIFIER: 'operator.test', PANTRY_PUBLISH_PASSWORD: 'secret' })
    );
    assert.equal(noPublish.code, 0);
    assert.match(noPublish.stdout, /DRY RUN/);
    assert.equal(fake.calls.length, 0);

    const missingEnv = await runScript(['--publish'], cleanEnv({ PANTRY_PUBLISH_PDS_URL: fake.url }));
    assert.notEqual(missingEnv.code, 0);
    assert.match(missingEnv.stderr, /PANTRY_PUBLISH_IDENTIFIER/);
    assert.match(missingEnv.stderr, /PANTRY_PUBLISH_PASSWORD/);
    assert.match(missingEnv.stderr, /No live action was taken/);
    assert.equal(fake.calls.length, 0, 'missing credentials must prevent any PDS request');
  } finally {
    await fake.close();
  }
});

test('publish writes all four schema records with NSID keys and the correct payload, idempotently', async () => {
  const fake = await startFakePds();
  try {
    const env = cleanEnv({
      PANTRY_PUBLISH_PDS_URL: fake.url,
      PANTRY_PUBLISH_IDENTIFIER: 'pantry-authority.test',
      PANTRY_PUBLISH_PASSWORD: 'app-password-secret-value'
    });
    const first = await runScript(['--publish', '--did', DID], env);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(fake.stored.size, 4);
    assert.equal(fake.calls[0]?.path, '/xrpc/com.atproto.server.createSession');
    assert.deepEqual(fake.calls[0]?.body, {
      identifier: 'pantry-authority.test',
      password: 'app-password-secret-value'
    });

    const putCalls = fake.calls.filter((call) => call.path === '/xrpc/com.atproto.repo.putRecord');
    assert.equal(putCalls.length, 4);
    const keys = putCalls.map((call) => call.body?.rkey).sort();
    assert.deepEqual(keys, [...EXPECTED_NSIDS].sort());
    for (const call of putCalls) {
      assert.equal(call.authorization, 'Bearer secret-access-token');
      assert.equal(call.body?.repo, DID);
      assert.equal(call.body?.collection, 'com.atproto.lexicon.schema');
      const record = call.body?.record as Record<string, unknown>;
      assert.equal(record.$type, 'com.atproto.lexicon.schema');
      assert.equal(record.lexicon, 1);
      assert.equal(record.id, call.body?.rkey);
      assert.equal(typeof record.defs, 'object');
      assert.ok(record.defs && !Array.isArray(record.defs));
    }
    assert.ok(first.stdout.includes(`Value: did=${DID}`));
    assert.ok(first.stdout.includes('_lexicon.pantry.grrrck.xyz'));
    assert.equal(first.stdout.includes('app-password-secret-value'), false, 'password must never be printed');
    assert.equal(first.stdout.includes('secret-access-token'), false, 'access token must never be printed');
    assert.equal(first.stderr.includes('app-password-secret-value'), false);
    assert.equal(first.stderr.includes('secret-access-token'), false);

    const second = await runScript(['--publish'], env);
    assert.equal(second.code, 0, second.stderr);
    const secondPuts = fake.calls
      .filter((call) => call.path === '/xrpc/com.atproto.repo.putRecord')
      .slice(4);
    assert.equal(secondPuts.length, 4, 'rerun updates the same four record keys');
    assert.deepEqual(secondPuts.map((call) => call.body?.rkey).sort(), [...EXPECTED_NSIDS].sort());
    assert.equal(fake.stored.size, 4, 'idempotent rerun does not create extra records');
  } finally {
    await fake.close();
  }
});

test('publish aborts before writing when signed-in DID does not match expected DID', async () => {
  const fake = await startFakePds();
  try {
    const result = await runScript(
      ['--publish', '--did', 'did:plc:someoneelse1234567890abcd'],
      cleanEnv({
        PANTRY_PUBLISH_PDS_URL: fake.url,
        PANTRY_PUBLISH_IDENTIFIER: 'pantry-authority.test',
        PANTRY_PUBLISH_PASSWORD: 'secret'
      })
    );
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /does not match expected publisher DID/);
    assert.equal(fake.calls.filter((call) => call.path === '/xrpc/com.atproto.repo.putRecord').length, 0);
  } finally {
    await fake.close();
  }
});

test('publish rejects invalid args and invalid PDS URLs without network calls', async () => {
  const badArg = await runScript(['--bogus']);
  assert.equal(badArg.code, 2);
  assert.match(badArg.stderr, /Unknown argument/);

  const both = await runScript(['--dry-run', '--publish']);
  assert.equal(both.code, 2);
  assert.match(both.stderr, /not both/);

  const badDid = await runScript(['--dry-run', '--did', 'not-a-did']);
  assert.equal(badDid.code, 2);
  assert.match(badDid.stderr, /Invalid --did value/);

  const badPds = await runScript(
    ['--publish'],
    cleanEnv({
      PANTRY_PUBLISH_PDS_URL: 'ftp://example.test',
      PANTRY_PUBLISH_IDENTIFIER: 'operator.test',
      PANTRY_PUBLISH_PASSWORD: 'secret'
    })
  );
  assert.equal(badPds.code, 2);
  assert.match(badPds.stderr, /must use http or https/);
});
