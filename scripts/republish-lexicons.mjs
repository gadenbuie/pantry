#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  LEXICON_COLLECTION,
  LexiconPublishError,
  buildLexiconSchemaRecords,
  formatTxtRecord,
  publishLexicons
} from './publish-lexicons.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;

/** Public defaults for the Pantry lexicon authority account. */
export const PANTRY_AUTHORITY = Object.freeze({
  pdsUrl: 'https://inkcap.us-east.host.bsky.network',
  identifier: 'grrrck.xyz',
  did: 'did:plc:72jpccg3u3vbohc67rqrplei'
});

export const REPUBLISH_HELP = `Pantry Lexicon republisher

Use this after changing one of the four Pantry Lexicon JSON files under
lexicons/xyz/grrrck/pantry/. It validates the schemas, shows what will be
published, and writes them to the Pantry authority account's PDS as
com.atproto.lexicon.schema records (one record per NSID).

Quick start (run from the repository root):
  npm run republish-lexicons                  # safe dry run; no password or network
  npm run republish-lexicons -- --publish     # live publish; asks for an app password
  npm run republish-lexicons -- --help        # show this help page

Options:
  --help, -h       Show this help page and exit.
  --dry-run        Validate and print the publication plan without signing in or
                   writing anything (this is the default).
  --publish        Sign in and create/update the four schema records. If
                   PANTRY_PUBLISH_PASSWORD is not set, you will be prompted for
                   an app password without it being echoed.
  --did <did>      Override the expected publisher DID for this run.

Pantry authority defaults:
  Account:   ${PANTRY_AUTHORITY.identifier}
  DID:       ${PANTRY_AUTHORITY.did}
  PDS:       ${PANTRY_AUTHORITY.pdsUrl}
  DNS TXT:   _lexicon.pantry.grrrck.xyz  TXT  "did=${PANTRY_AUTHORITY.did}"

What happens when you run it:
  1. Validates the lexicon files under lexicons/xyz/grrrck/pantry/.
  2. Builds the four com.atproto.lexicon.schema records keyed by NSID.
  3. Dry run: prints every NSID and the DNS TXT record to retain, then stops.
     --publish: signs in to the PDS and creates/updates the four records, showing
     each record URI as it is published.

Environment overrides (optional):
  PANTRY_PUBLISH_PDS_URL      PDS origin, default ${PANTRY_AUTHORITY.pdsUrl}
  PANTRY_PUBLISH_IDENTIFIER   Account handle or DID, default ${PANTRY_AUTHORITY.identifier}
  PANTRY_LEXICON_DID          Expected publisher DID, default ${PANTRY_AUTHORITY.did}
  PANTRY_PUBLISH_PASSWORD     App password for non-interactive runs; if unset,
                              --publish prompts for it with hidden input.

Safety notes:
  - Dry run is the default; publishing only happens with explicit --publish.
  - Use a Bluesky app password (never your main password). Secrets are never
    printed or written to the repository.
  - Re-running is idempotent (it updates the same four record keys), but
    published Lexicon identifiers are public and effectively permanent: make
    compatible changes only, or use new NSIDs for breaking changes.
  - Publishing does not change DNS. Keep the _lexicon.pantry.grrrck.xyz TXT record
    pointing at the authority DID above.

Collection: ${LEXICON_COLLECTION}
`;

export function parseRepublishArgs(argv = []) {
  const options = {
    mode: 'dry-run',
    explicitDryRun: false,
    explicitPublish: false,
    help: false,
    did: undefined
  };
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
  if (options.did !== undefined && !DID_PATTERN.test(options.did)) {
    throw new LexiconPublishError(`Invalid --did value: ${JSON.stringify(options.did)}`, { kind: 'usage' });
  }
  return options;
}

/**
 * Prompt for a password on a TTY without echoing characters. Injection of
 * input/output streams keeps this testable without a terminal.
 */
export function promptHidden(promptText, input = process.stdin, output = process.stdout) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!input.isTTY || typeof input.setRawMode !== 'function') {
      rejectPromise(
        new Error(
          'Cannot prompt for an app password without a terminal. Set PANTRY_PUBLISH_PASSWORD for non-interactive use.'
        )
      );
      return;
    }
    let value = '';
    const cleanup = () => {
      input.removeListener('data', onData);
      try {
        input.setRawMode(false);
      } catch {
        // Restoring terminal mode is best-effort.
      }
      input.pause();
    };
    const finish = (error, result) => {
      cleanup();
      output.write('\n');
      if (error) rejectPromise(error);
      else resolvePromise(result);
    };
    const onData = (chunk) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const char of text) {
        if (char === '\r' || char === '\n') {
          finish(null, value);
          return;
        }
        if (char === '\u0003') {
          finish(new Error('Cancelled.'), '');
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };
    output.write(promptText);
    try {
      input.setRawMode(true);
    } catch {
      // Continue if raw mode is unavailable; input still stays hidden.
    }
    input.resume();
    if (typeof input.setEncoding === 'function') input.setEncoding('utf8');
    input.on('data', onData);
  });
}

function effectiveSettings(options, env) {
  const pdsUrl = (env.PANTRY_PUBLISH_PDS_URL || PANTRY_AUTHORITY.pdsUrl).trim();
  const identifier = (env.PANTRY_PUBLISH_IDENTIFIER || PANTRY_AUTHORITY.identifier).trim();
  const expectedDid = (options.did ?? env.PANTRY_LEXICON_DID ?? PANTRY_AUTHORITY.did).trim();
  if (!DID_PATTERN.test(expectedDid)) {
    throw new LexiconPublishError(`Invalid expected publisher DID: ${JSON.stringify(expectedDid)}`, {
      kind: 'config',
      code: 'InvalidDid'
    });
  }
  return { pdsUrl, identifier, expectedDid };
}

function collectPublishPassword(env, prompt) {
  const fromEnv = typeof env.PANTRY_PUBLISH_PASSWORD === 'string' ? env.PANTRY_PUBLISH_PASSWORD : '';
  if (fromEnv.trim()) return Promise.resolve(fromEnv);
  return prompt(`App password for ${env.PANTRY_PUBLISH_IDENTIFIER || PANTRY_AUTHORITY.identifier} (hidden): `);
}

export async function runRepublishCli(
  argv = process.argv.slice(2),
  {
    env = process.env,
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = globalThis.fetch,
    promptPassword = (promptText) => promptHidden(promptText, stdin, stdout)
  } = {}
) {
  let options;
  try {
    options = parseRepublishArgs(argv);
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    stderr.write('Run "npm run republish-lexicons -- --help" for usage.\n');
    return 2;
  }
  if (options.help) {
    stdout.write(REPUBLISH_HELP);
    return 0;
  }

  let settings;
  let records;
  let txt;
  try {
    settings = effectiveSettings(options, env);
    txt = formatTxtRecord(settings.expectedDid);
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  stdout.write('Pantry Lexicon republisher\n');
  stdout.write(`Authority: ${settings.identifier} (${settings.expectedDid})\n`);
  stdout.write(`PDS:       ${settings.pdsUrl}\n`);
  stdout.write(`Mode:      ${options.mode === 'publish' ? 'LIVE PUBLISH (--publish)' : 'dry run (no network)'}\n\n`);

  stdout.write('[1/5] Validating Pantry lexicon files...\n');
  try {
    records = buildLexiconSchemaRecords();
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  stdout.write(`      ✓ ${records.length} lexicons are valid.\n\n`);

  stdout.write(`[2/5] Preparing ${LEXICON_COLLECTION} records keyed by NSID...\n`);
  for (const item of records) stdout.write(`      • ${item.nsid}\n`);
  stdout.write('\n');

  if (options.mode === 'dry-run') {
    stdout.write('[3/5] Preparing the DNS TXT record reminder...\n');
    stdout.write(`      Name:  ${txt.name}\n`);
    stdout.write(`      Type:  TXT\n`);
    stdout.write(`      Value: ${txt.value}\n\n`);
    stdout.write('[4/5] Publish step skipped (dry run).\n\n');
    stdout.write('[5/5] Done — nothing was published.\n\n');
    stdout.write('Dry run made no network request and no DNS change.\n');
    stdout.write('To publish for real, run:\n');
    stdout.write('  npm run republish-lexicons -- --publish\n');
    return 0;
  }

  let password;
  try {
    const envForPrompt = { ...env, PANTRY_PUBLISH_IDENTIFIER: settings.identifier };
    password = await collectPublishPassword(envForPrompt, promptPassword);
    if (!password) throw new Error('An app password is required to publish.');
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  stdout.write(`[3/5] Signing in to ${settings.pdsUrl} as ${settings.identifier}...\n`);
  try {
    let count = 0;
    const result = await publishLexicons({
      records,
      pdsUrl: settings.pdsUrl,
      identifier: settings.identifier,
      password,
      expectedDid: settings.expectedDid,
      fetchImpl,
      onPublished: ({ nsid, uri }) => {
        count += 1;
        if (count === 1) stdout.write(`[4/5] Publishing ${records.length} schema records...\n`);
        stdout.write(`      ✓ ${nsid} -> ${uri}\n`);
      }
    });
    stdout.write(`\n[5/5] Done — ${result.published.length} Pantry lexicon schema records published as ${result.did}.\n\n`);
    stdout.write('Keep this Cloudflare DNS TXT record pointing at that DID:\n');
    stdout.write(`  ${txt.name}  TXT  "${txt.value}"\n`);
    stdout.write(`Verify with: dig +short TXT ${txt.name}\n`);
    return 0;
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  const code = await runRepublishCli();
  if (code !== 0) process.exitCode = code;
}
