import type { CallToolResult } from '@modelcontextprotocol/server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { parseCloudBrains, requestCloudBrainList } from './cloud.ts';
import { dispatchFederatedTool, listFederatedBrains } from './dispatch.ts';
import { FederatedBrainError } from './errors.ts';

function answeredById({
  threadId,
  messages,
  ...thread
}: {
  readonly threadId: string;
  readonly messages: readonly { readonly messageId: string }[];
}) {
  return {
    ...thread,
    id: threadId,
    messages: messages.map(({ messageId, ...message }) => ({
      ...message,
      id: messageId,
    })),
  };
}

test('a cloud brain listed through a gateway keeps its real id across a rename', async () => {
  const listing = (qualifiedName: string) =>
    parseCloudBrains({
      content: [],
      structuredContent: { brains: [{ id: 'project-1', qualifiedName }] },
    }).projects;
  const ids = await Promise.all(
    ['acme/wine', 'acme/vino'].map(async (name) => {
      const projects = listing(name);
      const result = await listFederatedBrains({
        list: async () => projects,
        current: async () => projects[0],
        call: vi.fn(),
      });
      return result.structuredContent?.brains;
    }),
  );

  expect(ids).toEqual([
    [
      {
        id: 'project-1',
        name: 'wine',
        displayName: 'wine',
        qualifiedName: 'acme/wine',
        pinned: true,
      },
    ],
    [
      {
        id: 'project-1',
        name: 'vino',
        displayName: 'vino',
        qualifiedName: 'acme/vino',
        pinned: true,
      },
    ],
  ]);
});

test.each([
  { op: { kind: 'list' }, retryable: true },
  { op: { kind: 'get', threadId: 'thread-1' }, retryable: true },
  { op: { kind: 'delete', threadId: 'thread-1' }, retryable: false },
])(
  'cancelling a forwarded comments $op.kind reports retryable $retryable',
  async ({ op, retryable }) => {
    const controller = new AbortController();
    const result = await dispatchFederatedTool(
      {
        list: async () => [{ id: 'project-1', scope: 'acme', name: 'wine' }],
        call: async (_project, { signal }) => {
          controller.abort();
          throw signal.reason;
        },
      },
      {
        tool: 'comments',
        arguments: { brain: 'acme/wine', op },
        signal: controller.signal,
        client: undefined,
      },
    );

    expect(result.structuredContent).toMatchObject({
      error: { code: 'api-cancelled', retryable },
    });
  },
);

test('a relayed Cloud brain list keeps each brain description it carries and leaves out an empty one', async () => {
  const { projects } = parseCloudBrains({
    content: [],
    structuredContent: {
      brains: [
        {
          id: 'brain-1',
          name: 'payments',
          displayName: 'Payments',
          description: 'Runbooks and on-call notes for payments',
          qualifiedName: 'acme/payments',
        },
        { id: 'brain-2', name: 'notes', description: '', qualifiedName: 'acme/notes' },
      ],
    },
  });
  const result = await listFederatedBrains({ list: async () => projects, call: vi.fn() });

  expect(result.structuredContent?.brains).toEqual([
    { id: 'brain-2', name: 'notes', displayName: 'notes', qualifiedName: 'acme/notes' },
    {
      id: 'brain-1',
      name: 'payments',
      displayName: 'Payments',
      description: 'Runbooks and on-call notes for payments',
      qualifiedName: 'acme/payments',
    },
  ]);
});

test('fills a brain-wide comment page from a project server on the previous code, in its structured and text results', async () => {
  const thread = {
    threadId: 'thread-1',
    docId: 'doc-1',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: 'person-1',
    status: 'open',
    createdAt: 1,
    createdAtIso: new Date(1).toISOString(),
    messages: [
      {
        messageId: 'message-1',
        threadId: 'thread-1',
        createdBy: 'person-1',
        body: 'hello',
        createdAt: 1,
        createdAtIso: new Date(1).toISOString(),
      },
    ],
  };
  const older = { items: [thread], nextCursor: null };
  const projects = {
    list: async () => [{ id: 'project-1', scope: 'acme', name: 'wine' }],
    call: async (): Promise<CallToolResult> => ({
      content: [{ type: 'text', text: JSON.stringify(older) }],
      structuredContent: older,
    }),
  };
  const result = await dispatchFederatedTool(projects as never, {
    tool: 'comments',
    arguments: { brain: 'acme/wine', op: { kind: 'list' } },
    signal: new AbortController().signal,
  });

  const filled = {
    items: [answeredById(thread)],
    nextCursor: null,
  };
  expect(result.structuredContent).toEqual(filled);
  const [text] = result.content as { type: string; text: string }[];
  expect(JSON.parse(text?.text ?? '{}')).toEqual(filled);
});

const RECORDED_AT = '2026-12-04T10:00:00.000Z';
const FILE_VERSION = {
  version: `aver_${'1'.repeat(26)}`,
  name: 'diagram.png',
  etag: '"older"',
  size: 3,
  contentType: 'image/png',
  assetClass: 'png',
  source: 'upload',
  current: false,
  restoredFrom: null,
};
const RESTORED = { version: FILE_VERSION.version, etag: '"restored"' };
const ASSET_ID = 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2';

test.each([
  {
    op: { kind: 'list_asset', assetId: ASSET_ID },
    older: { items: [{ ...FILE_VERSION, timestamp: RECORDED_AT }], nextCursor: 'cursor-2' },
    advertised: { items: [{ ...FILE_VERSION, createdAt: RECORDED_AT }], nextCursor: 'cursor-2' },
  },
  {
    op: { kind: 'get_asset', assetId: ASSET_ID, version: FILE_VERSION.version },
    older: { ...FILE_VERSION, timestamp: RECORDED_AT },
    advertised: { ...FILE_VERSION, createdAt: RECORDED_AT },
  },
  {
    op: { kind: 'restore_asset', assetId: ASSET_ID, version: FILE_VERSION.version, ifMatch: '"e"' },
    older: { ...RESTORED, timestamp: RECORDED_AT },
    advertised: { ...RESTORED, restoredAt: RECORDED_AT },
  },
  {
    op: { kind: 'list_document', docName: 'notes' },
    older: { items: [{ version: 'v3', timestamp: RECORDED_AT }], nextCursor: null },
    advertised: { items: [{ version: 'v3', timestamp: RECORDED_AT }], nextCursor: null },
  },
])(
  'answers versions $op.kind from a brain on the previous code with the time names the tool advertises, in its structured and text results, beside its notices',
  async ({ op, older, advertised }) => {
    const notice = { type: 'text' as const, text: 'Folder sync stopped for wine.' };
    const projects = {
      list: async () => [{ id: 'project-1', scope: 'acme', name: 'wine' }],
      call: async (): Promise<CallToolResult> => ({
        content: [{ type: 'text', text: JSON.stringify(older) }, notice],
        structuredContent: older,
      }),
    };
    const result = await dispatchFederatedTool(projects as never, {
      tool: 'versions',
      arguments: { brain: 'acme/wine', op },
      signal: new AbortController().signal,
    });

    expect(result.structuredContent).toEqual(advertised);
    const [text, ...rest] = result.content as { type: string; text: string }[];
    expect(JSON.parse(text?.text ?? '{}')).toEqual(advertised);
    expect(rest).toEqual([notice]);
  },
);

test('reads a relayed thread from a project server on the previous code as the listed thread, for reads and thread writes alike', async () => {
  const thread = {
    threadId: 'thread-1',
    docId: 'doc-1',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: 'person-1',
    status: 'open',
    createdAt: 1,
    createdAtIso: new Date(1).toISOString(),
    messages: [
      {
        messageId: 'message-1',
        threadId: 'thread-1',
        createdBy: 'person-1',
        body: 'hello',
        createdAt: 1,
        createdAtIso: new Date(1).toISOString(),
      },
    ],
  };
  const brainSkills = { hint: 'Read the brain skills before editing.' };
  const notice = { type: 'text' as const, text: 'Folder sync stopped for wine.' };
  const older = { thread, brainSkills };
  const projects = {
    list: async () => [{ id: 'project-1', scope: 'acme', name: 'wine' }],
    call: async (): Promise<CallToolResult> => ({
      content: [{ type: 'text', text: JSON.stringify(older) }, notice],
      structuredContent: older,
    }),
  };
  const relay = (op: Record<string, unknown>) =>
    dispatchFederatedTool(projects as never, {
      tool: 'comments',
      arguments: { brain: 'acme/wine', op },
      signal: new AbortController().signal,
    });
  const filled = {
    ...answeredById(thread),
  };

  const blocks = (result: CallToolResult) =>
    (result.content as { type: string; text: string }[]).map((block, index) =>
      index === 0 ? JSON.parse(block.text) : block,
    );

  const read = await relay({ kind: 'get', threadId: 'thread-1' });
  expect(read.structuredContent).toEqual({ ...filled, brainSkills });
  expect(blocks(read)).toEqual([{ ...filled, brainSkills }, notice]);
  const resolved = await relay({ kind: 'update', threadId: 'thread-1', status: 'resolved' });
  expect(resolved.structuredContent).toEqual({ ...filled, brainSkills });
  expect(blocks(resolved)).toEqual([{ ...filled, brainSkills }, notice]);
});

const EXISTING_ASSET_ANSWER = {
  kind: 'existing_asset',
  asset: {
    kind: 'asset',
    id: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2',
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path: 'x.png',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    size: 1,
    contentType: 'image/png',
    assetClass: 'png',
    mediaKind: 'image',
    sha256: null,
    etag: '"etag-1"',
    executable: false,
    status: 'complete',
    assetReason: null,
  },
  uploadId: null,
  requestId: null,
  pageUrl: null,
};

const CAPACITY = {
  state: 'nearFull',
  usedBytes: 95,
  stopBytes: 100,
  resumeBelowBytes: 85,
  message: 'Near the limit.',
};

test.each([
  {
    tool: 'comments',
    op: { kind: 'delete', threadId: 'thread-1' },
    earlier: { threadId: 'thread-1' },
    expected: { threadId: 'thread-1' },
  },
  {
    tool: 'upload',
    op: { kind: 'create', name: 'x.png', size: 1 },
    earlier: { kind: 'upload', id: 'upload-1' },
    expected: { kind: 'upload', id: 'upload-1', pageUrl: null },
  },
  {
    tool: 'upload',
    op: { kind: 'create', name: 'x.png', size: 1 },
    earlier: EXISTING_ASSET_ANSWER,
    expected: EXISTING_ASSET_ANSWER,
  },
  {
    tool: 'comments',
    op: { kind: 'delete', threadId: 'thread-1' },
    earlier: { error: { code: 'storage-full', data: { capacity: CAPACITY } } },
    expected: { error: { code: 'storage-full', data: { capacity: CAPACITY } } },
  },
  {
    tool: 'exec',
    op: undefined,
    earlier: { exitCode: 0, capacity: CAPACITY },
    expected: { exitCode: 0, capacity: CAPACITY },
  },
])(
  'relays earlier $tool $op.kind responses with the warning fields that operation advertises',
  async ({ tool, op, earlier, expected }) => {
    const notice = { type: 'text' as const, text: 'Folder sync stopped for wine.' };
    const result = await dispatchFederatedTool(
      {
        list: async () => [{ id: 'project-1', scope: 'acme', name: 'wine' }],
        call: async () => ({
          content: [{ type: 'text', text: JSON.stringify(earlier) }, notice],
          structuredContent: earlier,
        }),
      },
      {
        tool,
        arguments: { brain: 'acme/wine', ...(op === undefined ? {} : { op }) },
        signal: new AbortController().signal,
      },
    );

    expect(result.structuredContent).toEqual(expected);
    const [first, ...rest] = result.content;
    expect(first?.type === 'text' ? JSON.parse(first.text) : first).toEqual(expected);
    expect(rest).toEqual([notice]);
  },
);

test("a Cloud brain list that failed keeps the Cloud's advice, such as how long an overload asks to wait", () => {
  const listed = (error: Record<string, unknown>) => {
    try {
      parseCloudBrains({ content: [], structuredContent: { error } });
    } catch (thrown) {
      if (thrown instanceof FederatedBrainError) return thrown.detail;
    }
    throw new Error('the list was not refused');
  };
  expect(
    listed({
      code: 'api-overloaded',
      message: 'OpenKnowledge Cloud is overloaded. Wait 13 seconds, then try again.',
      retryable: true,
    }),
  ).toEqual({
    code: 'api-overloaded',
    message:
      'The Cloud brain list could not be read. OpenKnowledge Cloud is overloaded. Wait 13 seconds, then try again.',
    retryable: true,
  });
  expect(listed({ code: 'bad-listing', retryable: false })).toEqual({
    code: 'internal',
    message:
      "The Cloud brain list could not be read. Retry after checking OpenKnowledge Cloud. The answer's code `bad-listing` is not one this version of OpenKnowledge knows.",
    retryable: false,
  });
  expect(listed({ code: 'api-rate-limited', message: 'Wait 5 seconds.', retryable: true })).toEqual(
    {
      code: 'rate-limited',
      message: 'The Cloud brain list could not be read. Wait 5 seconds.',
      retryable: true,
    },
  );
  expect(listed({ code: 'internal', retryable: false })).toEqual({
    code: 'internal',
    message: 'The Cloud brain list could not be read. Retry after checking OpenKnowledge Cloud.',
    retryable: false,
  });
});

function refusedListing(
  result: Parameters<typeof parseCloudBrains>[0],
  options?: Parameters<typeof parseCloudBrains>[1],
) {
  try {
    parseCloudBrains(result, options);
  } catch (thrown) {
    if (thrown instanceof FederatedBrainError) return thrown.detail;
  }
  throw new Error('the list was not refused');
}

test('a Cloud brain list the API refused keeps the HTTP status it relayed', () => {
  expect(
    refusedListing({
      content: [],
      structuredContent: {
        error: { code: 'forbidden', status: 403, message: 'Refused.', retryable: false },
      },
    }),
  ).toEqual({
    code: 'forbidden',
    status: 403,
    message: 'The Cloud brain list could not be read. Refused.',
    retryable: false,
  });
});

test('a Cloud brain list that cannot be read is unreadable and not retryable, like every api-unreadable', () => {
  for (const structuredContent of [{ brains: 'none' }, { brains: [{ qualifiedName: 'acme/' }] }])
    expect(refusedListing({ content: [], structuredContent }, { strict: true })).toEqual({
      code: 'api-unreadable',
      message: 'Cloud returned an invalid brain list. Tell the user rather than retrying.',
      retryable: false,
    });
});

const LIST_FACT = /brain list could not be read/gi;

test('a Cloud brain list this computer could not read says so once, then what to do', async () => {
  const detail = refusedListing(
    await requestCloudBrainList(
      async () => new Response(null, { status: 404 }),
      { resource: 'https://cloud.invalid/mcp', token: 'token' },
      'local_mcp',
      AbortSignal.timeout(5_000),
    ),
  );
  expect(detail.code).toBe('cloud-unavailable');
  expect(detail.message.match(LIST_FACT)).toHaveLength(1);
  expect(detail.message).toContain('Retry after checking OpenKnowledge Cloud.');
});

test('a brain list failure the Cloud relays says so once, then gives the Cloud advice', () => {
  const relayed =
    'The brain list could not be read, so nothing ran. OpenKnowledge Cloud is overloaded. Wait 13 seconds, then try again.';
  const detail = refusedListing({
    content: [],
    structuredContent: { error: { code: 'api-overloaded', message: relayed, retryable: true } },
  });
  expect(detail).toEqual({ code: 'api-overloaded', message: relayed, retryable: true });
  expect(detail.message.match(LIST_FACT)).toHaveLength(1);
});

test('a list failure an older Cloud words with the earlier name is relayed as it said, not prefixed again', () => {
  const relayed =
    'The project list could not be read, so nothing ran. OpenKnowledge Cloud is overloaded. Wait 13 seconds, then try again.';
  const detail = refusedListing({
    content: [],
    structuredContent: { error: { code: 'api-overloaded', message: relayed, retryable: true } },
  });
  expect(detail).toEqual({ code: 'api-overloaded', message: relayed, retryable: true });
});

test('a listed Cloud brain carries the browser link that opens it', async () => {
  const { projects } = parseCloudBrains({
    content: [],
    structuredContent: {
      brains: [
        { id: 'project-1', qualifiedName: 'acme/wine', url: 'https://cloud.example/acme/wine/' },
      ],
    },
  });
  const result = await listFederatedBrains({ list: async () => projects, call: vi.fn() });
  expect(result.structuredContent?.brains).toEqual([
    {
      id: 'project-1',
      name: 'wine',
      displayName: 'wine',
      qualifiedName: 'acme/wine',
      url: 'https://cloud.example/acme/wine/',
    },
  ]);
});

test('every listed brain carries its display name beside the alias it is selected by', async () => {
  const { projects } = parseCloudBrains({
    content: [],
    structuredContent: {
      brains: [
        { id: 'project-1', displayName: 'Wine cellar', qualifiedName: 'acme/wine' },
        { id: 'project-2', qualifiedName: 'acme/beer' },
      ],
    },
  });
  const local = {
    id: 'brn_local',
    scope: 'projects',
    name: 'notes',
    displayName: 'My notes',
  };
  const result = await listFederatedBrains({
    list: async () => [...projects, local],
    call: vi.fn(),
  });
  expect(result.structuredContent?.brains).toEqual([
    { id: 'project-2', name: 'beer', displayName: 'beer', qualifiedName: 'acme/beer' },
    { id: 'project-1', name: 'wine', displayName: 'Wine cellar', qualifiedName: 'acme/wine' },
    { id: 'brn_local', name: 'notes', displayName: 'My notes', qualifiedName: 'projects/notes' },
  ]);
});

test('a brain that could not be looked up answers its own error, with standing notices beside it once', async () => {
  const cloudNotice = 'Cloud brains are not listed: OpenKnowledge Cloud answered: Update the app.';
  const folderNotice = 'The folder at /tmp/hi is no longer the imported brain.';
  const message = `\`acme/wine\` could not be looked up, so nothing ran. ${cloudNotice}`;
  const standing = [folderNotice, cloudNotice];
  const call = vi.fn();
  const result = await dispatchFederatedTool(
    {
      list: async () => [],
      call,
      resolve: async () => ({
        ok: false,
        error: { code: 'client-outdated', message, retryable: false },
      }),
      notices: (selector) => (selector === 'acme/wine' ? [cloudNotice] : standing),
      takeNotices: () => standing,
    },
    {
      tool: 'exec',
      arguments: { brain: 'acme/wine', command: 'cat a.md' },
      client: undefined,
      signal: new AbortController().signal,
    },
  );
  expect(call).not.toHaveBeenCalled();
  expect(result.structuredContent).toEqual({
    error: { code: 'client-outdated', message, retryable: false },
  });
  expect(result.content.slice(1)).toEqual([{ type: 'text', text: folderNotice }]);
});

test('a bare name that could not be looked up carries its own notice in the error, not beside it', async () => {
  const cloudNotice = 'Cloud brains are not listed: OpenKnowledge Cloud answered: Update the app.';
  const folderNotice = 'The folder at /tmp/wine is no longer the imported brain.';
  const message = `\`wine\` could not be looked up, so nothing ran. ${cloudNotice}`;
  const standing = [folderNotice, cloudNotice];
  const result = await dispatchFederatedTool(
    {
      list: async () => [],
      call: vi.fn(),
      resolve: async () => ({
        ok: false,
        error: { code: 'client-outdated', message, retryable: false },
      }),
      notices: () => standing,
      takeNotices: () => standing,
    },
    {
      tool: 'exec',
      arguments: { brain: 'wine', command: 'cat a.md' },
      client: undefined,
      signal: new AbortController().signal,
    },
  );
  expect(result.structuredContent).toEqual({
    error: { code: 'client-outdated', message: `${message} ${folderNotice}`, retryable: false },
  });
  expect(result.content.slice(1)).toEqual([]);
});

test('Cloud refusing this computer’s sign-in tells the agent to open the running app and sign in', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
  onTestFinished(() => vi.unstubAllEnvs());
  const detail = refusedListing(
    await requestCloudBrainList(
      async () => new Response(null, { status: 401 }),
      { resource: 'https://cloud.invalid/mcp', token: 'token' },
      'local_mcp',
      AbortSignal.timeout(5_000),
      { boundedErrors: true },
    ),
  );
  expect(detail).toMatchObject({
    code: 'cloud-sign-in-refused',
    message:
      'The Cloud brain list could not be read. Cloud refused this computer’s sign-in (HTTP 401). Open OpenKnowledge Beta and sign in, then retry.',
  });
});
