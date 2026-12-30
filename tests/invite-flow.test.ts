import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  INVITE_KIND,
  INVITE_QUERY_PARAM,
  INVITE_VERSION,
  checkJoinApprovalMembership,
  createInviteLink,
  createPantryInvite,
  decodeInviteToken,
  describeAuthorityError,
  encodeInviteToken,
  findSpaceMember,
  ISOLATED_CONTAINER_WARNING,
  PENDING_INVITE_SESSION_KEY,
  describeAppContainer,
  describeJoinApprovalStatus,
  describeJoinCheckError,
  describeJoinSignInError,
  formatInviteLink,
  formatInviteShareText,
  formatJoinShareBackText,
  isExistingMember,
  isJoinApprovalResult,
  normalizeMemberDid,
  parseInviteLink,
  parseInviteLocation,
  resolveJoinAuth,
  shouldRecallPendingInvite,
  stripInviteParamFromUrl
} from '../src/lib/atproto/invite.ts';
import { AuthError, type AuthSessionProfile, type AuthSessionService } from '../src/lib/atproto/oauth.ts';
import { createLaunchAuthInit } from '../src/lib/atproto/init.ts';
import { PANTRY_PUBLIC_ORIGIN } from '../src/lib/atproto/config.ts';
import {
  closeSettingsUiState,
  consumeJoinInviteUiState,
  createStartupInviteUiState,
  launchStartupInvite,
  openSettingsUiState,
  openStartupInviteUiState,
  planStartupInvite,
  setJoinOpenUiState
} from '../src/lib/appStartup.ts';
import { SpaceError, type SpaceAgentLike, type SpaceMember, type SpaceWriter } from '../src/lib/atproto/space.ts';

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

test('CreateSpaceFlow always hands created Space to parent and blocks close while creating', () => {
  const source = readFileSync(
    new URL('../src/components/CreateSpaceFlow.svelte', import.meta.url),
    'utf8'
  );
  const handleCreate =
    source.match(/async function handleCreate\(\): Promise<void> \{[\s\S]*?\n  \}/)?.[0] ?? '';
  assert.ok(handleCreate, 'handleCreate body found');
  assert.match(handleCreate, /const created = await spaceService\.createSpace\(agent, \{\}\);/);
  assert.doesNotMatch(
    handleCreate,
    /if \(destroyed\) return;/,
    'unmounting during createSpace must not drop the created Space'
  );
  assert.match(
    handleCreate,
    /if \(onSpaceCreated\) \{[\s\S]*?await onSpaceCreated\(created\);/,
    'the created Space URI is always handed to the parent callback'
  );
  assert.match(
    handleCreate,
    /if \(!destroyed\) \{[\s\S]*?currentSpaceUri = created\.uri;/,
    'local view updates stay guarded after unmount'
  );
  const closeButton =
    source.match(
      /<button[\s\S]*?class="icon-btn subtle flow-close"[\s\S]*?<\/button>/
    )?.[0] ?? '';
  assert.match(closeButton, /on:click=\{handleClose\}/);
  assert.match(closeButton, /disabled=\{creating\}/, 'close is disabled while creating');
  assert.match(
    source,
    /function handleClose\(\): void \{\s*if \(creating\) return;/,
    'close handler also refuses during an in-flight create'
  );
});

test('CreateSpaceFlow catches onMembersChanged failures separately from PDS mutations', () => {
  const source = readFileSync(
    new URL('../src/components/CreateSpaceFlow.svelte', import.meta.url),
    'utf8'
  );
  assert.match(source, /let memberNoticeError: string \| null = null;/);
  assert.match(
    source,
    /\{#if memberNoticeError\}\s*<p class="flow-error" role="alert">\{memberNoticeError\}<\/p>\s*\{\/if\}/,
    'member callback failures render as a distinct notice'
  );
  for (const fn of ['handleAddMember', 'handleRemoveMember']) {
    const body =
      source.match(new RegExp(`async function ${fn}\\([^)]*\\): Promise<void> \\{[\\s\\S]*?\\n  \\}`))?.[0] ??
      '';
    assert.ok(body, `${fn} body found`);
    assert.doesNotMatch(
      body,
      /if \(onMembersChanged\) await onMembersChanged\(\);/,
      `${fn} does not let callback rejection masquerade as a PDS error`
    );
    assert.match(
      body,
      /if \(!mutated \|\| !onMembersChanged\) return;\s*try \{\s*await onMembersChanged\(\);\s*\} catch \(error\) \{[\s\S]*?memberNoticeError = `[^`]*refreshing app state failed: /,
      `${fn} catches onMembersChanged separately with distinct copy`
    );
  }
});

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


test('parseInviteLocation tolerates links, query/hash forms, share text, and unrelated app state', () => {
  const link = createInviteLink(SPACE_URI)!;
  const token = new URL(link).searchParams.get(INVITE_QUERY_PARAM)!;
  const decorated = new URL(link);
  decorated.searchParams.set('view', 'settings');
  decorated.searchParams.set('keep', '1');
  decorated.hash = 'section=household&note=hello';

  assert.equal(parseInviteLocation(link)?.spaceUri, SPACE_URI);
  assert.equal(parseInviteLocation(` ${decorated.toString()} `)?.spaceUri, SPACE_URI);
  assert.equal(
    parseInviteLocation(`?${INVITE_QUERY_PARAM}=${token}&view=settings#section=household`)?.spaceUri,
    SPACE_URI
  );
  assert.equal(
    parseInviteLocation(`#${INVITE_QUERY_PARAM}=${token}&section=household`)?.spaceUri,
    SPACE_URI
  );
  assert.equal(
    parseInviteLocation(`#section=household&${INVITE_QUERY_PARAM}=${token}`)?.spaceUri,
    SPACE_URI
  );
  assert.equal(
    parseInviteLocation(`Join my Pantry household Space on AT Protocol. ${decorated.toString()}.`)
      ?.spaceUri,
    SPACE_URI
  );
  assert.equal(parseInviteLocation(link, { baseUrl: APP_URL })?.authority, ALICE);

  const customBase = 'https://example.test/pantry?x=1#frag';
  const customLink = createInviteLink(SPACE_URI, { baseUrl: customBase })!;
  assert.equal(parseInviteLocation(customLink, { baseUrl: customBase })?.spaceUri, SPACE_URI);
  assert.equal(parseInviteLocation(customLink), null, 'default parser rejects non-Pantry origin');

  assert.equal(parseInviteLocation(`?${INVITE_QUERY_PARAM}=${token}&authority=${BOB}`), null);
  assert.equal(parseInviteLocation(`?${INVITE_QUERY_PARAM}=${token}#authority=${BOB}`), null);
  assert.equal(
    parseInviteLocation(`?${INVITE_QUERY_PARAM}=${token}&authority=${ALICE}`)?.spaceUri,
    SPACE_URI
  );
  assert.equal(
    parseInviteLocation(`?${INVITE_QUERY_PARAM}=${token}#${INVITE_QUERY_PARAM}=${token.slice(0, -1)}`),
    null,
    'conflicting query and hash invite tokens are rejected'
  );
  assert.equal(parseInviteLocation(`/other?${INVITE_QUERY_PARAM}=${token}`), null);
  assert.equal(parseInviteLocation(`https://evil.test/?${INVITE_QUERY_PARAM}=${token}`), null);
  assert.equal(parseInviteLocation(`?${INVITE_QUERY_PARAM}=not-a-token`), null);
  assert.equal(parseInviteLocation('?view=settings#section=household'), null);
  assert.equal(parseInviteLocation(''), null);
  assert.equal(parseInviteLocation('just some text without a link'), null);
});

test('stripInviteParamFromUrl removes only the invite parameter and preserves unrelated query/hash', () => {
  const link = createInviteLink(SPACE_URI)!;
  const token = new URL(link).searchParams.get(INVITE_QUERY_PARAM)!;

  const decorated = new URL(link);
  decorated.searchParams.set('view', 'settings');
  decorated.searchParams.set('tab', 'sync');
  decorated.hash = 'section=household&note=1';
  const cleaned = stripInviteParamFromUrl(decorated.toString());
  assert.equal(
    cleaned,
    'https://pantry.grrrck.xyz/?view=settings&tab=sync#section=household&note=1'
  );
  assert.ok(cleaned && !cleaned.includes(INVITE_QUERY_PARAM));

  const hashOnly = stripInviteParamFromUrl(
    `/?view=settings#${INVITE_QUERY_PARAM}=${token}&section=household`
  );
  assert.ok(hashOnly);
  assert.ok(hashOnly?.includes('view=settings'));
  assert.ok(hashOnly?.includes('#section=household'));
  assert.ok(!hashOnly?.includes(INVITE_QUERY_PARAM));

  assert.equal(
    stripInviteParamFromUrl('/?other=1#frag'),
    'https://pantry.grrrck.xyz/?other=1#frag'
  );
  const customBase = 'https://example.test/pantry';
  assert.equal(
    stripInviteParamFromUrl(
      `https://example.test/pantry?${INVITE_QUERY_PARAM}=${token}&x=1#frag`,
      { baseUrl: customBase }
    ),
    'https://example.test/pantry?x=1#frag'
  );
  assert.equal(stripInviteParamFromUrl(`https://evil.test/?${INVITE_QUERY_PARAM}=${token}`), null);
  assert.equal(stripInviteParamFromUrl(''), null);
});

test('DID share-back text and container warning identify the session container', () => {
  const invite = createPantryInvite(SPACE_URI)!;
  const text = formatJoinShareBackText(invite, `  ${BOB}  `);
  assert.match(text, /Pantry household join request/);
  assert.ok(text.includes(`Space: ${SPACE_URI}`));
  assert.ok(text.includes(`Authority: ${ALICE}`));
  assert.ok(text.includes(`Member DID: ${BOB}`));
  assert.match(text, /approve this member DID/i);
  assert.equal(PENDING_INVITE_SESSION_KEY, 'pantry-pending-invite');

  assert.match(ISOLATED_CONTAINER_WARNING, /Installed Home Screen apps/);
  assert.match(ISOLATED_CONTAINER_WARNING, /Safari tabs/);
  assert.match(ISOLATED_CONTAINER_WARNING, /separate storage and sign-in sessions/);

  const standalone = describeAppContainer({
    standalone: true,
    origin: 'https://pantry.grrrck.xyz'
  });
  assert.equal(standalone.kind, 'standalone');
  assert.equal(standalone.label, 'Installed Home Screen app');
  assert.equal(standalone.origin, 'https://pantry.grrrck.xyz');
  assert.match(standalone.sessionNote, /installed app container/);
  assert.match(standalone.sessionNote, /Safari tabs/);
  assert.match(standalone.sessionNote, /separate storage/);
  assert.ok(standalone.sessionNote.includes('https://pantry.grrrck.xyz'));

  const browser = describeAppContainer({
    standalone: false,
    origin: '  https://pantry.grrrck.xyz  '
  });
  assert.equal(browser.kind, 'browser');
  assert.equal(browser.label, 'Browser tab');
  assert.equal(browser.origin, 'https://pantry.grrrck.xyz');
  assert.match(browser.sessionNote, /browser tab container/);
  assert.match(browser.sessionNote, /installed Home Screen app/i);
  assert.match(browser.sessionNote, /separate storage/);

  const empty = describeAppContainer();
  assert.equal(empty.kind, 'browser');
  assert.equal(empty.origin, null);
});

test('describeJoinSignInError maps offline and AuthError kinds with local-only fallback', () => {
  const offline = describeJoinSignInError(new Error('network'), { online: false });
  assert.equal(offline.kind, 'offline');
  assert.equal(offline.retryable, true);
  assert.equal(offline.fallbackLocal, true);
  assert.match(offline.message, /offline/i);
  assert.match(offline.message, /local-only/i);
  assert.match(offline.message, /local pantry/i);

  const cases: Array<[ConstructorParameters<typeof AuthError>[0]['kind'], string, boolean, RegExp]> = [
    ['session', 'auth', true, /local-only/i],
    ['callback', 'callback', true, /local pantry/i],
    ['config', 'config', false, /local-only/i],
    ['transient', 'transient', true, /connection/i],
    ['unexpected', 'unknown', true, /local-only/i]
  ];
  for (const [authKind, expectedKind, retryable, copy] of cases) {
    const view = describeJoinSignInError(
      new AuthError({ kind: authKind, message: 'raw provider detail' }),
      { online: true }
    );
    assert.equal(view.kind, expectedKind, authKind);
    assert.equal(view.retryable, retryable, authKind);
    assert.equal(view.fallbackLocal, true, authKind);
    assert.match(view.message, copy, authKind);
    assert.equal(view.message.includes('raw provider detail'), false, 'safe copy never leaks raw error text');
  }
  const unknown = describeJoinSignInError(new Error('boom'), { online: true });
  assert.equal(unknown.kind, 'unknown');
  assert.equal(unknown.retryable, true);
  assert.equal(unknown.fallbackLocal, true);
  assert.equal(unknown.message.includes('boom'), false);
});

test('describeJoinCheckError maps offline, Space errors, and terminal codes safely', () => {
  const offline = describeJoinCheckError(new Error('network'), { online: false });
  assert.equal(offline.kind, 'offline');
  assert.equal(offline.retryable, true);
  assert.equal(offline.fallbackLocal, true);
  assert.match(offline.message, /offline/i);
  assert.match(offline.message, /local pantry/i);

  const cases: Array<[ConstructorParameters<typeof SpaceError>[0], string, boolean, RegExp]> = [
    [{ kind: 'auth', message: 'x' }, 'auth', false, /sign in again/i],
    [{ kind: 'session', message: 'x' }, 'auth', false, /sign in again/i],
    [{ kind: 'authority', message: 'x' }, 'rejected', true, /authority/i],
    [{ kind: 'config', message: 'x' }, 'config', false, /local-only/i],
    [{ kind: 'conflict', message: 'x' }, 'unknown', true, /refresh/i],
    [{ kind: 'rate-limit', message: 'x' }, 'transient', true, /busy/i],
    [{ kind: 'transient', message: 'x' }, 'transient', true, /local pantry/i],
    [{ kind: 'permanent', code: 'SpaceDeleted', message: 'x' }, 'expired', false, /fresh invite/i],
    [{ kind: 'permanent', code: 'SpaceNotFound', message: 'x' }, 'expired', false, /local-only/i],
    [{ kind: 'permanent', code: 'NotAuthorized', message: 'x' }, 'revoked', true, /revoked/i],
    [{ kind: 'permanent', code: 'MemberRejected', message: 'x' }, 'rejected', true, /didn’t approve/i],
    [{ kind: 'permanent', code: 'SomethingElse', message: 'x' }, 'unknown', false, /local pantry/i]
  ];
  for (const [errorOptions, expectedKind, retryable, copy] of cases) {
    const view = describeJoinCheckError(new SpaceError(errorOptions), { online: true });
    assert.equal(view.kind, expectedKind, errorOptions.kind + ':' + String(errorOptions.code));
    assert.equal(view.retryable, retryable, errorOptions.kind);
    assert.equal(view.fallbackLocal, true, errorOptions.kind);
    assert.match(view.message, copy, errorOptions.kind);
  }

  const unknown = describeJoinCheckError(new Error('boom'), { online: true });
  assert.equal(unknown.kind, 'unknown');
  assert.equal(unknown.retryable, true);
  assert.equal(unknown.fallbackLocal, true);
  assert.equal(unknown.message.includes('boom'), false);
});

test('describeJoinApprovalStatus covers pending, approved, rejected, expired, and revoked states', () => {
  assert.equal(isJoinApprovalResult({ status: 'pending' }), true);
  for (const status of ['pending', 'approved', 'rejected', 'expired', 'revoked'] as const) {
    assert.equal(isJoinApprovalResult({ status, message: 'note' }), true, status);
  }
  for (const bad of [null, {}, { status: 'other' }, { status: 1 }, { status: 'pending', message: 3 }]) {
    assert.equal(isJoinApprovalResult(bad), false, JSON.stringify(bad));
  }

  const pending = describeJoinApprovalStatus('pending', { did: BOB, authority: ALICE });
  assert.equal(pending.tone, 'warn');
  assert.equal(pending.canRefresh, true);
  assert.match(pending.badge, /waiting/i);
  assert.ok(pending.detail.includes(BOB));
  assert.match(pending.detail, /refresh/i);

  const approved = describeJoinApprovalStatus('approved');
  assert.equal(approved.tone, 'ok');
  assert.equal(approved.canRefresh, false);
  assert.match(approved.detail, /merge/i);

  const rejected = describeJoinApprovalStatus('rejected', { authority: ALICE });
  assert.equal(rejected.tone, 'error');
  assert.equal(rejected.canRefresh, true);
  assert.ok(rejected.detail.includes(ALICE));

  const expired = describeJoinApprovalStatus('expired');
  assert.equal(expired.tone, 'error');
  assert.equal(expired.canRefresh, false);
  assert.match(expired.detail, /fresh invite/i);
  assert.match(expired.detail, /local-only/i);

  const revoked = describeJoinApprovalStatus('revoked');
  assert.equal(revoked.tone, 'error');
  assert.equal(revoked.canRefresh, true);
  assert.match(revoked.detail, /local pantry/i);
});

test('checkJoinApprovalMembership treats Space read access as approval even without a writer entry', async () => {
  const invite = createPantryInvite(SPACE_URI)!;
  const agent = { did: BOB, fetchHandler: async () => new Response() } as SpaceAgentLike;
  const calls: Array<{ did: string; spaceUri: string }> = [];
  const serviceWith = (
    outcome: SpaceWriter[] | (() => never)
  ): Pick<{ listWriters: (a: SpaceAgentLike, uri: string) => Promise<SpaceWriter[]> }, 'listWriters'> => ({
    listWriters: async (a, uri) => {
      calls.push({ did: a.did, spaceUri: uri });
      if (typeof outcome === 'function') return outcome();
      return outcome;
    }
  });

  const authorityWriter: SpaceWriter = {
    did: ALICE,
    status: 'active',
    spaceRev: '3j2k4l5m6n7ob',
    repoRev: '3j2k4l5m6n7oc'
  };
  const ownWriter: SpaceWriter = {
    did: BOB,
    status: 'active',
    spaceRev: '3j2k4l5m6n7od',
    repoRev: '3j2k4l5m6n7oe'
  };
  const removedWriter: SpaceWriter = { did: BOB, status: 'removed', spaceRev: '3j2k4l5m6n7of' };

  assert.deepEqual(
    await checkJoinApprovalMembership(serviceWith([authorityWriter]), agent, invite, BOB),
    { status: 'approved' },
    'approved member absent from writer set is still approved after read access succeeds'
  );
  assert.deepEqual(
    await checkJoinApprovalMembership(serviceWith([]), agent, invite, BOB),
    { status: 'approved' },
    'empty writer set still means read access was granted'
  );
  assert.deepEqual(
    await checkJoinApprovalMembership(serviceWith([authorityWriter, ownWriter]), agent, invite, BOB),
    { status: 'approved' }
  );
  assert.deepEqual(
    await checkJoinApprovalMembership(serviceWith([removedWriter]), agent, invite, BOB),
    { status: 'revoked' }
  );
  assert.deepEqual(calls.at(-1), { did: BOB, spaceUri: SPACE_URI });

  for (const refused of [
    new SpaceError({ kind: 'permanent', code: 'SpaceNotFound', message: 'not found' }),
    new SpaceError({ kind: 'permanent', code: 'NotAuthorized', message: 'not authorized' }),
    new SpaceError({ kind: 'authority', code: 'NotAuthorized', message: 'not authorized' }),
    new SpaceError({ kind: 'authority', code: 'AccountNotAuthorized', message: 'refused' })
  ]) {
    assert.deepEqual(
      await checkJoinApprovalMembership(serviceWith(() => { throw refused; }), agent, invite, BOB),
      { status: 'pending' },
      `refused read (${refused.kind}:${refused.code}) waits for approval`
    );
  }

  for (const fatal of [
    new SpaceError({ kind: 'permanent', code: 'SpaceDeleted', message: 'deleted' }),
    new SpaceError({ kind: 'transient', code: 'http_503', message: 'down' }),
    new SpaceError({ kind: 'auth', code: 'AuthenticationRequired', message: 'sign in' })
  ]) {
    await assert.rejects(
      () => checkJoinApprovalMembership(serviceWith(() => { throw fatal; }), agent, invite, BOB),
      fatal,
      `non-refusal error ${fatal.kind}:${fatal.code} still surfaces`
    );
  }
});

test('stale pending invite does not override an explicitly invalid invite link', () => {
  const link = createInviteLink(SPACE_URI)!;
  const token = new URL(link).searchParams.get(INVITE_QUERY_PARAM)!;

  assert.equal(shouldRecallPendingInvite({ locationHref: link }), false);
  assert.equal(
    shouldRecallPendingInvite({ locationHref: `?${INVITE_QUERY_PARAM}=bad` }),
    false,
    'invalid relative invite query blocks recall'
  );
  assert.equal(
    shouldRecallPendingInvite({
      locationHref: `https://pantry.grrrck.xyz/?${INVITE_QUERY_PARAM}=${token.slice(0, -3)}`
    }),
    false,
    'truncated invite token blocks recall despite stale session token'
  );
  assert.equal(
    shouldRecallPendingInvite({ inviteHref: 'not a link', locationHref: APP_URL }),
    false,
    'explicit invalid inviteHref prop blocks recall even on clean app URL'
  );
  assert.equal(shouldRecallPendingInvite({ inviteHref: link, locationHref: APP_URL }), false);
  assert.equal(
    shouldRecallPendingInvite({ locationHref: APP_URL }),
    true,
    'OAuth return/app URL without invite param still recalls pending invite'
  );
  assert.equal(
    shouldRecallPendingInvite({ locationHref: 'https://pantry.grrrck.xyz/#access_token=x' }),
    true
  );
  assert.equal(
    shouldRecallPendingInvite({ locationHref: 'https://pantry.grrrck.xyz/?view=settings' }),
    true
  );
  assert.equal(shouldRecallPendingInvite(), true);

  const source = readFileSync(
    new URL('../src/components/JoinSpaceFlow.svelte', import.meta.url),
    'utf8'
  );
  assert.match(
    source,
    /!invite &&\s*shouldRecallPendingInvite\(\{\s*inviteHref,\s*locationHref: initialHref/,
    'onMount only recalls the pending invite when no explicit invite attempt was supplied'
  );
});

test('JoinSpaceFlow parses invites, signs in via AuthSessionService, and shows DID/approval states', () => {
  const source = readFileSync(
    new URL('../src/components/JoinSpaceFlow.svelte', import.meta.url),
    'utf8'
  );
  assert.match(source, /export let authService: AuthSessionService \| null = null/);
  assert.match(source, /export let authReady: Promise<unknown> \| null = null/);
  assert.match(source, /export let spaceService: SpaceService \| null = null/);
  assert.match(source, /export let checkApproval: JoinApprovalCheck \| null = null/);
  assert.match(source, /export let inviteHref: string \| null = null/);
  assert.match(source, /export let online: boolean \| null = null/);
  assert.match(source, /export let onClose: \(\(\) => void\) \| null = null/);
  assert.match(source, /parseInviteLocation/);
  assert.match(source, /window\.location\.href/);
  assert.doesNotMatch(source, /history\.(pushState|replaceState)/, 'never rewrites unrelated URL state');
  assert.match(source, /resolveJoinAuth\(\{[\s\S]*?authService,[\s\S]*?authReady/);
  assert.match(source, /authService\.signIn\(value\)/);
  assert.match(source, /authService!\.fetch\(path, init\)/);
  assert.match(source, /PENDING_INVITE_SESSION_KEY/);
  assert.match(source, /encodeInviteToken\(current\.spaceUri\)/);
  assert.match(source, /decodeInviteToken\(token\)/);
  assert.match(source, /checkJoinApprovalMembership\(/);
  assert.doesNotMatch(
    source,
    /listWriters\(checkAgent, currentInvite\.spaceUri\)/,
    'member approval must not require the member DID in the writer set'
  );
  assert.match(source, /isJoinApprovalResult/);
  assert.match(source, /formatJoinShareBackText\(invite, sessionDid\)/);
  assert.match(source, /describeAppContainer/);
  assert.match(source, /container\.sessionNote/);
  assert.match(source, /describeJoinSignInError/);
  assert.match(source, /describeJoinCheckError/);
  assert.match(source, /describeJoinApprovalStatus/);
  assert.match(source, /Local-only fallback/);
  assert.match(source, /Keep using local-only pantry/);
  assert.match(source, /Copy DID/);
  assert.match(source, /Copy share message/);
  assert.match(source, /Share/);
  assert.match(source, /Refresh approval/);
  assert.match(source, /Use a different invite/);
  assert.match(source, /Open invite/);
  assert.match(source, /join-member-did/);
  assert.match(source, /navigator\.clipboard\.writeText/);
  assert.match(source, /typeof navigator\.share === 'function'/);
  assert.match(source, /approvalStatus === 'approved'/);
  assert.match(source, /approvalStatus === 'rejected' \|\| approvalStatus === 'expired' \|\| approvalStatus === 'revoked'/);
  assert.match(source, /role="alert"/);
  assert.match(source, /role="status"/);
  assert.match(source, /aria-live="polite"/);
  assert.match(source, /id="join-member-did"/);
  assert.match(source, /readonly/);
  assert.doesNotMatch(source, /border:\s*1px/, 'borderless design: no fingernail borders');
  assert.doesNotMatch(source, /qrcode|QRCode|html5-qrcode|qr-code/i, 'no QR dependency');
  assert.match(source, /appearance: none/);
  assert.match(source, /min-height: 48px/);
  assert.match(source, /\.flow-close \{[\s\S]*?width: 44px;[\s\S]*?height: 44px;/);
  assert.match(source, /\.text-btn \{[\s\S]*?min-height: 44px;/);
  const style = source.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';
  const effectivePx = effectiveInputFontSizePx(style, 'text-input');
  assert.ok(
    effectivePx !== null && effectivePx >= 16,
    `.text-input effective font-size must be >= 16px (1rem), got ${effectivePx}px`
  );
});

test('JoinSpaceFlow treats the signed-in Space authority as owner reconnect instead of pending member', () => {
  const source = readFileSync(
    new URL('../src/components/JoinSpaceFlow.svelte', import.meta.url),
    'utf8'
  );
  assert.match(source, /\$: inviteAuthority = Boolean\(signedIn && sessionDid && invite && invite\.authority === sessionDid\)/);
  assert.match(source, /const isAuthority = currentDid === currentInvite\.authority;/);
  assert.match(
    source,
    /const isAuthority = currentDid === currentInvite\.authority;[\s\S]*?if \(isAuthority\)[\s\S]*?authorityReconnect = true;[\s\S]*?status: 'approved'[\s\S]*?else if \(checker\)[\s\S]*?else if \(service && checkAgent\)/,
    'authority check runs before the member read-access approval probe'
  );
  assert.match(source, /You’re the household authority/);
  assert.match(source, /Reconnecting this device to it now/);
  assert.match(source, /You’re signed in as the Space authority/);
  assert.match(source, /inviteAuthority && approvalStatus === 'approved'/);
});

test('HouseholdSyncSection and SettingsSheet mount the join flow behind injectable props', () => {
  const section = readFileSync(
    new URL('../src/components/HouseholdSyncSection.svelte', import.meta.url),
    'utf8'
  );
  const settings = readFileSync(
    new URL('../src/components/SettingsSheet.svelte', import.meta.url),
    'utf8'
  );
  assert.match(section, /import JoinSpaceFlow/);
  assert.match(section, /export let authService: AuthSessionService \| null = null/);
  assert.match(section, /export let authReady: Promise<unknown> \| null = null/);
  assert.match(section, /export let joinOpen = false/);
  assert.match(section, /export let joinInviteHref: string \| null = null/);
  assert.match(section, /export let joinCheckApproval: JoinApprovalCheck \| null = null/);
  assert.match(section, /export let onJoinApproved: \(\(context: JoinApprovalContext\) => void \| Promise<void>\) \| null = null/);
  assert.match(section, /canJoin = Boolean\(authService \|\| joinInviteHref\)/);
  assert.match(section, /joinLabel = joinOpen \? 'Hide household join' : 'Join a household Space'/);
  assert.match(section, /disabled=\{!canJoin\}/);
  assert.match(section, /aria-controls=\{canJoin && joinOpen \? 'household-join-flow' : undefined\}/);
  assert.match(section, /id=\{joinOpen \? 'household-join-flow' : 'household-join-flow'\}|id="household-join-flow"/);
  assert.match(section, /<JoinSpaceFlow/);
  assert.match(section, /checkApproval=\{joinCheckApproval\}/);
  assert.match(
    section,
    /onApproved=\{handleJoinApproved\}/,
    'join approval flows through the seed-offer wrapper that calls onJoinApproved first'
  );
  assert.match(section, /on:click=\{\(\) => setJoinOpen\(!joinOpen\)\}/);
  assert.match(section, /onClose=\{\(\) => setJoinOpen\(false\)\}/);
  assert.match(section, /export let onJoinClosed: \(\(\) => void\) \| null = null/);
  assert.match(section, /\{authReady\}/);
  assert.match(section, /Joining a household Space isn’t connected on this device yet/);
  assert.match(
    section,
    /\$: if \(joinInviteHref !== lastJoinInviteHref\) \{\s*lastJoinInviteHref = joinInviteHref;\s*if \(joinInviteHref !== null\) joinOpen = true;\s*\}/,
    'auto-open tracks null resets so a repeated same href reopens the flow'
  );
  assert.match(section, /\.join-btn \{ min-height: 48px; width: 100%; \}/);
  assert.match(settings, /import type \{ AuthSessionService \}/);
  assert.match(settings, /import type \{ JoinApprovalCheck, JoinApprovalContext \}/);
  assert.match(settings, /export let authService: AuthSessionService \| null = null/);
  assert.match(settings, /export let authReady: Promise<unknown> \| null = null/);
  assert.match(settings, /export let onJoinClosed: \(\(\) => void\) \| null = null/);
  assert.match(settings, /export let joinOpen = false/);
  assert.match(settings, /export let joinInviteHref: string \| null = null/);
  assert.match(settings, /export let joinCheckApproval: JoinApprovalCheck \| null = null/);
  assert.match(settings, /export let onJoinApproved: \(\(context: JoinApprovalContext\) => void \| Promise<void>\) \| null = null/);
  assert.match(settings, /\{authService\}[\s\S]*?\{authReady\}[\s\S]*?bind:joinOpen[\s\S]*?\{joinInviteHref\}[\s\S]*?\{joinCheckApproval\}[\s\S]*?\{onJoinApproved\}[\s\S]*?\{onJoinClosed\}/);
});


test('startup invite planning opens Settings join flow, preserves unrelated URL state, and recalls pending invites', () => {
  const link = createInviteLink(SPACE_URI)!;
  const token = new URL(link).searchParams.get(INVITE_QUERY_PARAM)!;
  const decorated = new URL(link);
  decorated.searchParams.set('view', 'settings');
  decorated.searchParams.set('tab', 'sync');
  decorated.hash = 'section=household&note=1';

  const map = new Map<string, string>();
  const storage = {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    }
  };

  const deepLink = planStartupInvite({ locationHref: decorated.toString(), storage });
  assert.equal(deepLink.openSettings, true);
  assert.equal(deepLink.openJoin, true);
  assert.equal(deepLink.source, 'url');
  assert.equal(deepLink.joinInviteHref, decorated.toString());
  assert.equal(
    deepLink.cleanedUrl,
    'https://pantry.grrrck.xyz/?view=settings&tab=sync#section=household&note=1'
  );
  assert.equal(deepLink.pendingStored, true);
  assert.equal(deepLink.deferUntilAuthSettled, false);
  assert.equal(map.get(PENDING_INVITE_SESSION_KEY), token);

  // After the invite param is removed, a reload still recalls the pending invite.
  const recall = planStartupInvite({
    locationHref: deepLink.cleanedUrl!,
    storage
  });
  assert.equal(recall.openSettings, true);
  assert.equal(recall.openJoin, true);
  assert.equal(recall.joinInviteHref, null, 'pending recall lets JoinSpaceFlow restore from sessionStorage');
  assert.equal(recall.source, 'pending');
  assert.equal(recall.cleanedUrl, null);

  // OAuth callback return with a pending invite opens join after auth settles.
  const callback = planStartupInvite({
    locationHref: `${APP_URL}#state=s1&code=c1&keep=1`,
    storage
  });
  assert.equal(callback.openSettings, true);
  assert.equal(callback.openJoin, true);
  assert.equal(callback.source, 'pending');
  assert.equal(callback.deferUntilAuthSettled, true);

  // Even after callback params are stripped, an initializing launch auth still defers recall.
  const strippedCallback = planStartupInvite({
    locationHref: `${APP_URL}?view=settings`,
    storage,
    authPhase: 'initializing'
  });
  assert.equal(strippedCallback.openSettings, true);
  assert.equal(strippedCallback.openJoin, true);
  assert.equal(strippedCallback.source, 'pending');
  assert.equal(strippedCallback.deferUntilAuthSettled, true);

  // A valid invite combined with an OAuth callback cleans both param sets without losing app state.
  const invitePlusCallback = new URL(decorated.toString());
  invitePlusCallback.hash = 'state=s1&code=c1&keep=hash';
  const combined = planStartupInvite({
    locationHref: invitePlusCallback.toString(),
    storage
  });
  assert.equal(combined.source, 'url');
  assert.equal(combined.deferUntilAuthSettled, true);
  assert.equal(
    combined.cleanedUrl,
    'https://pantry.grrrck.xyz/?view=settings&tab=sync#keep=hash'
  );

  // Explicit invalid invite attempts open the join flow with error href and never recall stale pending.
  const invalid = planStartupInvite({
    locationHref: `${APP_URL}?${INVITE_QUERY_PARAM}=bad&view=settings`,
    storage
  });
  assert.equal(invalid.openSettings, true);
  assert.equal(invalid.openJoin, true);
  assert.equal(invalid.source, 'url');
  assert.match(invalid.joinInviteHref ?? '', /pantry-invite=bad/);
  assert.equal(invalid.cleanedUrl, null);
  assert.equal(invalid.pendingStored, false);

  // Clean URL with no pending invite stays local-only.
  const emptyStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const none = planStartupInvite({ locationHref: `${APP_URL}?view=pantry`, storage: emptyStorage });
  assert.equal(none.openSettings, false);
  assert.equal(none.openJoin, false);
  assert.equal(none.source, 'none');

  const app = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8');
  assert.match(app, /launchStartupInvite\(\{/);
  assert.match(app, /const initialHref = typeof window !== 'undefined' \? window\.location\.href : null;/);
  assert.match(app, /locationHref: initialHref/);
  assert.match(app, /window\.history\.replaceState\(null, '', url\)/);
  assert.match(app, /onClose=\{closeSettings\}/);
  assert.match(app, /onJoinClosed=\{handleJoinClosed\}/);
  assert.match(app, /authReady=\{launchAuthReady\}/);
  assert.match(app, /bind:joinOpen/);
  assert.match(app, /\{joinInviteHref\}/);
});

function joinAuthProfile(did: string, patch: Partial<AuthSessionProfile> = {}): AuthSessionProfile {
  return {
    did,
    sub: did,
    issuer: 'https://bsky.social',
    audience: 'https://pds.example',
    scope: 'atproto space:xyz.grrrck.pantry.space?authority=*&manage=create',
    hasPantryScope: true,
    expiresAt: null,
    expired: false,
    ...patch
  };
}

test('startup invite launch waits for OAuth callback auth even after URL params are stripped', async () => {
  const deferredCallback = () => {
    let resolve: () => void = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  async function runScenario(capturePreStripHref: boolean) {
    const gate = deferredCallback();
    let callbackCalls = 0;
    const service: AuthSessionService = {
      activeDid: null,
      async initialize() {
        return { status: 'signed-out' };
      },
      async handleCallback(params) {
        callbackCalls += 1;
        await gate.promise;
        return { session: joinAuthProfile(ALICE), state: params?.get('state') ?? null };
      },
      async restore() {
        throw new Error('unused');
      },
      async signIn(): Promise<never> {
        throw new Error('unused');
      },
      async getSessionProfile() {
        return null;
      },
      async refreshSession() {
        return null;
      },
      async fetch(): Promise<Response> {
        throw new Error('unused');
      },
      async signOut() {}
    };
    const url = new URL(`${PANTRY_PUBLIC_ORIGIN}/?view=settings#state=s1&code=c1&keep=1`);
    const location = {
      origin: url.origin,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash
    };
    const history = {
      replaceState(_data: unknown, _unused: string, next?: string | URL | null) {
        if (typeof next !== 'string') return;
        const updated = new URL(next, location.origin);
        location.pathname = updated.pathname;
        location.search = updated.search;
        location.hash = updated.hash;
      }
    };
    const map = new Map<string, string>([[PENDING_INVITE_SESSION_KEY, encodeInviteToken(SPACE_URI)!]]);
    const storage = {
      getItem(key: string) {
        return map.has(key) ? map.get(key)! : null;
      },
      setItem(key: string, value: string) {
        map.set(key, value);
      },
      removeItem(key: string) {
        map.delete(key);
      }
    };
    const initialHref = `${location.origin}${location.pathname}${location.search}${location.hash}`;
    const handle = createLaunchAuthInit({
      location,
      history,
      storage,
      service
    });
    assert.equal(handle.getState().phase, 'initializing');
    assert.equal(location.hash, '#keep=1', 'launch handle strips callback params synchronously');
    const strippedHref = `${location.origin}${location.pathname}${location.search}${location.hash}`;
    const opened: Array<{ source: string; openJoin: boolean; joinInviteHref: string | null }> = [];
    const launch = launchStartupInvite({
      locationHref: capturePreStripHref ? initialHref : strippedHref,
      storage,
      handle,
      replaceUrl: (cleaned) => history.replaceState(null, '', cleaned),
      open: (plan) =>
        opened.push({
          source: plan.source,
          openJoin: plan.openJoin,
          joinInviteHref: plan.joinInviteHref
        })
    });
    assert.equal(launch.plan.source, 'pending');
    assert.equal(launch.deferred, true);
    assert.deepEqual(opened, [], 'join flow stays closed until launch callback settles');
    gate.resolve();
    await launch.opened;
    assert.equal(callbackCalls, 1);
    assert.equal(handle.getState().phase, 'signed-in');
    assert.deepEqual(opened, [{ source: 'pending', openJoin: true, joinInviteHref: null }]);
  }

  await runScenario(true);
  await runScenario(false);
});

test('resolveJoinAuth waits for launch auth readiness before re-checking the session', async () => {
  let releaseReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    releaseReady = resolve;
  });
  const calls: string[] = [];
  const service: AuthSessionService = {
    activeDid: null,
    async initialize() {
      calls.push('initialize');
      return { status: 'signed-in', source: 'restore', session: joinAuthProfile(ALICE) };
    },
    async handleCallback() {
      throw new Error('unused');
    },
    async restore() {
      throw new Error('unused');
    },
    async signIn(): Promise<never> {
      throw new Error('unused');
    },
    async getSessionProfile() {
      return null;
    },
    async refreshSession() {
      return null;
    },
    async fetch(): Promise<Response> {
      throw new Error('unused');
    },
    async signOut() {}
  };

  const pending = resolveJoinAuth({ authService: service, authReady: ready, online: true });
  await Promise.resolve();
  assert.deepEqual(calls, [], 'initialize waits until launch auth settles');
  releaseReady();
  const outcome = await pending;
  assert.deepEqual(calls, ['initialize']);
  assert.deepEqual(outcome, { status: 'signed-in', did: ALICE });

  const missingScope = await resolveJoinAuth({
    authService: {
      ...service,
      async initialize() {
        return {
          status: 'signed-in',
          source: 'restore',
          session: joinAuthProfile(ALICE, { hasPantryScope: false })
        };
      }
    },
    authReady: ready,
    online: true
  });
  assert.deepEqual(missingScope, { status: 'missing-scope' });

  const offline = await resolveJoinAuth({
    authService: {
      ...service,
      async initialize() {
        throw new TypeError('network');
      }
    },
    authReady: ready,
    online: false
  });
  assert.equal(offline.status, 'error');
  if (offline.status === 'error') {
    assert.equal(offline.error.kind, 'offline');
    assert.equal(offline.error.fallbackLocal, true);
  }
});

test('startup invite UI state is one-shot across Settings close, join close, and approval', () => {
  const link = createInviteLink(SPACE_URI)!;
  const map = new Map<string, string>();
  const storage = {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    }
  };
  const plan = planStartupInvite({ locationHref: link, storage });
  assert.equal(plan.openSettings, true);
  assert.equal(plan.openJoin, true);
  assert.equal(plan.joinInviteHref, link);

  let ui = createStartupInviteUiState();
  ui = openStartupInviteUiState(ui, plan);
  assert.deepEqual(ui, { settingsOpen: true, joinOpen: true, joinInviteHref: link });

  // Closing Settings clears join state so reopening Settings never replays the deep link.
  ui = closeSettingsUiState(ui);
  assert.deepEqual(ui, { settingsOpen: false, joinOpen: false, joinInviteHref: null });
  ui = openSettingsUiState(ui);
  assert.deepEqual(ui, { settingsOpen: true, joinOpen: false, joinInviteHref: null });

  // Closing the join flow clears the one-shot href but leaves Settings open.
  ui = openStartupInviteUiState(ui, plan);
  ui = setJoinOpenUiState(ui, false);
  assert.deepEqual(ui, { settingsOpen: true, joinOpen: false, joinInviteHref: null });
  ui = setJoinOpenUiState(ui, true);
  assert.deepEqual(ui, { settingsOpen: true, joinOpen: true, joinInviteHref: null });

  // Approval consumes the explicit href even if the approved flow stays visible.
  ui = openStartupInviteUiState(ui, plan);
  ui = consumeJoinInviteUiState(ui);
  assert.deepEqual(ui, { settingsOpen: true, joinOpen: true, joinInviteHref: null });
  ui = closeSettingsUiState(ui);
  ui = openSettingsUiState(ui);
  assert.deepEqual(ui, { settingsOpen: true, joinOpen: false, joinInviteHref: null });
});
