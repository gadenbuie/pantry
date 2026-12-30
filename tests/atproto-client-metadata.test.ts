import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  PANTRY_APP_URL,
  PANTRY_CLIENT_ID,
  PANTRY_CLIENT_METADATA,
  PANTRY_CLIENT_METADATA_PATH,
  PANTRY_CLIENT_SCOPE,
  PANTRY_LOGO_URI,
  PANTRY_PUBLIC_ORIGIN,
  PANTRY_REDIRECT_URI,
  PANTRY_SCOPE_ATPROTO,
  PANTRY_SPACE_AUTHORITY,
  PANTRY_SPACE_MANAGE_ACTIONS,
  PANTRY_SPACE_SCOPE,
  buildPantryScope
} from '../src/lib/atproto/config.ts';
import { PANTRY_SPACE_NSID } from '../src/lib/shared/records.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const METADATA_FILE = resolve(REPO_ROOT, 'public/client-metadata.json');

type ClientMetadata = typeof PANTRY_CLIENT_METADATA;

function readMetadata(): ClientMetadata {
  return JSON.parse(readFileSync(METADATA_FILE, 'utf8')) as ClientMetadata;
}

function scopeTokens(scope: string): string[] {
  return scope.split(' ').filter(Boolean);
}

test('static client metadata exists and matches the bundled config object', () => {
  assert.equal(existsSync(METADATA_FILE), true, 'public/client-metadata.json must exist');
  assert.deepEqual(readMetadata(), PANTRY_CLIENT_METADATA);
});

test('client_id is the exact hosted HTTPS metadata URL on the public origin', () => {
  const metadata = readMetadata();
  assert.equal(PANTRY_PUBLIC_ORIGIN, 'https://pantry.grrrck.xyz');
  assert.equal(PANTRY_CLIENT_METADATA_PATH, '/client-metadata.json');
  assert.equal(PANTRY_CLIENT_ID, 'https://pantry.grrrck.xyz/client-metadata.json');
  assert.equal(metadata.client_id, PANTRY_CLIENT_ID);

  const url = new URL(metadata.client_id);
  assert.equal(url.protocol, 'https:');
  assert.equal(url.origin, PANTRY_PUBLIC_ORIGIN);
  assert.equal(url.hostname, 'pantry.grrrck.xyz');
  assert.equal(url.port, '');
  assert.equal(url.username, '');
  assert.equal(url.password, '');
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
  assert.equal(url.pathname, PANTRY_CLIENT_METADATA_PATH);
  assert.equal(url.pathname.endsWith('/'), false);
});

test('client_uri and logo_uri stay on the exact public origin and root app URL', () => {
  const metadata = readMetadata();
  assert.equal(PANTRY_APP_URL, 'https://pantry.grrrck.xyz/');
  assert.equal(metadata.client_uri, PANTRY_APP_URL);

  const clientUri = new URL(metadata.client_uri);
  assert.equal(clientUri.origin, PANTRY_PUBLIC_ORIGIN);
  assert.equal(clientUri.pathname, '/');
  assert.equal(clientUri.search, '');
  assert.equal(clientUri.hash, '');

  assert.equal(metadata.logo_uri, PANTRY_LOGO_URI);
  const logoUri = new URL(metadata.logo_uri);
  assert.equal(logoUri.origin, PANTRY_PUBLIC_ORIGIN);
  assert.equal(logoUri.protocol, 'https:');
  assert.equal(existsSync(resolve(REPO_ROOT, 'public', `.${logoUri.pathname}`)), true);
});

test('web public-client OAuth fields match atproto DPoP requirements', () => {
  const metadata = readMetadata();
  assert.equal(metadata.client_name, 'Pantry');
  assert.deepEqual(metadata.grant_types, ['authorization_code', 'refresh_token']);
  assert.deepEqual(metadata.response_types, ['code']);
  assert.equal(metadata.token_endpoint_auth_method, 'none');
  assert.equal(metadata.application_type, 'web');
  assert.equal(metadata.dpop_bound_access_tokens, true);
  assert.deepEqual(Object.keys(metadata).sort(), [
    'application_type',
    'client_id',
    'client_name',
    'client_uri',
    'dpop_bound_access_tokens',
    'grant_types',
    'logo_uri',
    'redirect_uris',
    'response_types',
    'scope',
    'token_endpoint_auth_method'
  ]);
  assert.equal('client_secret' in metadata, false);
  assert.equal('token_endpoint_auth_signing_alg' in metadata, false);
});

test('redirect_uris contains only the exact public root URL', () => {
  const metadata = readMetadata();
  assert.equal(PANTRY_REDIRECT_URI, 'https://pantry.grrrck.xyz/');
  assert.deepEqual(metadata.redirect_uris, [PANTRY_REDIRECT_URI]);
  assert.equal(metadata.redirect_uris.length, 1);

  const redirect = new URL(metadata.redirect_uris[0]);
  assert.equal(redirect.protocol, 'https:');
  assert.equal(redirect.origin, PANTRY_PUBLIC_ORIGIN);
  assert.equal(redirect.origin, new URL(metadata.client_id).origin);
  assert.equal(redirect.pathname, '/');
  assert.equal(redirect.port, '');
  assert.equal(redirect.search, '');
  assert.equal(redirect.hash, '');
});

test('metadata scope includes atproto and only the Pantry Space scope with authority manage actions', () => {
  const metadata = readMetadata();
  const expected =
    'atproto space:xyz.grrrck.pantry.space?authority=*&manage=create&manage=update&manage=delete';
  assert.equal(PANTRY_CLIENT_SCOPE, expected);
  assert.equal(metadata.scope, expected);
  assert.deepEqual(scopeTokens(metadata.scope), [
    'atproto',
    'space:xyz.grrrck.pantry.space?authority=*&manage=create&manage=update&manage=delete'
  ]);

  const tokens = scopeTokens(metadata.scope);
  assert.equal(tokens.includes(PANTRY_SCOPE_ATPROTO), true);
  const spaceTokens = tokens.filter((token) => token.startsWith('space:'));
  assert.equal(spaceTokens.length, 1);
  const spaceQuery = spaceTokens[0].slice('space:'.length).split('?');
  assert.equal(spaceQuery[0], PANTRY_SPACE_NSID);
  assert.equal(spaceQuery.length, 2);
  const params = new URLSearchParams(spaceQuery[1]);
  assert.deepEqual([...params.keys()], [
    'authority',
    ...PANTRY_SPACE_MANAGE_ACTIONS.map(() => 'manage')
  ]);
  assert.equal(params.get('authority'), PANTRY_SPACE_AUTHORITY);
  assert.deepEqual(params.getAll('manage'), [...PANTRY_SPACE_MANAGE_ACTIONS]);
  assert.deepEqual(params.getAll('manage'), ['create', 'update', 'delete']);
});

test('no non-Pantry or non-atproto scopes are requested', () => {
  const tokens = scopeTokens(readMetadata().scope);
  for (const token of tokens) {
    if (token === 'atproto') continue;
    assert.equal(token.startsWith('space:'), true, `unexpected scope ${token}`);
    const target: string = token.slice('space:'.length).split('?')[0];
    assert.equal(target, 'xyz.grrrck.pantry.space');
    assert.equal(target.includes('*'), false);
    assert.equal(/^(repo|rpc|blob|transition|account|identity|include):/.test(token), false);
  }
});

test('scope builder returns only the declared Pantry scope', () => {
  assert.equal(
    PANTRY_SPACE_SCOPE,
    'space:xyz.grrrck.pantry.space?authority=*&manage=create&manage=update&manage=delete'
  );
  assert.equal(
    buildPantryScope(),
    'atproto space:xyz.grrrck.pantry.space?authority=*&manage=create&manage=update&manage=delete'
  );
  assert.equal(buildPantryScope(), PANTRY_CLIENT_SCOPE);
  assert.equal(buildPantryScope(), readMetadata().scope);
  assert.equal(buildPantryScope.length, 0, 'builder accepts no caller-supplied scope input');
  for (const token of scopeTokens(buildPantryScope())) {
    assert.equal(token === PANTRY_SCOPE_ATPROTO || token.startsWith('space:xyz.grrrck.pantry.space?'), true);
  }
});
