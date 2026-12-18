import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  createPublicApiClient,
  documentCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, test, vi } from 'vitest';
import { VIEW_ONLY_ACCESS } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { subscribeUnreadablePublicApiAnswers } from '@/lib/public-api-failure';
import {
  type BrainAccessClassification,
  brainAccessPermissions,
  readBrainAccess,
} from './brain-access';

function withRetryAfter(response: Response, seconds: string): Response {
  const headers = new Headers(response.headers);
  headers.set('retry-after', seconds);
  return new Response(response.body, { status: response.status, headers });
}

const cloudBrainId = '11111111-2222-4333-8444-555555555555';
const brainFields = {
  id: cloudBrainId,
  kind: 'cloud',
  workspaceId: '33333333-2222-4333-8444-555555555555',
  name: 'Project',
  alias: 'project',
  description: '',
  audience: 'team',
  status: 'ready',
  origin: null,
  url: null,
  collabUrl: null,
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  lastOpenedAt: null,
  owners: [],
};
const brain = {
  ...brainFields,
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
};
const file = {
  kind: 'document',
  id: '22222222-2222-4333-8444-555555555555',
  brainId: cloudBrainId,
  path: 'notes/shared file.md',
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  title: 'Shared file',
  documentType: 'markdown',
  size: 12,
  version: '1.4',
  executable: false,
  ...documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }),
};
const BRAIN_READ = '/v1/workspaces/team/brains/project';
const DOCUMENT_LOOKUP = '/v1/workspaces/team/brains/project/documents/lookup';
const input = {
  workspaceId: 'team',
  brainId: 'project',
  principalId: 'reader',
  path: storedDocumentPath('notes/shared file.md'),
};

function error(status: number, data?: { resource: 'brain' | 'document' }) {
  return Response.json(
    {
      code:
        status === 401
          ? 'UNAUTHORIZED'
          : status === 404
            ? 'NOT_FOUND'
            : status === 403
              ? 'FORBIDDEN'
              : 'INTERNAL_SERVER_ERROR',
      message: 'Unavailable',
      ...(data === undefined ? {} : { data }),
    },
    { status },
  );
}
function client(
  brainAnswer: () => Response | Promise<Response>,
  fileAnswer = () => Response.json(file),
) {
  const requests: URL[] = [];
  return {
    requests,
    api: createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://app.example.test',
      validation: 'full',
      projectWorkspace: 'team',
      fetch: async (url) => {
        const target = new URL(url);
        requests.push(target);
        return target.pathname === DOCUMENT_LOOKUP ? fileAnswer() : brainAnswer();
      },
    }),
  };
}

describe('brain access classification', () => {
  test.each([
    ['plain text', () => new Response('Gateway refusal', { status: 401 })],
    [
      'HTML',
      () =>
        new Response('<h1>Unauthorized</h1>', {
          status: 401,
          headers: { 'content-type': 'text/html' },
        }),
    ],
    [
      'invalid JSON',
      () => new Response('{', { status: 401, headers: { 'content-type': 'application/json' } }),
    ],
    [
      'wrong content type',
      () =>
        new Response(JSON.stringify({ code: 'UNAUTHORIZED', message: 'Unavailable' }), {
          status: 401,
          headers: { 'content-type': 'text/plain' },
        }),
    ],
    [
      'different API error',
      () =>
        Response.json({ code: 'INTERNAL_SERVER_ERROR', message: 'Unavailable' }, { status: 401 }),
    ],
  ] as const)('keeps a %s 401 retryable at brain and file entry', async (_kind, answer) => {
    const membership = client(answer);
    expect(
      await readBrainAccess(membership.api, input, new AbortController().signal),
    ).toMatchObject({
      kind: 'unavailable',
    });
    const fileLookup = client(() => error(404), answer);
    expect(
      await readBrainAccess(fileLookup.api, input, new AbortController().signal),
    ).toMatchObject({
      kind: 'unavailable',
    });
    expect(fileLookup.requests).toHaveLength(2);
  });
  test('opens a member with the returned brain identity and permissions', async () => {
    const { api } = client(() => Response.json(brain));
    expect(await readBrainAccess(api, input, new AbortController().signal)).toEqual({
      kind: 'member',
      brain,
      principalId: 'reader',
    });
  });
  test('asks for the brain and for the document at the address at the same time', async () => {
    const brainAnswer = Promise.withResolvers<Response>();
    const { api, requests } = client(() => brainAnswer.promise);
    const reading = readBrainAccess(api, input, new AbortController().signal);
    await vi.waitFor(() =>
      expect(requests.map((url) => url.pathname).toSorted()).toEqual([BRAIN_READ, DOCUMENT_LOOKUP]),
    );
    brainAnswer.resolve(error(404));
    expect(await reading).toMatchObject({ kind: 'file', documentId: file.id });
  });
  test.each([
    ['an editor', 'editor', false, { canEdit: true, canComment: true }],
    ['a viewer', 'viewer', false, { canEdit: false, canComment: false }],
    ['an owner in a read-only workspace', 'owner', true, { canEdit: false, canComment: false }],
  ] as const)(
    "gives %s the edit and comment access the brain read's capabilities name",
    async (_who, role, workspaceReadOnly, expected) => {
      const answer = {
        ...brainFields,
        ...brainCapabilities({ kind: 'role', role, workspaceReadOnly }),
      };
      const { api } = client(() => Response.json(answer));
      const access = await readBrainAccess(api, input, new AbortController().signal);
      expect(access).toMatchObject({ kind: 'member' });
      expect(brainAccessPermissions(access)).toEqual(expected);
    },
  );
  test('answers a brain still being set up as setting up, with no access to its content', async () => {
    const pending = {
      ...brainFields,
      status: 'pending',
      ...brainCapabilities({ kind: 'setting_up' }),
    };
    const { api } = client(() => Response.json(pending));
    const access = await readBrainAccess(api, input, new AbortController().signal);
    expect(access).toEqual({ kind: 'setting-up', brain: pending, principalId: 'reader' });
    expect(brainAccessPermissions(access)).toEqual(VIEW_ONLY_ACCESS);
  });
  test('refuses a brain still reopening after its account came back, as it did before reopening brains were listed', async () => {
    const reopening = {
      ...brainFields,
      status: 'reopening',
      ...brainCapabilities({ kind: 'reopening' }),
    };
    const { api, requests } = client(() => Response.json(reopening));
    const access = await readBrainAccess(
      api,
      { ...input, path: null },
      new AbortController().signal,
    );
    expect(access).toEqual({ kind: 'none' });
    expect(brainAccessPermissions(access)).toEqual(VIEW_ONLY_ACCESS);
    expect(requests).toHaveLength(1);
  });
  test.each([403, 404])(
    'admits the file at the address when the brain read refuses (%i)',
    async (status) => {
      const { api } = client(() => error(status));
      expect(await readBrainAccess(api, input, new AbortController().signal)).toMatchObject({
        kind: 'file',
        brainId: cloudBrainId,
        documentId: file.id,
        principalId: 'reader',
      });
    },
  );
  test('asks for the file at the exact path the address names, extension and all', async () => {
    const { api, requests } = client(() => error(404));
    await readBrainAccess(api, input, new AbortController().signal);
    const lookup = requests.find((url) => url.pathname === DOCUMENT_LOOKUP);
    expect(lookup?.search).toBe('?path=notes%2Fshared+file.md');
  });
  test('takes the file’s brain ID, name and extension from the document it answers', async () => {
    const { api } = client(
      () => error(404),
      () => Response.json({ ...file, path: 'notes/shared file.mdx' }),
    );
    expect(
      await readBrainAccess(
        api,
        { ...input, path: storedDocumentPath('notes/shared file.mdx') },
        new AbortController().signal,
      ),
    ).toEqual({
      kind: 'file',
      workspaceId: 'team',
      principalId: 'reader',
      brainId: cloudBrainId,
      documentId: file.id,
      path: 'notes/shared file.mdx',
      documentPath: 'notes/shared file.mdx',
      docExt: '.mdx',
      capabilities: file.capabilities,
    });
  });
  test.each(['brain', 'document'] as const)(
    'refuses a document the lookup does not find, whichever resource its 404 names (%s)',
    async (resource) => {
      const { api } = client(
        () => error(404, { resource: 'brain' }),
        () => error(404, { resource }),
      );
      expect(await readBrainAccess(api, input, new AbortController().signal)).toEqual({
        kind: 'none',
      });
    },
  );
  test.each([
    {
      reply: 'a share of the file',
      access: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }),
      expected: VIEW_ONLY_ACCESS,
    },
    {
      reply:
        'a brain role that edits, granted after the brain read refused, which comments but cannot edit through the shared-file view',
      access: documentCapabilities({
        kind: 'brain_role',
        role: 'editor',
        workspaceReadOnly: false,
      }),
      expected: { canEdit: false, canComment: true },
    },
    {
      reply: 'a brain role in a read-only workspace',
      access: documentCapabilities({ kind: 'brain_role', role: 'editor', workspaceReadOnly: true }),
      expected: VIEW_ONLY_ACCESS,
    },
  ])(
    'takes a file’s edit and comment access from its answer: $reply',
    async ({ access, expected }) => {
      const { api } = client(
        () => error(404),
        () => Response.json({ ...file, ...access }),
      );
      const classified = await readBrainAccess(api, input, new AbortController().signal);
      expect(classified.kind).toBe('file');
      expect(brainAccessPermissions(classified)).toEqual(expected);
    },
  );
  test('refuses a brain with no selected document', async () => {
    const { api, requests } = client(() => error(404));
    expect(
      await readBrainAccess(api, { ...input, path: null }, new AbortController().signal),
    ).toEqual({ kind: 'none' });
    expect(requests).toHaveLength(1);
  });
  test('refuses an inaccessible document', async () => {
    const { api } = client(
      () => error(404),
      () => error(404),
    );
    expect(await readBrainAccess(api, input, new AbortController().signal)).toEqual({
      kind: 'none',
    });
  });
  test.each([401, 409, 429, 500, 503])(
    'keeps status %i distinct from concealed brain denial, even with a file share',
    async (status) => {
      const { api } = client(() => error(status));
      expect(await readBrainAccess(api, input, new AbortController().signal)).toMatchObject({
        kind: status === 401 ? 'signed-out' : 'unavailable',
      });
    },
  );
  test.each([401, 409, 429, 503])(
    'does not turn file lookup uncertainty into no access (%i)',
    async (status) => {
      const { api } = client(
        () => error(404),
        () => error(status),
      );
      expect(await readBrainAccess(api, input, new AbortController().signal)).toMatchObject({
        kind: status === 401 ? 'signed-out' : 'unavailable',
      });
    },
  );
  test('reports a brain answer this build cannot read as unreadable, and a 503 as not', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unreadable = vi.fn();
    const stop = subscribeUnreadablePublicApiAnswers(unreadable);
    try {
      const { api: broken } = client(() => Response.json({ ...brain, createdAt: 42 }));
      expect(await readBrainAccess(broken, input, new AbortController().signal)).toMatchObject({
        kind: 'unavailable',
      });
      expect(unreadable).toHaveBeenCalledOnce();
      const { api: busy } = client(() => error(503));
      await readBrainAccess(busy, input, new AbortController().signal);
      expect(unreadable).toHaveBeenCalledOnce();
    } finally {
      stop();
      vi.restoreAllMocks();
    }
  });
  test.each([
    {
      name: 'a 503 that names a delay',
      answer: () => withRetryAfter(error(503), '7'),
      retry: { kind: 'after', ms: 7_000 },
    },
    { name: 'a 503 that names none', answer: () => error(503), retry: { kind: 'none' } },
    {
      name: 'a gateway timeout that names none',
      answer: () => new Response('upstream timed out', { status: 504 }),
      retry: { kind: 'none' },
    },
    {
      name: 'no answer at all',
      answer: () => {
        throw new TypeError('Failed to fetch');
      },
      retry: { kind: 'backoff' },
    },
  ])('carries the retry the server gave for $name', async ({ answer, retry }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { api } = client(answer);
      expect(await readBrainAccess(api, input, new AbortController().signal)).toEqual({
        kind: 'unavailable',
        retry,
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
  test('reports a network failure on the brain read even when the file is shared', async () => {
    const { api } = client(() => {
      throw new TypeError('Failed to fetch');
    });
    expect(await readBrainAccess(api, input, new AbortController().signal)).toMatchObject({
      kind: 'unavailable',
    });
  });
  test('cancels the document lookup once the brain read answers that the reader is a member', async () => {
    const lookup = Promise.withResolvers<AbortSignal>();
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://app.example.test',
      validation: 'full',
      projectWorkspace: 'team',
      fetch: async (url, init) => {
        if (new URL(url).pathname !== DOCUMENT_LOOKUP) return Response.json(brain);
        if (init.signal) lookup.resolve(init.signal);
        return new Promise<Response>(() => {});
      },
    });
    expect(await readBrainAccess(api, input, new AbortController().signal)).toMatchObject({
      kind: 'member',
    });
    expect((await lookup.promise).aborted).toBe(true);
  });
  test('a cancelled entry stops waiting for the document lookup', async () => {
    const controller = new AbortController();
    const { api, requests } = client(
      () => error(404),
      () => new Promise<Response>(() => {}),
    );
    const reading = readBrainAccess(api, input, controller.signal);
    await vi.waitFor(() => expect(requests.map((url) => url.pathname)).toContain(DOCUMENT_LOOKUP));
    controller.abort();
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
  });
  test('cannot admit an answer after its request was cancelled', async () => {
    const controller = new AbortController();
    const { api } = client(() => {
      controller.abort();
      return Response.json(brain);
    });
    await expect(readBrainAccess(api, input, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

describe('a brain drawn from saved data', () => {
  const brainId = parseCloudBrainId(cloudBrainId);
  const server = parseCloudServer('https://cloud.example.test');
  if (brainId === undefined || server === undefined)
    throw new Error('the saved brain fixture is not a Cloud brain');
  const savedWith = (principal: Principal): BrainAccessClassification => ({
    kind: 'saved',
    brain: {
      host: 'cloud',
      account: { server, accountId: 'reader' },
      workspaceId: brainFields.workspaceId,
      brainId,
    },
    name: 'Project',
    config: {},
    principal,
  });

  test('leaves edit and comment access to the saved principal when it says what you can do', () => {
    expect(brainAccessPermissions(savedWith(brainPrincipalFor('viewer')))).toBeNull();
  });
});
