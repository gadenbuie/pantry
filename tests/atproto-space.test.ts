import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  MAX_MEMBERS_PER_CALL,
  PANTRY_SPACE_POLICY,
  SpaceError,
  createSpaceService,
  isSpaceError,
  loadOfficialSpaceSdk,
  normalizeSpaceError,
  parseSpaceUri,
  selectPantrySpace,
  type CreatedSpace,
  type ListedSpace,
  type ListMembersOptions,
  type ListWritersOptions,
  type MemberspaceManagerLike,
  type SpaceAgentLike,
  type SpaceClientClassLike,
  type SpaceClientLike,
  type SpaceErrorKind,
  type SpaceManagerClassLike,
  type SpaceMember,
  type SpaceSdkBindings,
  type SpaceService,
  type SpaceWriter
} from '../src/lib/atproto/space.ts';
import { PANTRY_SPACE_NSID } from '../src/lib/shared/records.ts';
import { isValidTid } from '../src/lib/shared/tid.ts';
import { AuthError } from '../src/lib/atproto/oauth.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const SPACE_SOURCE = readFileSync(resolve(REPO_ROOT, 'src/lib/atproto/space.ts'), 'utf8');

const AUTHORITY_DID = 'did:plc:pantritestauthority12345';
const MEMBER_DID = 'did:plc:pantritestmember12345678';
const OTHER_DID = 'did:plc:pantritestother1234567';
const TID_A = '3jzfcijpj2z2a';
const TID_B = '3jzfcijpj2z2b';
const SPACE_URI = `at:space/${AUTHORITY_DID}/${PANTRY_SPACE_NSID}/${TID_A}`;

function makeAgent(did = AUTHORITY_DID, fetchHandler?: SpaceAgentLike['fetchHandler']): SpaceAgentLike {
  return {
    did,
    fetchHandler:
      fetchHandler ??
      (async () => {
        throw new Error('live agent fetch is forbidden in tests');
      })
  };
}

function expectSpaceErrorSync(fn: () => unknown, expected: {
  kind: SpaceErrorKind;
  code?: string;
  status?: number;
  retryable?: boolean;
}): SpaceError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof SpaceError, `expected SpaceError, got ${String(caught)}`);
  assert.equal(caught.kind, expected.kind);
  if (expected.code !== undefined) assert.equal(caught.code, expected.code);
  if (expected.status !== undefined) assert.equal(caught.status, expected.status);
  if (expected.retryable !== undefined) assert.equal(caught.retryable, expected.retryable);
  return caught;
}

async function expectSpaceError(promise: Promise<unknown> | (() => Promise<unknown>), expected: {
  kind: SpaceErrorKind;
  code?: string;
  status?: number;
  retryable?: boolean;
}): Promise<SpaceError> {
  let caught: unknown;
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof SpaceError, `expected SpaceError, got ${String(caught)}`);
  assert.equal(caught.kind, expected.kind);
  if (expected.code !== undefined) assert.equal(caught.code, expected.code);
  if (expected.status !== undefined) assert.equal(caught.status, expected.status);
  if (expected.retryable !== undefined) assert.equal(caught.retryable, expected.retryable);
  return caught;
}

interface CallRecord {
  method: string;
  args: unknown[];
}

class FakeMemberspacePolicyManager implements MemberspaceManagerLike {
  static schema = { $type: 'com.atproto.memberspace.policy' };
  readonly calls: CallRecord[];
  readonly membersList: unknown[];

  constructor(calls: CallRecord[], membersList: unknown[]) {
    this.calls = calls;
    this.membersList = membersList;
  }

  async putMembers(members: readonly SpaceMember[]): Promise<void> {
    this.calls.push({ method: 'manager.putMembers', args: [members] });
  }

  async removeMembers(dids: readonly string[]): Promise<void> {
    this.calls.push({ method: 'manager.removeMembers', args: [dids] });
  }

  async *members(options?: { limit?: number; signal?: AbortSignal }): AsyncIterable<unknown> {
    this.calls.push({ method: 'manager.members', args: [options] });
    for (const member of this.membersList) yield member;
  }
}

class FakeSpaceClient implements SpaceClientLike {
  readonly uri: string;
  private readonly writersList: unknown[];
  private readonly calls: CallRecord[];

  constructor(uri: string, writersList: unknown[], calls: CallRecord[]) {
    this.uri = uri;
    this.writersList = writersList;
    this.calls = calls;
  }

  async *writers(options?: {
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
  }): AsyncIterable<unknown> {
    this.calls.push({ method: 'space.writers', args: [options] });
    for (const entry of this.writersList) yield entry;
  }
}

interface FakeSdkConfig {
  calls?: CallRecord[];
  createSpaceResult?: (input: { policy: unknown; skey?: string }) => Promise<SpaceClientLike> | SpaceClientLike;
  openSpace?: (spaceType: unknown, uri: string, agent: SpaceAgentLike) => SpaceClientLike;
  listSpaces?: (
    agent: SpaceAgentLike,
    params: {
      spaceDid?: string;
      spaceType?: string;
      limit?: number;
      cursor?: string;
    },
    options?: { signal?: AbortSignal }
  ) => Promise<unknown> | unknown;
  writers?: unknown[];
  members?: unknown[];
  manager?: unknown;
  failApply?: (error: unknown) => never;
}

function createFakeSdk(config: FakeSdkConfig = {}): {
  sdk: SpaceSdkBindings;
  calls: CallRecord[];
  policyManager: typeof FakeMemberspacePolicyManager;
} {
  const calls = config.calls ?? [];
  const policyManager = FakeMemberspacePolicyManager;
  const writers = config.writers ?? [];
  const members = config.members ?? [];

  const spaces: SpaceClientClassLike = {
    async createSpace(agent, spaceType, input, options) {
      calls.push({ method: 'SpaceClient.createSpace', args: [agent, spaceType, input, options] });
      if (config.createSpaceResult) return config.createSpaceResult(input);
      return new FakeSpaceClient(SPACE_URI, writers, calls);
    },
    openSpace(spaceType, spaceUri, options) {
      calls.push({ method: 'SpaceClient.openSpace', args: [spaceType, spaceUri, options] });
      if (config.openSpace) return config.openSpace(spaceType, spaceUri, options.agent);
      return new FakeSpaceClient(spaceUri, writers, calls);
    }
  };

  const spaceManager: SpaceManagerClassLike = {
    async open(agent, spaceUri, options) {
      calls.push({ method: 'SpaceManager.open', args: [agent, spaceUri, options] });
      if (config.manager !== undefined) return config.manager;
      return new FakeMemberspacePolicyManager(calls, members);
    }
  };

  const sdk: SpaceSdkBindings = {
    SpaceClient: spaces,
    SpaceManager: spaceManager,
    MemberspacePolicyManager: policyManager,
    memberspace: {
      policy: {
        $build(input) {
          calls.push({ method: 'memberspace.policy.$build', args: [input] });
          return { $type: 'com.atproto.memberspace.policy', ...input };
        }
      }
    },
    pantrySpaceType: { $spaceType: PANTRY_SPACE_NSID, key: 'tid' },
    async listSpaces(agent, params, options) {
      calls.push({ method: 'listSpaces', args: [agent, params, options] });
      if (config.listSpaces) return await config.listSpaces(agent, params, options);
      return { spaces: [] };
    }
  };

  return { sdk, calls, policyManager };
}

function createServiceWithFake(config: FakeSdkConfig = {}): {
  service: SpaceService;
  calls: CallRecord[];
  loadCount: () => number;
  sdk: SpaceSdkBindings;
} {
  const fake = createFakeSdk(config);
  let loads = 0;
  const service = createSpaceService({
    loadSdk: async () => {
      loads += 1;
      return fake.sdk;
    }
  });
  return { service, calls: fake.calls, loadCount: () => loads, sdk: fake.sdk };
}

// ---------------------------------------------------------------------------
// Lazy loading, purity, and no live calls
// ---------------------------------------------------------------------------

test('module has no static SDK imports and no direct network fetch', () => {
  const staticImport = /^\s*import\s+(?!\()(?:(?!from\s+['"])[\s\S])*?['"]@atproto\/lex(?:-space)?['"]/m;
  assert.equal(staticImport.test(SPACE_SOURCE), false, 'space.ts must load the SDK lazily');
  assert.equal(SPACE_SOURCE.includes("import('@atproto/lex-space')"), true);
  assert.equal(SPACE_SOURCE.includes("import('@atproto/lex')"), true);
  assert.equal(/\bfetch\s*\(/.test(SPACE_SOURCE), false, 'space.ts must not call fetch directly');
});

test('service construction is inert and the SDK loads once on first operation', async () => {
  const { service, loadCount } = createServiceWithFake({ writers: [] });
  assert.equal(loadCount(), 0, 'construction must not load the SDK');
  await service.listWriters(makeAgent(OTHER_DID), SPACE_URI);
  assert.equal(loadCount(), 1);
  await service.listWriters(makeAgent(OTHER_DID), SPACE_URI);
  assert.equal(loadCount(), 1, 'the loaded SDK bindings are cached');
});

test('operations with a fake backend make no live fetch calls', async (t) => {
  const originalFetch = globalThis.fetch;
  let liveFetchCalls = 0;
  globalThis.fetch = (async () => {
    liveFetchCalls += 1;
    throw new Error('live fetch forbidden');
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { service } = createServiceWithFake({
    writers: [
      {
        $type: 'com.atproto.space.defs#repoWrite',
        repo: AUTHORITY_DID,
        repoRev: TID_A,
        spaceRev: TID_A,
        data: new Uint8Array([1, 2, 3])
      }
    ],
    members: [{ did: MEMBER_DID, read: true, write: true }]
  });
  const agent = makeAgent();
  const created = await service.createSpace(agent);
  assert.equal(created.uri, SPACE_URI);
  await service.putMembers(agent, SPACE_URI, [{ did: MEMBER_DID, read: true, write: true }]);
  await service.removeMembers(agent, SPACE_URI, [MEMBER_DID]);
  await service.listMembers(agent, SPACE_URI);
  await service.listWriters(agent, SPACE_URI);
  assert.equal(liveFetchCalls, 0);
});

test('official SDK bindings load offline and match the adapter shape', async () => {
  const sdk = await loadOfficialSpaceSdk();
  assert.equal(typeof sdk.SpaceClient.createSpace, 'function');
  assert.equal(typeof sdk.SpaceClient.openSpace, 'function');
  assert.equal(typeof sdk.SpaceManager.open, 'function');
  assert.equal(typeof sdk.MemberspacePolicyManager, 'function');
  assert.equal(typeof sdk.memberspace.policy.$build, 'function');
  assert.equal(typeof sdk.listSpaces, 'function');

  const schema = sdk.pantrySpaceType as {
    $spaceType: string;
    key: string;
    matchesRef(ref: { spaceType: string; skey: string }): boolean;
  };
  assert.equal(schema.$spaceType, PANTRY_SPACE_NSID);
  assert.equal(schema.key, 'tid');
  assert.equal(schema.matchesRef({ spaceType: PANTRY_SPACE_NSID, skey: TID_A }), true);

  const policy = sdk.memberspace.policy.$build({ publicRead: false, publicWrite: false }) as Record<
    string,
    unknown
  >;
  assert.equal(policy.$type, 'com.atproto.memberspace.policy');
  assert.equal(policy.publicRead, false);
  assert.equal(policy.publicWrite, false);
  assert.equal(Object.hasOwn(policy, 'allowedApps'), false);

  const safeFetch = async () => {
    throw new Error('live safeFetch is forbidden in tests');
  };
  const space = sdk.SpaceClient.openSpace(schema, SPACE_URI, {
    agent: makeAgent(),
    safeFetch
  } as never);
  assert.equal(space.uri, SPACE_URI);
  assert.equal(typeof space.writers, 'function');
});

// ---------------------------------------------------------------------------
// Space URI parsing
// ---------------------------------------------------------------------------

test('official listSpaces binding sends the XRPC query through the injected agent', async () => {
  const sdk = await loadOfficialSpaceSdk();
  const paths: string[] = [];
  const agent = makeAgent(AUTHORITY_DID, async (path) => {
    paths.push(path);
    return new Response(JSON.stringify({ spaces: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  });
  const result = await sdk.listSpaces!(agent, { spaceType: PANTRY_SPACE_NSID });
  assert.deepEqual(result, { spaces: [] });
  assert.equal(paths.length, 1);
  assert.match(paths[0] ?? '', /^\/xrpc\/com\.atproto\.space\.listSpaces\?spaceType=/);
  assert.ok((paths[0] ?? '').includes(PANTRY_SPACE_NSID));
});

test('parseSpaceUri validates full Pantry Space URIs', () => {
  assert.deepEqual(parseSpaceUri(SPACE_URI), {
    uri: SPACE_URI,
    authority: AUTHORITY_DID,
    spaceType: PANTRY_SPACE_NSID,
    skey: TID_A
  });

  for (const bad of [
    '',
    `https://example.com/${SPACE_URI}`,
    `at:space/${AUTHORITY_DID}/${PANTRY_SPACE_NSID}`,
    `at:space/${AUTHORITY_DID}/${PANTRY_SPACE_NSID}/${TID_A}/extra`,
    `at:space/not-a-did/${PANTRY_SPACE_NSID}/${TID_A}`,
    `at:space/${AUTHORITY_DID}/com.example.other/${TID_A}`,
    `at:space/${AUTHORITY_DID}/${PANTRY_SPACE_NSID}/not-a-tid`
  ]) {
    expectSpaceErrorSync(() => parseSpaceUri(bad), {
      kind: 'permanent',
      code: 'InvalidSpaceUri'
    });
  }
});

// ---------------------------------------------------------------------------
// Create Space: policy, generated/explicit skey, full URI
// ---------------------------------------------------------------------------

test('createSpace uses non-public policy with allowedApps omitted and returns the full URI', async () => {
  const { service, calls, sdk } = createServiceWithFake({
    createSpaceResult: () => new FakeSpaceClient(SPACE_URI, [], calls)
  });
  const agent = makeAgent();
  const created = await service.createSpace(agent);

  assert.deepEqual(created, {
    uri: SPACE_URI,
    authority: AUTHORITY_DID,
    spaceType: PANTRY_SPACE_NSID,
    skey: TID_A,
    policy: { publicRead: false, publicWrite: false }
  } satisfies CreatedSpace);
  assert.equal(created.policy, PANTRY_SPACE_POLICY);
  assert.equal(Object.isFrozen(PANTRY_SPACE_POLICY), true);
  assert.equal(Object.hasOwn(PANTRY_SPACE_POLICY, 'allowedApps'), false);

  const buildCall = calls.find((call) => call.method === 'memberspace.policy.$build');
  assert.ok(buildCall);
  const buildInput = buildCall.args[0] as Record<string, unknown>;
  assert.deepEqual(Object.keys(buildInput).sort(), ['publicRead', 'publicWrite']);
  assert.equal(buildInput.publicRead, false);
  assert.equal(buildInput.publicWrite, false);

  const createCall = calls.find((call) => call.method === 'SpaceClient.createSpace');
  assert.ok(createCall);
  const [passedAgent, spaceType, input] = createCall.args as [
    SpaceAgentLike,
    unknown,
    { policy: Record<string, unknown>; skey?: string }
  ];
  assert.equal(passedAgent, agent);
  assert.equal(spaceType, sdk.pantrySpaceType);
  assert.equal(Object.hasOwn(input, 'skey'), false, 'PDS generates the TID when skey is omitted');
  assert.equal(input.policy.$type, 'com.atproto.memberspace.policy');
  assert.equal(input.policy.publicRead, false);
  assert.equal(input.policy.publicWrite, false);
  assert.equal(Object.hasOwn(input.policy, 'allowedApps'), false);
});

test('createSpace accepts an explicit TID skey and rejects invalid skeys before loading the SDK', async () => {
  const uriB = `at:space/${AUTHORITY_DID}/${PANTRY_SPACE_NSID}/${TID_B}`;
  const { service, calls, loadCount } = createServiceWithFake({
    createSpaceResult: () => new FakeSpaceClient(uriB, [], calls)
  });
  const created = await service.createSpace(makeAgent(), { skey: TID_B });
  assert.equal(created.uri, uriB);
  assert.equal(created.skey, TID_B);
  const createCall = calls.find((call) => call.method === 'SpaceClient.createSpace');
  assert.equal((createCall?.args[2] as { skey?: string }).skey, TID_B);

  const second = createServiceWithFake();
  await expectSpaceError(second.service.createSpace(makeAgent(), { skey: 'not-a-tid' }), {
    kind: 'permanent',
    code: 'InvalidRequest'
  });
  assert.equal(second.loadCount(), 0);
});

test('createSpace rejects a returned URI for another authority or malformed space', async () => {
  const otherAuthorityUri = `at:space/${OTHER_DID}/${PANTRY_SPACE_NSID}/${TID_A}`;
  const first = createServiceWithFake({
    createSpaceResult: () => new FakeSpaceClient(otherAuthorityUri, [], [])
  });
  await expectSpaceError(first.service.createSpace(makeAgent()), {
    kind: 'permanent',
    code: 'InvalidResponse'
  });

  const second = createServiceWithFake({
    createSpaceResult: () => new FakeSpaceClient('at:space/broken', [], [])
  });
  await expectSpaceError(second.service.createSpace(makeAgent()), {
    kind: 'permanent',
    code: 'InvalidSpaceUri'
  });
});

// ---------------------------------------------------------------------------
// Authority guard and member management
// ---------------------------------------------------------------------------

test('putMembers and removeMembers are authority-only and call the memberspace manager', async () => {
  const { service, calls } = createServiceWithFake();
  const agent = makeAgent();
  const member: SpaceMember = { did: MEMBER_DID, read: true, write: true };

  await service.putMembers(agent, SPACE_URI, [member]);
  await service.removeMembers(agent, SPACE_URI, [MEMBER_DID]);

  const openCall = calls.find((call) => call.method === 'SpaceManager.open');
  assert.ok(openCall);
  const [openedAgent, openedUri, openedOptions] = openCall.args as [
    SpaceAgentLike,
    string,
    { policies: readonly unknown[] }
  ];
  assert.equal(openedAgent, agent);
  assert.equal(openedUri, SPACE_URI);
  assert.equal(openedOptions.policies.length, 1);
  assert.equal(openedOptions.policies[0], FakeMemberspacePolicyManager);

  const putCall = calls.find((call) => call.method === 'manager.putMembers');
  assert.deepEqual(putCall?.args[0], [member]);
  const removeCall = calls.find((call) => call.method === 'manager.removeMembers');
  assert.deepEqual(removeCall?.args[0], [MEMBER_DID]);
});

test('non-authority agents are rejected locally before SDK loading or backend calls', async () => {
  const { service, calls, loadCount } = createServiceWithFake();
  const nonAuthority = makeAgent(MEMBER_DID);

  await expectSpaceError(
    service.putMembers(nonAuthority, SPACE_URI, [{ did: OTHER_DID, read: true, write: true }]),
    { kind: 'authority', code: 'NotAuthorized', retryable: false }
  );
  await expectSpaceError(service.removeMembers(nonAuthority, SPACE_URI, [OTHER_DID]), {
    kind: 'authority',
    code: 'NotAuthorized',
    retryable: false
  });
  await expectSpaceError(service.listMembers(nonAuthority, SPACE_URI), {
    kind: 'authority',
    code: 'NotAuthorized',
    retryable: false
  });
  assert.equal(loadCount(), 0);
  assert.deepEqual(calls, []);
});

test('unauthenticated agents fail with an auth error before loading the SDK', async () => {
  const { service, loadCount } = createServiceWithFake();
  const missingDid = { fetchHandler: async () => new Response() } as unknown as SpaceAgentLike;
  const missingFetch = { did: AUTHORITY_DID } as unknown as SpaceAgentLike;

  for (const agent of [null, undefined, missingDid, missingFetch] as unknown as SpaceAgentLike[]) {
    await expectSpaceError(service.createSpace(agent), {
      kind: 'auth',
      code: 'unauthenticated',
      retryable: false
    });
    await expectSpaceError(service.listWriters(agent, SPACE_URI), {
      kind: 'auth',
      code: 'unauthenticated'
    });
  }
  assert.equal(loadCount(), 0);
});

test('member inputs are validated locally before loading the SDK', async () => {
  const { service, loadCount } = createServiceWithFake();
  const authority = makeAgent();
  const tooMany = Array.from({ length: MAX_MEMBERS_PER_CALL + 1 }, (_, index) => ({
    did: `did:plc:member${index}`,
    read: true,
    write: true
  }));

  const badInputs: unknown[] = [
    [],
    tooMany,
    [{ did: 'bad-did', read: true, write: true }],
    [{ did: MEMBER_DID, read: 'yes', write: true }],
    [{ did: MEMBER_DID, read: true, write: 1 }]
  ];
  for (const input of badInputs) {
    await expectSpaceError(
      service.putMembers(authority, SPACE_URI, input as readonly SpaceMember[]),
      { kind: 'permanent', code: 'InvalidRequest' }
    );
  }

  const badDids: unknown[] = [[], tooMany.map((member) => member.did), ['bad-did']];
  for (const dids of badDids) {
    await expectSpaceError(service.removeMembers(authority, SPACE_URI, dids as readonly string[]), {
      kind: 'permanent',
      code: 'InvalidRequest'
    });
  }
  assert.equal(loadCount(), 0);
});

test('listSpaces paginates Pantry spaces, maps revisions, dedupes, and passes filters', async () => {
  const memberSpace = `at:space/${MEMBER_DID}/${PANTRY_SPACE_NSID}/${TID_B}`;
  const pages: unknown[] = [
    {
      spaces: [
        { $type: 'com.atproto.space.listSpaces#spaceView', space: SPACE_URI, spaceRev: TID_A },
        { $type: 'com.atproto.space.listSpaces#spaceView', space: memberSpace, repoRev: TID_B },
        { $type: 'com.atproto.space.listSpaces#spaceView', space: SPACE_URI, repoRev: '3jzfcijpj2z2c' }
      ],
      cursor: 'page-2'
    },
    { spaces: [{ space: memberSpace, repoRev: '3jzfcijpj2z2d' }] }
  ];
  const calls: CallRecord[] = [];
  const { service, sdk } = createServiceWithFake({
    calls,
    listSpaces: (agent, params, options) => {
      calls.push({ method: 'listSpaces.calls', args: [agent.did, params, options] });
      return pages.shift() ?? { spaces: [] };
    }
  });
  const controller = new AbortController();
  const listed = await service.listSpaces(makeAgent(), {
    spaceDid: AUTHORITY_DID,
    limit: 25,
    cursor: 'page-1',
    signal: controller.signal
  });
  assert.deepEqual(listed, [
    {
      uri: SPACE_URI,
      authority: AUTHORITY_DID,
      spaceType: PANTRY_SPACE_NSID,
      skey: TID_A,
      repoRev: null,
      spaceRev: TID_A
    },
    {
      uri: memberSpace,
      authority: MEMBER_DID,
      spaceType: PANTRY_SPACE_NSID,
      skey: TID_B,
      repoRev: TID_B,
      spaceRev: null
    }
  ]);
  const requests = calls.filter((call) => call.method === 'listSpaces.calls');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0]?.args[1], {
    spaceType: PANTRY_SPACE_NSID,
    spaceDid: AUTHORITY_DID,
    limit: 25,
    cursor: 'page-1'
  });
  assert.equal(
    (requests[0]?.args[2] as { signal?: AbortSignal } | undefined)?.signal,
    controller.signal
  );
  assert.deepEqual(requests[1]?.args[1], {
    spaceType: PANTRY_SPACE_NSID,
    spaceDid: AUTHORITY_DID,
    limit: 25,
    cursor: 'page-2'
  });
  assert.equal(typeof sdk.listSpaces, 'function');
});

test('listSpaces validates options and rejects malformed responses without network', async () => {
  const { service, calls } = createServiceWithFake({
    listSpaces: () => ({
      spaces: [{ space: `at:space/${AUTHORITY_DID}/com.example.other/${TID_A}` }]
    })
  });
  await expectSpaceError(() => service.listSpaces(makeAgent(), { limit: 0 }), {
    kind: 'permanent',
    code: 'InvalidRequest'
  });
  await expectSpaceError(() => service.listSpaces(makeAgent(), { limit: 101 }), {
    kind: 'permanent',
    code: 'InvalidRequest'
  });
  await expectSpaceError(() => service.listSpaces(makeAgent(), { spaceDid: 'not-a-did' }), {
    kind: 'permanent',
    code: 'InvalidRequest'
  });
  await expectSpaceError(() => service.listSpaces(makeAgent()), {
    kind: 'permanent',
    code: 'InvalidResponse'
  });
  assert.equal(calls.filter((call) => call.method === 'listSpaces').length, 1);

  for (const malformed of [
    null,
    {},
    { spaces: [null] },
    { spaces: [{ space: SPACE_URI, repoRev: 7 }] },
    { spaces: [{ space: SPACE_URI, spaceRev: false }] }
  ]) {
    const { service: badService } = createServiceWithFake({ listSpaces: () => malformed });
    await expectSpaceError(() => badService.listSpaces(makeAgent()), {
      kind: 'permanent',
      code: 'InvalidResponse'
    });
  }
});

test('selectPantrySpace prefers authority-owned spaces, then latest revision, with URI tie-break', () => {
  const ownedOld: ListedSpace = {
    ...parseSpaceUri(SPACE_URI),
    repoRev: null,
    spaceRev: TID_A
  };
  const ownedNew: ListedSpace = {
    ...parseSpaceUri(`at:space/${AUTHORITY_DID}/${PANTRY_SPACE_NSID}/3jzfcijpj2z2z`),
    repoRev: null,
    spaceRev: TID_B
  };
  const member: ListedSpace = {
    ...parseSpaceUri(`at:space/${MEMBER_DID}/${PANTRY_SPACE_NSID}/3jzfcijpj2z2m`),
    repoRev: '3jzfcijpj2z2y',
    spaceRev: null
  };
  assert.equal(selectPantrySpace([member, ownedOld], AUTHORITY_DID), ownedOld);
  assert.equal(selectPantrySpace([ownedOld, ownedNew, member], AUTHORITY_DID), ownedNew);
  assert.equal(selectPantrySpace([member], AUTHORITY_DID), member);
  assert.equal(selectPantrySpace([], AUTHORITY_DID), null);
  assert.equal(selectPantrySpace([member], 'bad-did'), null);
  const memberOld: ListedSpace = {
    ...parseSpaceUri(`at:space/${MEMBER_DID}/${PANTRY_SPACE_NSID}/${TID_A}`),
    repoRev: TID_A,
    spaceRev: null
  };
  const memberNew: ListedSpace = {
    ...parseSpaceUri(`at:space/${MEMBER_DID}/${PANTRY_SPACE_NSID}/${TID_B}`),
    repoRev: TID_B,
    spaceRev: null
  };
  assert.equal(selectPantrySpace([memberOld, memberNew], AUTHORITY_DID), memberNew);
  const tieA: ListedSpace = { ...memberOld, uri: `at:space/${MEMBER_DID}/${PANTRY_SPACE_NSID}/3jzfcijpj2z2a` };
  const tieB: ListedSpace = { ...memberNew, uri: `at:space/${MEMBER_DID}/${PANTRY_SPACE_NSID}/3jzfcijpj2z2b` };
  assert.equal(selectPantrySpace([tieB, { ...tieA, repoRev: TID_B }], AUTHORITY_DID)?.uri, tieA.uri);
});

test('listMembers maps member entries and passes options to the manager', async () => {
  const members = [
    { $type: 'com.atproto.memberspace.defs#member', did: MEMBER_DID, read: true, write: true },
    { $type: 'com.atproto.memberspace.defs#member', did: OTHER_DID, read: true, write: false }
  ];
  const { service, calls } = createServiceWithFake({ members });
  const controller = new AbortController();
  const listed = await service.listMembers(makeAgent(), SPACE_URI, {
    limit: 25,
    signal: controller.signal
  } satisfies ListMembersOptions);

  assert.deepEqual(listed, [
    { did: MEMBER_DID, read: true, write: true },
    { did: OTHER_DID, read: true, write: false }
  ]);
  assert.equal(Object.hasOwn(listed[0]!, '$type'), false);

  const openCall = calls.find((call) => call.method === 'SpaceManager.open');
  const options = openCall?.args[2] as { policies: readonly unknown[]; signal?: AbortSignal };
  assert.equal(options.signal, controller.signal);
  const membersCall = calls.find((call) => call.method === 'manager.members');
  assert.deepEqual(membersCall?.args[0], { limit: 25, signal: controller.signal });
});

test('listMembers rejects a non-memberspace manager with a typed policy error', async () => {
  const { service } = createServiceWithFake({ manager: { notAManager: true } });
  await expectSpaceError(service.listMembers(makeAgent(), SPACE_URI), {
    kind: 'permanent',
    code: 'UnsupportedPolicy'
  });
});

// ---------------------------------------------------------------------------
// Writer set mapping
// ---------------------------------------------------------------------------

test('listWriters maps repoWrite/repoRemoved entries, skips unknown types, and keeps last entry per DID', async () => {
  const dataA = new Uint8Array([4, 5, 6]);
  const writers = [
    {
      $type: 'com.atproto.space.defs#repoWrite',
      repo: AUTHORITY_DID,
      repoRev: TID_A,
      spaceRev: TID_A,
      data: new Uint8Array([1])
    },
    {
      $type: 'com.atproto.space.defs#repoRemoved',
      repo: OTHER_DID,
      spaceRev: TID_A
    },
    { $type: 'com.atproto.space.defs#futureEntry', repo: MEMBER_DID, spaceRev: TID_B },
    {
      $type: 'com.atproto.space.defs#repoWrite',
      repo: AUTHORITY_DID,
      repoRev: TID_B,
      spaceRev: TID_B,
      data: dataA
    },
    {
      $type: 'com.atproto.space.defs#repoWrite',
      repo: MEMBER_DID,
      repoRev: TID_A,
      spaceRev: TID_A,
      data: new Uint8Array([7])
    },
    {
      $type: 'com.atproto.space.defs#repoRemoved',
      repo: MEMBER_DID,
      spaceRev: TID_B
    }
  ];
  const { service, calls } = createServiceWithFake({ writers });
  const controller = new AbortController();
  const listed = await service.listWriters(makeAgent(OTHER_DID), SPACE_URI, {
    limit: 50,
    cursor: 'cursor-1',
    signal: controller.signal
  } satisfies ListWritersOptions);

  const byDid = new Map(listed.map((writer: SpaceWriter) => [writer.did, writer]));
  assert.deepEqual(byDid.get(AUTHORITY_DID), {
    did: AUTHORITY_DID,
    status: 'active',
    spaceRev: TID_B,
    repoRev: TID_B,
    data: dataA
  });
  assert.deepEqual(byDid.get(MEMBER_DID), {
    did: MEMBER_DID,
    status: 'removed',
    spaceRev: TID_B
  });
  assert.deepEqual(byDid.get(OTHER_DID), {
    did: OTHER_DID,
    status: 'removed',
    spaceRev: TID_A
  });
  assert.equal(listed.length, 3, 'unknown entry types are skipped and duplicates collapse');
  assert.equal(listed.some((writer) => 'repo' in writer), false, 'SDK fields are mapped away');

  const openCall = calls.find((call) => call.method === 'SpaceClient.openSpace');
  assert.equal((openCall?.args[2] as { agent: SpaceAgentLike }).agent.did, OTHER_DID);
  const writersCall = calls.find((call) => call.method === 'space.writers');
  assert.deepEqual(writersCall?.args[0], {
    limit: 50,
    cursor: 'cursor-1',
    signal: controller.signal
  });
});

test('listWriters rejects malformed known writer entries', async () => {
  const { service } = createServiceWithFake({
    writers: [{ $type: 'com.atproto.space.defs#repoWrite', repo: AUTHORITY_DID }]
  });
  await expectSpaceError(service.listWriters(makeAgent(), SPACE_URI), {
    kind: 'permanent',
    code: 'InvalidResponse'
  });
});

// ---------------------------------------------------------------------------
// SDK error normalization and adapter propagation
// ---------------------------------------------------------------------------

class XrpcResponseError extends Error {
  name = 'XrpcResponseError';
  readonly error: string;
  readonly response: { status: number };
  constructor(status: number, code: string, message = `${code} error`) {
    super(message);
    this.error = code;
    this.response = { status };
  }
  get status(): number {
    return this.response.status;
  }
  shouldRetry(): boolean {
    return [408, 425, 429, 500, 502, 503, 504, 522, 524].includes(this.status);
  }
}

class XrpcAuthenticationError extends XrpcResponseError {
  name = 'XrpcAuthenticationError';
  override shouldRetry(): boolean {
    return false;
  }
}

class XrpcInternalError extends Error {
  name = 'XrpcInternalError';
  readonly error = 'InternalServerError';
  constructor(message?: string, options?: ErrorOptions) {
    super(message, options);
  }
  shouldRetry(): boolean {
    return false;
  }
}

class XrpcFetchError extends XrpcInternalError {
  name = 'XrpcFetchError';
  private readonly retry: boolean;
  constructor(retry = true, cause?: unknown) {
    super(
      cause instanceof Error ? `Unexpected fetchHandler() error: ${cause.message}` : 'fetch failed',
      cause !== undefined ? { cause } : undefined
    );
    this.retry = retry;
  }
  override shouldRetry(): boolean {
    return this.retry;
  }
}

class XrpcInvalidResponseError extends Error {
  name = 'XrpcInvalidResponseError';
  readonly error = 'InvalidResponse';
  readonly response: { status: number };
  constructor(status: number) {
    super('invalid response');
    this.response = { status };
  }
  get status(): number {
    return this.response.status;
  }
  shouldRetry(): boolean {
    return [408, 425, 429, 500, 502, 503, 504, 522, 524].includes(this.status);
  }
}

class TokenRevokedError extends Error {
  readonly sub: string;
  constructor(sub: string, message = 'revoked') {
    super(message);
    this.sub = sub;
  }
}

class TokenRefreshError extends Error {
  readonly sub: string;
  constructor(sub: string, message = 'refresh failed') {
    super(message);
    this.sub = sub;
  }
}

class OAuthCallbackError extends Error {
  readonly params: URLSearchParams;
  readonly state?: string;
  constructor(params: URLSearchParams, message = 'callback failed') {
    super(message);
    this.params = params;
    this.state = params.get('state') ?? undefined;
  }
}

class AuthMethodUnsatisfiableError extends Error {}

class UnsupportedSpacePolicyError extends Error {
  readonly policy: { $type: string };
  constructor(policy: { $type: string }) {
    super('unsupported policy');
    this.policy = policy;
  }
}

class SpaceRepoVerificationError extends Error {}

class LexValidationError extends Error {
  readonly error = 'LexValidationError';
}

class OAuthResponseError extends Error {
  readonly response: { status: number };
  readonly payload: Record<string, unknown>;
  readonly error: string;
  readonly errorDescription?: string;
  constructor(status: number, error: string) {
    super(error);
    this.response = { status };
    this.payload = { error };
    this.error = error;
  }
  get status(): number {
    return this.response.status;
  }
}

class FetchRequestError extends Error {
  readonly statusCode = 0;
}

test('normalizeSpaceError maps SDK/OAuth/validation failures to typed kinds', () => {
  const cases: Array<{
    label: string;
    error: unknown;
    kind: SpaceErrorKind;
    code?: string;
    status?: number;
    retryable?: boolean;
  }> = [
    {
      label: '401 auth',
      error: new XrpcAuthenticationError(401, 'AuthenticationRequired'),
      kind: 'auth',
      code: 'AuthenticationRequired',
      status: 401,
      retryable: false
    },
    {
      label: 'NotAuthorized',
      error: new XrpcResponseError(403, 'NotAuthorized'),
      kind: 'authority',
      code: 'NotAuthorized',
      status: 403,
      retryable: false
    },
    {
      label: 'AccountNotAuthorized',
      error: new XrpcResponseError(403, 'AccountNotAuthorized'),
      kind: 'authority',
      code: 'AccountNotAuthorized'
    },
    {
      label: 'AppNotAuthorized',
      error: new XrpcResponseError(403, 'AppNotAuthorized'),
      kind: 'config',
      code: 'AppNotAuthorized',
      retryable: false
    },
    {
      label: 'invalid_scope OAuth response',
      error: new OAuthResponseError(400, 'invalid_scope'),
      kind: 'config',
      code: 'invalid_scope'
    },
    {
      label: 'rate limit code',
      error: new XrpcResponseError(429, 'RateLimitExceeded'),
      kind: 'rate-limit',
      code: 'RateLimitExceeded',
      status: 429,
      retryable: true
    },
    {
      label: 'rate limit status only',
      error: new XrpcResponseError(429, 'Unknown'),
      kind: 'rate-limit',
      status: 429,
      retryable: true
    },
    {
      label: '503 upstream',
      error: new XrpcResponseError(503, 'UpstreamFailure'),
      kind: 'transient',
      code: 'UpstreamFailure',
      status: 503,
      retryable: true
    },
    {
      label: 'SpaceAlreadyExists',
      error: new XrpcResponseError(409, 'SpaceAlreadyExists'),
      kind: 'conflict',
      code: 'SpaceAlreadyExists',
      retryable: false
    },
    {
      label: 'RecordAlreadyExists',
      error: new XrpcResponseError(400, 'RecordAlreadyExists'),
      kind: 'conflict',
      code: 'RecordAlreadyExists'
    },
    {
      label: 'SpaceNotFound',
      error: new XrpcResponseError(404, 'SpaceNotFound'),
      kind: 'permanent',
      code: 'SpaceNotFound',
      retryable: false
    },
    {
      label: 'SpaceDeleted',
      error: new XrpcResponseError(404, 'SpaceDeleted'),
      kind: 'permanent',
      code: 'SpaceDeleted'
    },
    {
      label: 'PolicyMismatch',
      error: new XrpcResponseError(400, 'PolicyMismatch'),
      kind: 'permanent',
      code: 'PolicyMismatch'
    },
    {
      label: 'UnsupportedPolicy',
      error: new XrpcResponseError(400, 'UnsupportedPolicy'),
      kind: 'permanent',
      code: 'UnsupportedPolicy'
    },
    {
      label: 'XrpcFetchError retryable',
      error: new XrpcFetchError(true),
      kind: 'transient',
      retryable: true
    },
    {
      label: 'XrpcFetchError permanent condition',
      error: new XrpcFetchError(false),
      kind: 'permanent',
      retryable: false
    },
    {
      label: 'XrpcFetchError wrapping TokenRefreshError',
      error: new XrpcFetchError(true, new TokenRefreshError(AUTHORITY_DID)),
      kind: 'session',
      code: 'TokenRefreshError',
      retryable: false
    },
    {
      label: 'XrpcFetchError wrapping TokenRevokedError',
      error: new XrpcFetchError(true, new TokenRevokedError(AUTHORITY_DID)),
      kind: 'session',
      code: 'TokenRevokedError',
      retryable: false
    },
    {
      label: 'XrpcFetchError wrapping token error shape without class name',
      error: new XrpcFetchError(true, Object.assign(new Error('expired'), { sub: AUTHORITY_DID })),
      kind: 'session',
      retryable: false
    },
    {
      label: 'XrpcFetchError wrapping session AuthError from the OAuth adapter',
      error: new XrpcFetchError(
        true,
        new AuthError({
          kind: 'session',
          code: 'not_signed_in',
          expectedSession: true,
          retryable: false,
          message: 'No active AT Protocol session'
        })
      ),
      kind: 'session',
      code: 'not_signed_in',
      retryable: false
    },
    {
      label: 'XrpcFetchError wrapping AuthMethodUnsatisfiableError message fallback',
      error: new XrpcFetchError(true, new Error('Failed to load private key')),
      kind: 'session',
      code: 'AuthMethodUnsatisfiableError',
      retryable: false
    },
    {
      label: 'XrpcFetchError wrapping OAuth invalid_grant',
      error: new XrpcFetchError(true, new OAuthResponseError(400, 'invalid_grant')),
      kind: 'session',
      code: 'invalid_grant',
      status: 400,
      retryable: false
    },
    {
      label: 'XrpcFetchError wrapping OAuth callback error',
      error: new XrpcFetchError(
        true,
        new OAuthCallbackError(
          new URLSearchParams({
            error: 'login_required',
            error_description: 'User must sign in again',
            state: 'state-1'
          })
        )
      ),
      kind: 'auth',
      code: 'login_required',
      retryable: false
    },
    {
      label: 'XrpcFetchError wrapping AbortError',
      error: new XrpcFetchError(true, Object.assign(new Error('aborted'), { name: 'AbortError' })),
      kind: 'transient',
      code: 'aborted',
      retryable: false
    },
    {
      label: 'XrpcFetchError wrapping AbortError DOMException',
      error: new XrpcFetchError(true, new DOMException('The operation was aborted', 'AbortError')),
      kind: 'transient',
      code: 'aborted',
      retryable: false
    },
    {
      label: 'XrpcFetchError walking nested cause chain',
      error: new XrpcFetchError(
        true,
        new Error('outer wrapper', { cause: new TokenRefreshError(AUTHORITY_DID) })
      ),
      kind: 'session',
      code: 'TokenRefreshError',
      retryable: false
    },
    {
      label: 'XrpcInternalError',
      error: new XrpcInternalError('internal'),
      kind: 'permanent',
      code: 'InternalServerError',
      retryable: false
    },
    {
      label: 'XrpcInvalidResponseError retryable 502',
      error: new XrpcInvalidResponseError(502),
      kind: 'transient',
      code: 'InvalidResponse',
      status: 502,
      retryable: true
    },
    {
      label: 'XrpcInvalidResponseError permanent 200',
      error: new XrpcInvalidResponseError(200),
      kind: 'permanent',
      code: 'InvalidResponse',
      status: 200,
      retryable: false
    },
    {
      label: 'TokenRevokedError',
      error: new TokenRevokedError(AUTHORITY_DID),
      kind: 'session',
      retryable: false
    },
    {
      label: 'token error shape without class name',
      error: Object.assign(new Error('expired'), { sub: AUTHORITY_DID }),
      kind: 'session',
      retryable: false
    },
    {
      label: 'AuthMethodUnsatisfiableError',
      error: new AuthMethodUnsatisfiableError('unsupported auth method'),
      kind: 'session'
    },
    {
      label: 'AuthMethodUnsatisfiableError message fallback',
      error: new Error('Client authentication method "none" no longer supported'),
      kind: 'session',
      code: 'AuthMethodUnsatisfiableError',
      retryable: false
    },
    {
      label: 'OAuth adapter session AuthError',
      error: new AuthError({
        kind: 'session',
        code: 'not_signed_in',
        expectedSession: true,
        retryable: false,
        message: 'No active AT Protocol session'
      }),
      kind: 'session',
      code: 'not_signed_in',
      retryable: false
    },
    {
      label: 'OAuth 429',
      error: new OAuthResponseError(429, 'RateLimitExceeded'),
      kind: 'rate-limit',
      status: 429,
      retryable: true
    },
    {
      label: 'OAuth 503',
      error: new OAuthResponseError(503, 'server_error'),
      kind: 'transient',
      status: 503,
      retryable: true
    },
    {
      label: 'OAuth invalid_grant',
      error: new OAuthResponseError(400, 'invalid_grant'),
      kind: 'session',
      code: 'invalid_grant'
    },
    {
      label: 'FetchRequestError',
      error: new FetchRequestError('network down'),
      kind: 'transient',
      retryable: true
    },
    {
      label: 'UnsupportedSpacePolicyError',
      error: new UnsupportedSpacePolicyError({ $type: 'com.atproto.personalspace.policy' }),
      kind: 'permanent',
      code: 'UnsupportedPolicy'
    },
    {
      label: 'SpaceRepoVerificationError',
      error: new SpaceRepoVerificationError('bad mac'),
      kind: 'permanent',
      code: 'SpaceRepoVerificationError'
    },
    {
      label: 'LexValidationError',
      error: new LexValidationError('invalid record'),
      kind: 'permanent',
      code: 'LexValidationError'
    },
    {
      label: 'programmer TypeError',
      error: new TypeError('Agent must be authenticated'),
      kind: 'permanent',
      code: 'InvalidRequest'
    },
    {
      label: 'AbortError',
      error: Object.assign(new Error('aborted'), { name: 'AbortError' }),
      kind: 'transient',
      code: 'aborted',
      retryable: false
    },
    {
      label: 'unknown error',
      error: new Error('boom'),
      kind: 'permanent',
      retryable: false
    }
  ];

  for (const testCase of cases) {
    const normalized = normalizeSpaceError(testCase.error);
    assert.ok(normalized instanceof SpaceError, testCase.label);
    assert.equal(normalized.kind, testCase.kind, testCase.label);
    if (testCase.code !== undefined) assert.equal(normalized.code, testCase.code, testCase.label);
    if (testCase.status !== undefined) {
      assert.equal(normalized.status, testCase.status, testCase.label);
    }
    if (testCase.retryable !== undefined) {
      assert.equal(normalized.retryable, testCase.retryable, testCase.label);
    }
    assert.equal(normalized.cause, testCase.error, testCase.label);
  }
});

test('normalizeSpaceError classifies minified/shape-only XRPC failures', () => {
  const rateLimited = normalizeSpaceError({
    error: 'RateLimitExceeded',
    response: { status: 429 },
    message: 'slow down',
    shouldRetry: () => true
  });
  assert.equal(rateLimited.kind, 'rate-limit');
  assert.equal(rateLimited.code, 'RateLimitExceeded');
  assert.equal(rateLimited.retryable, true);

  const appNotAuthorized = normalizeSpaceError({
    error: 'AppNotAuthorized',
    response: { status: 403 },
    message: 'app not allowed',
    shouldRetry: () => false
  });
  assert.equal(appNotAuthorized.kind, 'config');

  const missing = normalizeSpaceError({
    error: 'SpaceNotFound',
    response: { status: 404 },
    shouldRetry: () => false
  });
  assert.equal(missing.kind, 'permanent');
  assert.equal(missing.code, 'SpaceNotFound');
});

test('normalizeSpaceError returns an existing SpaceError unchanged and isSpaceError narrows', () => {
  const original = new SpaceError({ kind: 'conflict', code: 'SpaceAlreadyExists', message: 'exists' });
  assert.equal(normalizeSpaceError(original), original);
  assert.equal(isSpaceError(original), true);
  assert.equal(isSpaceError(new Error('other')), false);
});

test('adapter maps backend failures to typed SpaceErrors', async () => {
  const conflict = createServiceWithFake({
    createSpaceResult: () => {
      throw new XrpcResponseError(409, 'SpaceAlreadyExists');
    }
  });
  await expectSpaceError(conflict.service.createSpace(makeAgent()), {
    kind: 'conflict',
    code: 'SpaceAlreadyExists'
  });

  const appNotAuthorized = createServiceWithFake({
    createSpaceResult: () => {
      throw new XrpcResponseError(403, 'AppNotAuthorized');
    }
  });
  await expectSpaceError(appNotAuthorized.service.createSpace(makeAgent()), {
    kind: 'config',
    code: 'AppNotAuthorized'
  });

  const rateLimited = createServiceWithFake({
    manager: {
      async putMembers() {
        throw new XrpcResponseError(429, 'RateLimitExceeded');
      }
    }
  });
  await expectSpaceError(
    rateLimited.service.putMembers(makeAgent(), SPACE_URI, [{ did: MEMBER_DID, read: true, write: true }]),
    { kind: 'rate-limit', code: 'RateLimitExceeded', retryable: true }
  );

  const transientWriters = createServiceWithFake({
    openSpace: () => {
      throw new XrpcFetchError(true);
    }
  });
  await expectSpaceError(transientWriters.service.listWriters(makeAgent(), SPACE_URI), {
    kind: 'transient',
    retryable: true
  });

  const missingSpace = createServiceWithFake({
    openSpace: () => {
      throw new XrpcResponseError(404, 'SpaceNotFound');
    }
  });
  await expectSpaceError(missingSpace.service.listWriters(makeAgent(), SPACE_URI), {
    kind: 'permanent',
    code: 'SpaceNotFound'
  });

  const unsupportedPolicy = createServiceWithFake({
    manager: {
      async members() {
        throw new UnsupportedSpacePolicyError({ $type: 'com.atproto.personalspace.policy' });
      }
    }
  });
  const originalOpen = unsupportedPolicy.sdk.SpaceManager.open;
  unsupportedPolicy.sdk.SpaceManager.open = async () => {
    throw new UnsupportedSpacePolicyError({ $type: 'com.atproto.personalspace.policy' });
  };
  await expectSpaceError(unsupportedPolicy.service.listMembers(makeAgent(), SPACE_URI), {
    kind: 'permanent',
    code: 'UnsupportedPolicy'
  });
  unsupportedPolicy.sdk.SpaceManager.open = originalOpen;
});

test('a failed SDK load resets the cache and maps to a permanent error', async () => {
  let attempts = 0;
  const fake = createFakeSdk({ writers: [] });
  const service = createSpaceService({
    loadSdk: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('chunk load failed');
      return fake.sdk;
    }
  });
  await expectSpaceError(service.listWriters(makeAgent(), SPACE_URI), { kind: 'permanent' });
  assert.equal(attempts, 1);
  await service.listWriters(makeAgent(), SPACE_URI);
  assert.equal(attempts, 2);
  await service.listWriters(makeAgent(), SPACE_URI);
  assert.equal(attempts, 2);
});

test('isValidTid agrees with TID space keys used in tests', () => {
  assert.equal(isValidTid(TID_A), true);
  assert.equal(isValidTid(TID_B), true);
  assert.equal(isValidTid('not-a-tid'), false);
});
