import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  INVITE_KIND,
  INVITE_QUERY_PARAM,
  INVITE_VERSION,
  createInviteLink,
  createPantryInvite,
  decodeInviteToken,
  describeAuthorityError,
  encodeInviteToken,
  findSpaceMember,
  formatInviteLink,
  formatInviteShareText,
  isExistingMember,
  normalizeMemberDid,
  parseInviteLink
} from '../src/lib/atproto/invite.ts';
import { SpaceError, type SpaceMember } from '../src/lib/atproto/space.ts';

const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';
const SKEY = '3j2k4l5m6n7oa';
const SPACE_URI = `at:space/${ALICE}/xyz.grrrck.pantry.space/${SKEY}`;
const APP_URL = 'https://pantry.grrrck.xyz/';

const MEMBERS: SpaceMember[] = [
  { did: ALICE, read: true, write: true },
  { did: BOB, read: true, write: true }
];

function encodePayload(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

test('creates and round-trips a safe invite link carrying the Space URI and authority', () => {
  const invite = createPantryInvite(SPACE_URI);
  assert.deepEqual(invite, {
    version: INVITE_VERSION,
    kind: INVITE_KIND,
    spaceUri: SPACE_URI,
    authority: ALICE,
    spaceType: 'xyz.grrrck.pantry.space',
    skey: SKEY
  });

  const token = encodeInviteToken(SPACE_URI);
  assert.ok(token);
  assert.match(token, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeInviteToken(token), invite);

  const link = createInviteLink(SPACE_URI);
  assert.ok(link);
  assert.ok(link.startsWith(`${APP_URL}?${INVITE_QUERY_PARAM}=`));
  assert.ok(!link.includes('#'), 'invite uses a query param so it never collides with the OAuth fragment');
  assert.ok(!link.includes('%'), 'base64url token needs no awkward percent escaping');
  assert.equal(formatInviteLink(SPACE_URI), link);
  assert.deepEqual(parseInviteLink(link), invite);
  assert.match(formatInviteShareText(invite!, link), /Join my Pantry household/);
  assert.ok(formatInviteShareText(invite!, link).includes(link));
});

test('custom base URLs are supported and validated', () => {
  const baseUrl = 'https://example.test/pantry?x=1#frag';
  const link = createInviteLink(SPACE_URI, { baseUrl });
  assert.ok(link);
  assert.ok(link.startsWith('https://example.test/pantry?pantry-invite='));
  assert.ok(!link.includes('x=1'));
  assert.ok(!link.includes('#'));
  assert.deepEqual(parseInviteLink(link, { baseUrl }), createPantryInvite(SPACE_URI));
  assert.equal(parseInviteLink(link), null, 'default parser rejects a non-Pantry origin');
  assert.equal(createInviteLink(SPACE_URI, { baseUrl: 'javascript:alert(1)' }), null);
  assert.equal(createInviteLink(SPACE_URI, { baseUrl: 'not a url' }), null);
});

test('encode and create reject invalid Space URIs', () => {
  const invalid = [
    '',
    'not-a-space',
    `at:space/${ALICE}/xyz.grrrck.pantry.item/${SKEY}`,
    `at:space/notadid/xyz.grrrck.pantry.space/${SKEY}`,
    `at:space/${ALICE}/xyz.grrrck.pantry.space/not-a-tid`,
    `at:space/${ALICE}/xyz.grrrck.pantry.space/${SKEY}/extra`
  ];
  for (const uri of invalid) {
    assert.equal(createPantryInvite(uri), null, uri);
    assert.equal(encodeInviteToken(uri), null, uri);
    assert.equal(createInviteLink(uri), null, uri);
  }
});

test('decode rejects malformed, tampered, and mismatched tokens', () => {
  const token = encodeInviteToken(SPACE_URI)!;
  for (const bad of ['', 'abc', '!!!!', 'a'.repeat(3000), `${token}=`, token.slice(0, -1)]) {
    assert.equal(decodeInviteToken(bad), null, bad);
  }

  const wrongVersion = encodePayload({
    v: 2,
    kind: INVITE_KIND,
    spaceUri: SPACE_URI,
    authority: ALICE
  });
  const wrongKind = encodePayload({
    v: 1,
    kind: 'other',
    spaceUri: SPACE_URI,
    authority: ALICE
  });
  const wrongAuthority = encodePayload({
    v: 1,
    kind: INVITE_KIND,
    spaceUri: SPACE_URI,
    authority: BOB
  });
  const nonPantrySpace = encodePayload({
    v: 1,
    kind: INVITE_KIND,
    spaceUri: `at:space/${ALICE}/xyz.grrrck.pantry.item/${SKEY}`,
    authority: ALICE
  });
  const arrayPayload = encodePayload([SPACE_URI]);
  for (const bad of [wrongVersion, wrongKind, wrongAuthority, nonPantrySpace, arrayPayload]) {
    assert.equal(decodeInviteToken(bad), null);
  }
});

test('parseInviteLink validates origin, path, parameter, and authority consistency', () => {
  const link = createInviteLink(SPACE_URI)!;
  const url = new URL(link);
  const token = url.searchParams.get(INVITE_QUERY_PARAM)!;

  assert.equal(parseInviteLink(` ${link} `)?.spaceUri, SPACE_URI);
  assert.equal(parseInviteLink(link, { baseUrl: APP_URL })?.authority, ALICE);

  url.searchParams.set('authority', BOB);
  assert.equal(parseInviteLink(url.toString()), null, 'mismatched authority query is rejected');
  url.searchParams.set('authority', ALICE);
  assert.equal(parseInviteLink(url.toString())?.spaceUri, SPACE_URI);

  assert.equal(parseInviteLink(`https://evil.test/?${INVITE_QUERY_PARAM}=${token}`), null);
  assert.equal(parseInviteLink(`https://pantry.grrrck.xyz/other?${INVITE_QUERY_PARAM}=${token}`), null);
  assert.equal(parseInviteLink(`https://pantry.grrrck.xyz/?${INVITE_QUERY_PARAM}=${token.slice(0, -2)}`), null);
  assert.equal(parseInviteLink('https://pantry.grrrck.xyz/'), null);
  assert.equal(parseInviteLink(''), null);
  assert.equal(parseInviteLink(`${link}#frag`), null, 'OAuth callback fragments are not accepted on invite links');
});

test('member DID normalization and membership helpers', () => {
  assert.equal(normalizeMemberDid('  did:plc:abc123  '), 'did:plc:abc123');
  assert.equal(normalizeMemberDid('did:web:pantry.example.com'), 'did:web:pantry.example.com');
  for (const bad of [
    '',
    '   ',
    'alice.bsky.social',
    'did:plc:',
    'did:plc:abc%',
    'did:PLC:abc',
    'did:plc:abc def',
    `did:plc:${'a'.repeat(2048)}`,
    null,
    42,
    {}
  ]) {
    assert.equal(normalizeMemberDid(bad), null, String(bad));
  }
  assert.equal(isExistingMember(MEMBERS, BOB), true);
  assert.equal(isExistingMember(MEMBERS, 'did:plc:carol'), false);
  assert.deepEqual(findSpaceMember(MEMBERS, BOB), MEMBERS[1]);
  assert.equal(findSpaceMember(MEMBERS, 'did:plc:carol'), undefined);
});

test('describeAuthorityError maps offline and Space error kinds to safe user copy', () => {
  const offline = describeAuthorityError(new Error('network'), { online: false });
  assert.equal(offline.kind, 'offline');
  assert.match(offline.message, /offline/i);
  assert.match(offline.message, /local pantry data is unchanged/i);
  assert.equal(offline.retryable, true);

  const cases: Array<[ConstructorParameters<typeof SpaceError>[0]['kind'], string, boolean, RegExp]> = [
    ['auth', 'auth', false, /sign in again/i],
    ['session', 'auth', false, /sign in again/i],
    ['authority', 'authority', false, /only the space authority/i],
    ['config', 'config', false, /setup isn’t ready/i],
    ['conflict', 'conflict', false, /already exists/i],
    ['rate-limit', 'rate-limit', true, /busy/i],
    ['transient', 'transient', true, /couldn’t reach your pds/i],
    ['permanent', 'permanent', false, /rejected/i]
  ];
  for (const [kind, expectedKind, retryable, copy] of cases) {
    const error = new SpaceError({ kind, message: 'rejected by PDS' });
    const view = describeAuthorityError(error, { online: true });
    assert.equal(view.kind, expectedKind, kind);
    assert.equal(view.retryable, retryable, kind);
    assert.match(view.message, copy, kind);
  }

  const unknown = describeAuthorityError(new Error('Unexpected failure'), { online: true });
  assert.equal(unknown.kind, 'unknown');
  assert.equal(unknown.message, 'Unexpected failure');
  assert.equal(describeAuthorityError(null).kind, 'unknown');
});

test('CreateSpaceFlow uses injectable SpaceService boundary to create/invite/approve/remove', () => {
  const source = readFileSync(
    new URL('../src/components/CreateSpaceFlow.svelte', import.meta.url),
    'utf8'
  );
  assert.match(source, /export let spaceService: SpaceService \| null = null/);
  assert.match(source, /export let agent: SpaceAgentLike \| null = null/);
  assert.match(source, /spaceService\.createSpace\(agent, \{\}\)/);
  assert.doesNotMatch(source, /allowedApps/, 'v1 omits allowedApps');
  assert.match(source, /parseSpaceUri/);
  assert.match(source, /createInviteLink/);
  assert.match(source, /non-public/i);
  assert.match(source, /PDS host can read/i);
  assert.match(source, /navigator\.clipboard\.writeText/);
  assert.match(source, /typeof navigator\.share === 'function'/);
  assert.match(source, /readonly/);
  assert.match(source, /spaceService\.listMembers\(agent, uri\)/);
  assert.match(source, /putMembers\(agent, parsedSpace\.uri, \[\{ did, read: true, write: true \}\]\)/);
  assert.match(source, /removeMembers\(agent, parsedSpace\.uri, \[did\]\)/);
  assert.match(source, /Remove this member\?/);
  assert.match(source, /Offline —/);
  assert.match(source, /role="alert"/);
  assert.match(source, /Loading members…/);
  assert.match(source, /Creating private Space…/);
  assert.match(
    source,
    /async function loadMembers\(uri: string\)[\s\S]*?members = \[\];[\s\S]*?confirmRemoveDid = null;/,
    'loadMembers clears stale member rows and inline confirm state before fetching'
  );
  assert.match(source, /currentSpaceUri !== membersLoadedFor[\s\S]*?members = \[\];[\s\S]*?confirmRemoveDid = null;/);
  assert.match(
    source,
    /#if members\.length > 0 && membersLoadedFor === currentSpaceUri && !membersError/,
    'member rows render only for the currently loaded Space URI and not on error'
  );
  assert.match(source, /let spaceNoticeError: string \| null = null;/);
  assert.match(
    source,
    /\{#if spaceNoticeError\}\s*<p class="flow-error" role="alert">\{spaceNoticeError\}<\/p>\s*\{\/if\}/,
    'onSpaceCreated failures are surfaced in the Space view'
  );
  assert.match(
    source,
    /try \{\s*await onSpaceCreated\(created\);\s*\} catch \(error\) \{[\s\S]*?spaceNoticeError = /,
    'onSpaceCreated is caught separately from Space creation'
  );
  assert.doesNotMatch(source, /qrcode|QRCode|html5-qrcode|qr-code/i, 'no QR dependency');
  assert.doesNotMatch(source, /border:\s*1px/, 'borderless design: no fingernail borders');
  const linkInputTag = source.match(/<input[\s\S]*?id="household-invite-link"[\s\S]*?\/>/)?.[0] ?? '';
  assert.match(linkInputTag, /readonly/);
  assert.match(linkInputTag, /on:focus=.*select\(\)/);
  assert.match(source, /\.link-input, \.text-input \{[\s\S]*?font-size: 1rem/);
  const style = source.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';
  for (const className of ['link-input', 'text-input']) {
    const effectivePx = effectiveInputFontSizePx(style, className);
    assert.ok(
      effectivePx !== null && effectivePx >= 16,
      `.${className} effective font-size must be >= 16px (1rem) to avoid iOS focus zoom, got ${effectivePx}px`
    );
  }
  assert.match(source, /appearance: none/);
  assert.match(source, /min-height: 48px/);
});

/** Resolve the effective font-size (px) for an input element with `mono` + className classes. */
function effectiveInputFontSizePx(style: string, className: string): number | null {
  const css = style.replace(/\/\*[\s\S]*?\*\//g, '');
  const matching = new Set([`.${className}`, '.mono', `.${className}.mono`]);
  let effective: number | null = null;
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = rule[1].split(',').map((part) => part.trim());
    if (!selectors.some((selector) => matching.has(selector))) continue;
    const declared = rule[2].match(/(?:^|;)\s*font-size\s*:\s*([^;]+)/);
    if (!declared) continue;
    const value = declared[1].trim();
    if (value.endsWith('rem')) effective = Number.parseFloat(value) * 16;
    else if (value.endsWith('px')) effective = Number.parseFloat(value);
  }
  return effective;
}

test('HouseholdSyncSection and SettingsSheet mount the authority flow behind injectable props', () => {
  const section = readFileSync(
    new URL('../src/components/HouseholdSyncSection.svelte', import.meta.url),
    'utf8'
  );
  const settings = readFileSync(
    new URL('../src/components/SettingsSheet.svelte', import.meta.url),
    'utf8'
  );
  assert.match(section, /export let spaceService: SpaceService \| null = null/);
  assert.match(section, /export let spaceAgent: SpaceAgentLike \| null = null/);
  assert.match(section, /canSetupSpace = Boolean\(spaceService && spaceAgent\)/);
  assert.match(section, /disabled=\{!canSetupSpace\}/);
  assert.match(section, /export let authorityOpen = false/);
  assert.match(
    section,
    /aria-controls=\{canSetupSpace && authorityOpen \? 'household-authority-flow' : undefined\}/,
    'aria-controls only references the flow id while expanded'
  );
  assert.match(section, /id=\{authorityOpen \? 'household-authority-flow' : undefined\}/);
  assert.match(section, /import CreateSpaceFlow/);
  assert.match(section, /<CreateSpaceFlow/);
  assert.match(section, /onClose=\{\(\) => \(authorityOpen = false\)\}/);
  assert.match(section, /Household Space setup isn’t connected on this device yet/);
  assert.match(settings, /export let spaceService: SpaceService \| null = null/);
  assert.match(settings, /export let spaceAgent: SpaceAgentLike \| null = null/);
  assert.match(settings, /\{spaceService\}[\s\S]*?\{spaceAgent\}[\s\S]*?\{spaceUri\}[\s\S]*?\{spaceOnline\}[\s\S]*?\{inviteBaseUrl\}[\s\S]*?\{onSpaceCreated\}[\s\S]*?\{onMembersChanged\}/);
  assert.match(settings, /spaceOnline/);
  assert.match(settings, /inviteBaseUrl/);
});
