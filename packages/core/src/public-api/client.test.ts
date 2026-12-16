import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ValidationError } from '@orpc/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { CONTROL_PLANE_MAX_DURATION_SECONDS } from '../constants/cloud.ts';
import { createLocalApiClient } from '../local-api/client.ts';
import { brainCapabilities } from './capabilities.ts';
import { createPublicApiClient, type PublicApiClient, paginate } from './client.ts';
import {
  InvalidBrainWorkspaceError,
  PUBLIC_API_CLIENT_TIMEOUT_MS,
  type PublicApiClientOptions,
} from './contract-client.ts';
import {
  classifyPublicApiError,
  publicApiCallMayHaveApplied,
  publicApiChangeMayHaveApplied,
  publicApiResponseIssueFields,
} from './errors.ts';
import type { CloudBrainSchema } from './schemas.ts';
import { workspaceCapabilities, workspaceCapabilityInputs } from './workspace-capabilities.ts';

type Responder = (request: IncomingMessage, response: ServerResponse) => void;

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function serve(respond: Responder) {
  const requests: IncomingMessage[] = [];
  const arrived = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    requests.push(request);
    response.on('close', () => {
      if (!response.writableFinished) cancelled.resolve();
    });
    arrived.resolve();
    respond(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
  });
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    arrived: arrived.promise,
    cancelled: cancelled.promise,
  };
}

function json(status: number, body: unknown): Responder {
  return (_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
}

const neverAnswer: Responder = () => {};

const me = {
  userId: 'u',
  name: 'n',
  email: 'e@example.test',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
};

function realFetchSpy() {
  return vi.fn((url: URL | string, init: RequestInit) => fetch(url, init));
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => expect.unreachable('the call resolved'),
    (error: unknown) => error,
  );
}

function recordingFetch(seen: string[]) {
  return async (url: URL | string) => {
    seen.push(String(url));
    return Response.json(me);
  };
}

describe('public API client', () => {
  it('fills in the fields an earlier local server leaves out of its server facts', async () => {
    const earlierServer = {
      serverInstanceId: 'brain-1',
      runtimeVersion: '0.0.0-unknown',
      protocolVersion: 1,
      serves: {
        history: true,
        comments: true,
        search: true,
        uploads: true,
        trash: false,
        deleteUndo: true,
        linkGraph: true,
        agentActivity: true,
        agentThreads: false,
        skillMoves: false,
      },
      collaborationKeepAlive: 'ping',
      editorOpenByteLimit: null,
    };
    const facts = await createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'http://127.0.0.1:45123',
      fetch: async () => Response.json(earlierServer),
    }).brains.server.get({ brainId: 'local' });
    expect(facts).toMatchObject({ uploadLimits: null, trashRetentionDays: null });
  });

  it('addresses procedures from the origin root by default', async () => {
    const seen: string[] = [];
    await createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://app.example.test',
      fetch: recordingFetch(seen),
    }).me.get();
    expect(seen).toEqual(['https://app.example.test/v1/me']);
  });

  it('addresses procedures under a base path', async () => {
    const seen: string[] = [];
    await createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://app.example.test',
      basePath: '/brains/abc',
      fetch: recordingFetch(seen),
    }).me.get();
    expect(seen).toEqual(['https://app.example.test/brains/abc/v1/me']);
  });

  it('addresses brain routes under the named workspace, so a brain can be named by alias', async () => {
    const seen: string[] = [];
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://app.example.test',
      projectWorkspace: 'acme corp',
      fetch: recordingFetch(seen),
    });
    await client.me.get();
    await rejection(client.brains.get({ brainId: 'handbook' }));
    await rejection(client.brains.members.list({ brainId: 'handbook' }));
    await rejection(client.brains.list({ workspaceId: 'acme' }));
    expect(seen).toEqual([
      'https://app.example.test/v1/me',
      'https://app.example.test/v1/workspaces/acme%20corp/brains/handbook',
      'https://app.example.test/v1/workspaces/acme%20corp/brains/handbook/members',
      'https://app.example.test/v1/workspaces/acme/brains',
    ]);
  });

  it('keeps the base path when it addresses brain routes under a workspace', async () => {
    const seen: string[] = [];
    await rejection(
      createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: 'https://app.example.test',
        basePath: '/brains/abc',
        projectWorkspace: 'acme',
        fetch: recordingFetch(seen),
      }).brains.members.list({ brainId: 'handbook' }),
    );
    expect(seen).toEqual([
      'https://app.example.test/brains/abc/v1/workspaces/acme/brains/handbook/members',
    ]);
  });

  it.each([
    ['an empty', ''],
    ['a 201-character', 'a'.repeat(201)],
  ])('refuses %s workspace reference when the client is created', (_, brainWorkspace) => {
    const seen: string[] = [];
    const create = () =>
      createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: 'https://app.example.test',
        projectWorkspace: brainWorkspace,
        fetch: recordingFetch(seen),
      });
    expect(create).toThrow(InvalidBrainWorkspaceError);
    expect(create).toThrow(/^workspaceId: /);
    expect(seen).toEqual([]);
  });
});

const imageThreads = {
  items: [
    {
      threadId: 't1',
      brainId: 'p',
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      target: { kind: 'image', src: 'a.png' },
      visibility: 'shared',
      createdBy: { userId: 'u1', name: 'Ada', image: null, email: '' },
      actor: null,
      status: 'open',
      createdAt: '1970-01-01T00:00:00.001Z',
      path: 'd1.md',
      updatedAt: null,
      messages: [],
      passage: null,
    },
  ],
  nextCursor: null,
};

describe('public API client validation', () => {
  it.each([{ validation: 'full' as const }, { validation: 'except-outputs' as const }])(
    'rejects invalid input before any network I/O with validation $validation',
    async ({ validation }) => {
      const server = await serve(json(200, { items: [], nextCursor: null }));
      const fetchSpy = realFetchSpy();
      const api = createPublicApiClient({
        connection: { connectionType: 'cli' },
        origin: server.origin,
        fetch: fetchSpy,
        validation,
      });

      const error = await rejection(api.brains.list({ workspaceId: '' }));

      expect(error).toMatchObject({ code: 'BAD_REQUEST', message: 'Input validation failed' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(server.requests).toHaveLength(0);
      expect(classifyPublicApiError(error)).toMatchObject({
        source: 'client',
        kind: 'invalid-request',
        code: 'BAD_REQUEST',
        status: 400,
        defined: true,
        data: { issues: [expect.objectContaining({ path: ['workspaceId'] })] },
      });
    },
  );

  it('rejects a response that breaks the contract', async () => {
    const server = await serve(
      json(200, { items: [{ id: 'workspace', kind: 'team' }], nextCursor: null }),
    );
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: server.origin,
    });

    const error = await rejection(api.workspaces.list({}));

    expect(error).toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Output validation failed',
    });
    expect(server.requests).toHaveLength(1);
    expect(classifyPublicApiError(error)).toEqual({
      source: 'response',
      kind: 'malformed-response',
      code: 'INTERNAL_SERVER_ERROR',
      status: undefined,
      defined: false,
    });
    expect(publicApiResponseIssueFields(error)).toEqual([
      'items.0.name',
      'items.0.alias',
      'items.0.description',
      'items.0.createdAt',
      'items.0.updatedAt',
      'items.0.role',
      'items.0.plan',
      'items.0.trial',
      'items.0.billing',
      'items.0.basePlanId',
      'items.0.capabilities',
    ]);
  });

  it.each(['full', 'except-outputs'] as const)(
    'keeps a thread with an unfamiliar target in %s mode',
    async (validation) => {
      const server = await serve(json(200, imageThreads));
      const api = createPublicApiClient({
        connection: { connectionType: 'cli' },
        origin: server.origin,
        validation,
      });
      await expect(api.brains.comments.list({ brainId: 'p' })).resolves.toEqual({
        ...imageThreads,
        items: imageThreads.items.map(({ threadId, ...item }) => ({
          ...item,
          ...(validation === 'full' ? { id: threadId } : { threadId }),
          target: { kind: 'unknown', raw: item.target },
        })),
      });
    },
  );

  it('rejects a workspace whose kind this build does not know by default, since each kind has its own schema', async () => {
    const workspace = (workspaceId: string, kind: string) => ({
      id: workspaceId,
      name: workspaceId,
      alias: workspaceId,
      description: '',
      kind,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      role: 'owner',
      plan: {
        id: 'plan_000000000000000000teamspr0',
        name: 'Teams Pro',
        workspaceKind: 'team',
        paid: true,
        perSeat: true,
        limits: [],
        prices: [],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      trial: null,
      billing: null,
      basePlanId: null,
      capabilities: {
        ...workspaceCapabilities(
          workspaceCapabilityInputs({
            workspaceKind: 'team',
            permissions: { membership: 'applied', granted: new Set(['can_update']) },
          }),
        ).capabilities,
        leave: { allowed: false, reasons: ['last_owner'] },
      },
    });
    const server = await serve(
      json(200, {
        items: [workspace('acme', 'team'), workspace('lab', 'enterprise')],
        nextCursor: null,
      }),
    );
    const strict = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: server.origin,
    });
    const error = await rejection(strict.workspaces.list({}));
    expect(classifyPublicApiError(error).kind).toBe('malformed-response');
    expect(publicApiResponseIssueFields(error)).toEqual(['items.1.kind']);

    const lenient = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'except-outputs',
      origin: server.origin,
    });
    const page = await lenient.workspaces.list({});
    expect(page.items.map((item) => item.kind)).toEqual(['team', 'enterprise']);
  });

  it.each([
    ['an empty 204', () => new Response(null, { status: 204 })],
    [
      'an empty 200 labeled as text',
      () => new Response('', { status: 200, headers: { 'content-type': 'text/plain' } }),
    ],
  ])('returns nothing for %s from the API', async (_name, answer) => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://example.test',
      validation: 'except-outputs',
      fetch: async () => answer(),
    });

    await expect(api.me.get()).resolves.toBeUndefined();
  });

  it.each([{ validation: 'full' as const }, { validation: 'except-outputs' as const }])(
    'withholds error data the contract does not declare with validation $validation',
    async ({ validation }) => {
      const server = await serve(
        json(409, { code: 'CONFLICT', message: 'Taken', data: { path: '/srv' } }),
      );
      const api = createPublicApiClient({
        connection: { connectionType: 'cli' },
        origin: server.origin,
        validation,
      });

      const error = await rejection(api.me.get());

      expect(error).toMatchObject({ code: 'CONFLICT', defined: false });
      expect(classifyPublicApiError(error)).toHaveProperty('data', undefined);
    },
  );
});

const settings = {
  savedThemesInUse: [],
  settings: {
    'appearance.theme': { value: 'dark', source: 'chosen', canChange: true, changeBlocked: null },
    'appearance.language': {
      value: 'system',
      source: 'default',
      canChange: true,
      changeBlocked: null,
    },
    'appearance.colorThemeLight': {
      value: 'default',
      source: 'default',
      canChange: true,
      changeBlocked: null,
    },
    'appearance.colorThemeDark': {
      value: 'default',
      source: 'default',
      canChange: true,
      changeBlocked: null,
    },
    'editor.wordWrap': { value: true, source: 'default', canChange: true, changeBlocked: null },
    'editor.previewTabs': { value: true, source: 'default', canChange: true, changeBlocked: null },
  },
};
const themeEtag = '"ocean"';

const message = {
  id: 'm1',
  brainId: 'p',
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
  threadId: 't1',
  createdBy: { userId: 'u1', name: 'Ada', image: null, email: '' },
  actor: null,
  body: 'Hello',
  resolvedDocuments: [],
  resolvedMentions: [],
  createdAt: '1970-01-01T00:00:00.001Z',
  updatedAt: '1970-01-01T00:00:00.001Z',
};
const thread = {
  id: 't1',
  brainId: 'p',
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
  path: 'd1.md',
  passage: null,
  target: { kind: 'text', quote: 'Hello', prefix: null, suffix: null },
  visibility: 'shared',
  createdBy: { userId: 'u1', name: 'Ada', image: null, email: '' },
  actor: null,
  status: 'open',
  createdAt: '1970-01-01T00:00:00.001Z',
  updatedAt: '1970-01-01T00:00:00.001Z',
  messages: [message],
};

async function deliver<T>(body: unknown, call: (api: PublicApiClient) => Promise<T>): Promise<T> {
  const server = await serve(json(200, body));
  return call(
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: server.origin,
      validation: 'full',
    }),
  );
}

const readSettings = (api: PublicApiClient): Promise<unknown> => api.me.settings.get();
const listComments = (api: PublicApiClient): Promise<unknown> =>
  api.brains.comments.list({ brainId: 'p' });

describe('forward-compatible response validation', () => {
  it('drops an additive root key and an additive item key from a file page', async () => {
    const folder = {
      kind: 'folder',
      id: 'fld_01m7p56r9wf3jtg6dpvx1etd73',
      brainId: 'p',
      path: 'guides',
      createdAt: '2026-11-01T08:00:00.000Z',
      updatedAt: '2026-11-01T08:00:00.000Z',
      hasChildren: true,
    };
    const answer = await deliver(
      { items: [{ ...folder, color: 'blue' }], nextCursor: null, folderRevision: '7', total: 1 },
      (api) => api.brains.files.list({ params: { brainId: 'p' }, query: {} }),
    );

    expect(answer).toMatchObject({ status: 200 });
    expect(answer.status === 200 ? answer.body : undefined).toStrictEqual({
      items: [folder],
      nextCursor: null,
      folderRevision: '7',
    });
  });

  it.each(['full', 'except-outputs'] as const)(
    'keeps unfamiliar search matches in rank order in %s mode',
    async (validation) => {
      const document = {
        id: 'doc_setup',
        kind: 'document',
        path: 'guides/setup.md',
        title: 'Setup',
        snippet: 'How to set up your workspace',
      };
      const heading = { kind: 'heading', anchor: 'install', level: 2 };
      const folder = {
        id: 'fld_setup',
        kind: 'folder',
        path: 'setup',
        title: 'Setup',
        snippet: null,
      };
      const asset = {
        id: 'ast_setup',
        kind: 'asset',
        path: 'setup.png',
        title: 'Setup',
        snippet: null,
      };
      const server = await serve(json(200, { items: [document, heading, folder, asset] }));
      const api = createPublicApiClient({
        connection: { connectionType: 'cli' },
        origin: server.origin,
        validation,
      });

      await expect(api.brains.search({ brainId: 'p', query: 'setup' })).resolves.toStrictEqual({
        items: [document, { kind: 'unknown', raw: heading }, folder, asset],
      });
    },
  );

  it('drops additive keys in nested objects', async () => {
    const newer = {
      ...settings,
      settings: {
        ...settings.settings,
        'appearance.theme': { ...settings.settings['appearance.theme'], later: true },
        'editor.wordWrap': { ...settings.settings['editor.wordWrap'], later: true },
        'editor.fontSize': { value: 14, source: 'chosen', canChange: true, changeBlocked: null },
      },
    };

    await expect(deliver(newer, readSettings)).resolves.toStrictEqual(settings);
  });

  it('drops additive keys in array items', async () => {
    const newer = {
      items: [{ ...thread, pinned: true, messages: [{ ...message, reactions: [] }] }],
      nextCursor: null,
    };

    await expect(deliver(newer, listComments)).resolves.toStrictEqual({
      items: [thread],
      nextCursor: null,
    });
  });

  it('drops additive keys inside a discriminated union member', async () => {
    const newer = {
      items: [{ ...thread, target: { ...thread.target, range: { from: 0, to: 5 } } }],
      nextCursor: null,
    };

    await expect(deliver(newer, listComments)).resolves.toStrictEqual({
      items: [thread],
      nextCursor: null,
    });
  });

  const folderSyncBinding = (status: string, bindingId: string, incarnationId: string) => ({
    bindingId,
    clientBindingId: 'c1',
    incarnationId,
    status,
  });
  const replaced = folderSyncBinding(
    'revoked',
    '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a04',
    '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a05',
  );
  const replacement = folderSyncBinding(
    'active',
    '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a06',
    '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a07',
  );
  it.each([
    {
      answer: 'a folder sync replacement that sealed no batch',
      earlier: { replaced, binding: replacement },
      call: (api: PublicApiClient) =>
        api.brains.folderSync.bindings.replace({
          brainId: 'p',
          bindingId: replaced.bindingId,
          incarnationId: replaced.incarnationId,
          clientBindingId: 'c1',
        }),
      expected: { replaced, binding: replacement, sealedBatch: null },
    },
  ])('reads $answer from the previous server', async ({ earlier, call, expected }) => {
    await expect(deliver(earlier, call)).resolves.toStrictEqual(expected);
  });

  it('keeps a thread status or audience this build does not know', async () => {
    const newer = {
      items: [
        {
          ...thread,
          status: 'archived',
          visibility: 'workspace',
          pinned: true,
        },
      ],
      nextCursor: null,
    };

    await expect(deliver(newer, listComments)).resolves.toStrictEqual({
      items: [
        {
          ...thread,
          status: 'archived',
          visibility: 'workspace',
        },
      ],
      nextCursor: null,
    });
  });

  it.each([
    {
      problem: 'a wrong type',
      body: {
        ...settings,
        future: true,
        settings: {
          ...settings.settings,
          'appearance.colorThemeLight': {
            ...settings.settings['appearance.colorThemeLight'],
            value: 7,
          },
        },
      },
      call: readSettings,
    },
    {
      problem: 'a missing required field',
      body: { items: [{ ...thread, documentId: undefined, pinned: true }], nextCursor: null },
      call: listComments,
    },
    {
      problem: 'a mention list sent as null',
      body: {
        items: [{ ...thread, messages: [{ ...message, resolvedMentions: null }] }],
        nextCursor: null,
      },
      call: listComments,
    },
    {
      problem: 'a known property target without a key',
      body: {
        items: [{ ...thread, target: { kind: 'property', path: [], extra: 'value' } }],
        nextCursor: null,
      },
      call: listComments,
    },
  ])('rejects $problem next to additive keys', async ({ body, call }) => {
    const error = await rejection(deliver(body, call));

    expect(error).toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Output validation failed',
    });
    expect((error as Error).cause).toBeInstanceOf(ValidationError);
    expect(classifyPublicApiError(error).kind).toBe('malformed-response');
  });

  it.each([
    { data: { etag: themeEtag }, defined: true },
    { data: { etag: 2 }, defined: false },
  ])(
    'reads a precondition failure with $data as defined: $defined from the contract',
    async ({ data, defined }) => {
      const server = await serve(
        json(412, { code: 'PRECONDITION_FAILED', message: 'Stale', data }),
      );
      const api = createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: server.origin,
      });

      const error = await rejection(
        api.me.settings.themes.delete({
          params: { themeId: 'saved-ocean' },
          query: { ifMatch: themeEtag },
        }),
      );

      expect(error).toMatchObject({ code: 'PRECONDITION_FAILED', defined, data });
    },
  );

  it('reads an error body that also carries `defined` and another key it does not read as the typed error', async () => {
    const server = await serve(
      json(412, {
        defined: true,
        code: 'PRECONDITION_FAILED',
        message: 'Stale',
        data: { etag: themeEtag },
        instance: 'urn:uuid:00000000-0000-4000-8000-000000000000',
      }),
    );
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: server.origin,
    });

    const error = await rejection(
      api.me.settings.themes.delete({
        params: { themeId: 'saved-ocean' },
        query: { ifMatch: themeEtag },
      }),
    );

    expect(classifyPublicApiError(error)).toMatchObject({
      source: 'api',
      code: 'PRECONDITION_FAILED',
      status: 412,
      defined: true,
      data: { etag: themeEtag },
    });
  });

  it('reads an error body whose code this build does not know with the status it was answered with', async () => {
    const server = await serve(json(503, { code: 'UNAVAILABLE', message: 'Try again later.' }));
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: server.origin,
    });

    const error = await rejection(
      api.me.settings.themes.delete({
        params: { themeId: 'saved-ocean' },
        query: { ifMatch: themeEtag },
      }),
    );

    expect(classifyPublicApiError(error)).toMatchObject({
      source: 'api',
      kind: 'unavailable',
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
    });
    expect(publicApiCallMayHaveApplied(classifyPublicApiError(error))).toBe(false);
    expect(publicApiChangeMayHaveApplied(classifyPublicApiError(error))).toBe(true);
  });
});

const BRAIN_ONE = '0195ca00-0000-7000-8000-0000000000a1';
const BRAIN_TWO = '0195ca00-0000-7000-8000-0000000000a2';

const brain = {
  id: BRAIN_ONE,
  kind: 'cloud',
  workspaceId: 'workspace',
  name: 'One',
  alias: 'one',
  description: '',
  audience: 'team',
  status: 'ready',
  origin: null,
  url: null,
  collabUrl: null,
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  lastOpenedAt: null,
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  owners: [],
} satisfies z.output<typeof CloudBrainSchema>;

describe('discovery response validation', () => {
  it.each([
    {},
    { brains: [brain], nextCursor: null },
    { items: [brain] },
    { items: [{ ...brain, status: 42 }], nextCursor: null },
    { items: [{ ...brain, workspaceId: undefined }], nextCursor: null },
    { items: [{ ...brain, createdAt: Date.UTC(2026, 8, 1, 9) }], nextCursor: null },
    { items: [{ ...brain, updatedAt: undefined }], nextCursor: null },
    { items: [{ ...brain, owners: undefined }], nextCursor: null },
    { items: [{ ...brain, lastOpenedAt: undefined }], nextCursor: null },
  ])('rejects a malformed brain page: %j', async (body) => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://example.test',
      fetch: async () => Response.json(body),
    });
    await expect(api.brains.list({ workspaceId: 'workspace' })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Output validation failed',
    });
  });

  it('keeps a brain status and audience this version does not know', async () => {
    const future = { ...brain, status: 'archived', audience: 'organization' };
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://example.test',
      fetch: async () => Response.json({ items: [future], nextCursor: null }),
    });
    expect(await api.brains.list({ workspaceId: 'workspace' })).toEqual({
      items: [future],
      nextCursor: null,
    });
  });

  it('accepts additive fields using the public contract', async () => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://example.test',
      fetch: async () =>
        Response.json({
          items: [{ ...brain, future: true }],
          nextCursor: null,
          future: true,
        }),
    });
    expect(await api.brains.list({ workspaceId: 'workspace' })).toEqual({
      items: [brain],
      nextCursor: null,
    });
  });

  const answering = (body: unknown) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://example.test',
      fetch: async () => Response.json(body),
    });
  const { id: brainId, kind: _kind, ...unnamed } = brain;
  const previousRow = { ...unnamed, brainId };

  it('fills a list row that sends no id or storage with brainId and cloud', async () => {
    expect(
      await answering({ items: [previousRow], nextCursor: null }).brains.list({
        workspaceId: 'workspace',
      }),
    ).toEqual({ items: [brain], nextCursor: null });
  });

  it('fills a Cloud get that sends no id, lastOpenedAt or owners with brainId, null and an empty list, on both gets', async () => {
    const { lastOpenedAt: _at, owners: _owners, ...withoutListFacts } = previousRow;
    const api = answering({ ...withoutListFacts, kind: 'cloud' });
    expect(await api.brains.get({ brainId: BRAIN_ONE })).toEqual(brain);
    expect(
      await api.workspaces.brains.get({ workspaceId: 'workspace', brainId: BRAIN_ONE }),
    ).toEqual(brain);
  });

  it('rejects malformed workspaces', async () => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://example.test',
      fetch: async () => Response.json({ items: [{ id: 'workspace' }], nextCursor: null }),
    });
    await expect(api.workspaces.list({})).rejects.toThrow('Output validation failed');
  });

  it('retains server error codes and request information', async () => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://example.test',
      fetch: async () =>
        Response.json(
          {
            code: 'FORBIDDEN',
            message: 'No access',
            data: { requestId: 'request-one' },
          },
          { status: 403 },
        ),
    });
    await expect(api.brains.list({ workspaceId: 'workspace' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'No access',
      data: { requestId: 'request-one' },
    });
  });

  it('preserves transport cancellation', async () => {
    const error = new DOMException('Aborted', 'AbortError');
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://example.test',
      validation: 'full',
      fetch: async () => {
        throw error;
      },
    });
    await expect(api.brains.list({ workspaceId: 'workspace' })).rejects.toBe(error);
  });
});

describe('public API client deadline', () => {
  it('aborts the request when the client deadline passes', async () => {
    const server = await serve(neverAnswer);
    let cancelled = false;
    void server.cancelled.then(() => {
      cancelled = true;
    });
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: server.origin,
      timeoutMs: 50,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const call = rejection(api.me.get());
    await server.arrived;
    await vi.advanceTimersByTimeAsync(50);
    const error = await call;

    expect(error).toMatchObject({ name: 'TimeoutError', message: 'Request timed out after 50ms' });
    expect(classifyPublicApiError(error)).toEqual({
      source: 'transport',
      kind: 'timeout',
      code: undefined,
      status: undefined,
      defined: false,
    });
    vi.useRealTimers();
    await vi.waitFor(() => expect(cancelled).toBe(true));
  });

  it('receives the 504 for a bug report after the control plane deadline', async () => {
    const reply = json(504, {
      code: 'GATEWAY_TIMEOUT',
      message: 'Gateway Timeout',
      data: { reason: 'write_outcome_unknown', type: 'urn:openknowledge:error:api-timeout' },
    });
    const delayMs = CONTROL_PLANE_MAX_DURATION_SECONDS * 1000 + 1;
    const server = await serve((request, response) => {
      setTimeout(() => reply(request, response), delayMs);
    });
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: server.origin,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const call = rejection(
      api.me.bugReports.create({ summary: 'Bug', details: 'Details', approval: 'asked' }),
    );
    await server.arrived;
    await vi.advanceTimersByTimeAsync(delayMs);
    expect(classifyPublicApiError(await call)).toMatchObject({
      source: 'api',
      status: 504,
      code: 'GATEWAY_TIMEOUT',
      data: { reason: 'write_outcome_unknown' },
    });
  });

  const changeTheme = (options: PublicApiClientOptions) =>
    createPublicApiClient(options).me.settings.update({ set: { 'appearance.theme': 'dark' } });

  it.each<[string, number, (options: PublicApiClientOptions) => Promise<unknown>]>([
    ['an account read', 30_000, (options) => createPublicApiClient(options).me.get()],
    ['a Cloud account write', 35_000, changeTheme],
    [
      'a Cloud brain rename',
      35_000,
      (options) =>
        createPublicApiClient(options).brains.update({ brainId: BRAIN_ONE, name: 'Notes' }),
    ],
    [
      'an account write with an override',
      50,
      (options) => changeTheme({ ...options, timeoutMs: 50 }),
    ],
    [
      'a brain content write',
      30_000,
      (options) =>
        createPublicApiClient(options).brains.comments.delete({
          brainId: 'local',
          threadId: 'thread-1',
        }),
    ],
    [
      'a local write',
      30_000,
      (options) =>
        createLocalApiClient(options).clientLogs.submit({
          entries: [{ level: 'warn', message: 'slow' }],
        }),
    ],
  ])('ends %s after %i ms', async (_name, deadlineMs, call) => {
    const server = await serve(neverAnswer);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    let settled = false;
    const pending = rejection(
      call({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: server.origin,
      }),
    ).finally(() => {
      settled = true;
    });
    await server.arrived;
    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(classifyPublicApiError(await pending)).toMatchObject({
      source: 'transport',
      kind: 'timeout',
    });
  });

  it('ends a call whose credential never arrives at the client deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fetchSpy = realFetchSpy();
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'http://127.0.0.1:9',
      validation: 'full',
      fetch: fetchSpy,
      token: () => new Promise<string>(() => {}),
    });

    let settled = false;
    const call = rejection(api.me.get()).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await call;

    expect(error).toMatchObject({
      message: `Request timed out after ${PUBLIC_API_CLIENT_TIMEOUT_MS}ms`,
    });
    const failure = classifyPublicApiError(error);
    expect(failure).toMatchObject({ source: 'client', kind: 'internal' });
    expect(publicApiCallMayHaveApplied(failure)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reads a credential provider that fails with a timeout as a call never sent', async () => {
    const fetchSpy = realFetchSpy();
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'http://127.0.0.1:9',
      validation: 'full',
      fetch: fetchSpy,
      token: async () => {
        throw new DOMException('The credential store did not answer.', 'TimeoutError');
      },
    });

    const failure = classifyPublicApiError(await rejection(api.me.get()));

    expect(failure).toMatchObject({ source: 'client', kind: 'internal' });
    expect(publicApiCallMayHaveApplied(failure)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['an injected fetch that ignores its signal', () => new Promise<Response>(() => {})],
    [
      'an answer whose body never finishes',
      async () =>
        new Response(new ReadableStream({ start() {} }), {
          headers: { 'content-type': 'application/json' },
        }),
    ],
  ])('ends a call at the client deadline for %s', async (_name, send) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://app.example.test',
      validation: 'full',
      fetch: send,
    });

    let settled = false;
    const call = rejection(api.me.get()).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(settled).toBe(true);
    expect(classifyPublicApiError(await call)).toMatchObject({
      source: 'transport',
      kind: 'timeout',
    });
  });

  it('lets a caller abort a call that is still waiting for its credential', async () => {
    const fetchSpy = realFetchSpy();
    const asked = Promise.withResolvers<void>();
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'http://127.0.0.1:9',
      validation: 'full',
      fetch: fetchSpy,
      token: () => {
        asked.resolve();
        return new Promise<string>(() => {});
      },
    });
    const controller = new AbortController();

    const call = rejection(api.me.get(undefined, { signal: controller.signal }));
    await asked.promise;
    controller.abort();

    const failure = classifyPublicApiError(await call);
    expect(failure).toMatchObject({ source: 'client', kind: 'internal' });
    expect(publicApiCallMayHaveApplied(failure)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps a caller abort in control while the deadline is armed', async () => {
    const server = await serve(neverAnswer);
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: server.origin,
    });
    const controller = new AbortController();

    const call = rejection(api.me.get(undefined, { signal: controller.signal }));
    await server.arrived;
    controller.abort();
    const error = await call;

    expect(error).toBeInstanceOf(DOMException);
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(classifyPublicApiError(error).kind).toBe('aborted');
    await server.cancelled;
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])(
    'refuses a client deadline of %s',
    (timeoutMs) => {
      expect(() =>
        createPublicApiClient({
          connection: { connectionType: 'cli' },
          validation: 'full',
          origin: 'https://example.test',
          timeoutMs,
        }),
      ).toThrow(RangeError);
    },
  );
});

describe('public API client answers from outside the API', () => {
  it('classifies a network error response as a gateway answer with status 0', async () => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://app.example.test',
      validation: 'full',
      fetch: async () => Response.error(),
    });

    expect(classifyPublicApiError(await rejection(api.me.get()))).toEqual({
      source: 'gateway',
      kind: 'malformed-response',
      code: 'MALFORMED_ORPC_RESPONSE',
      status: 0,
      defined: false,
    });
  });
});

describe('public API pagination', () => {
  it('traverses opaque cursors in server order', async () => {
    const seen: string[] = [];
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://example.test',
      validation: 'full',
      fetch: async (url) => {
        const cursor = new URL(url).searchParams.get('cursor');
        seen.push(cursor ?? 'first');
        return Response.json(
          cursor === null
            ? { items: [brain], nextCursor: 'a/b +?' }
            : { items: [{ ...brain, id: BRAIN_TWO, brainId: BRAIN_TWO }], nextCursor: null },
        );
      },
    });
    const items = [];
    for await (const item of paginate(api.brains.list, { workspaceId: 'workspace' }))
      items.push(item.id);
    expect(items).toEqual([BRAIN_ONE, BRAIN_TWO]);
    expect(seen).toEqual(['first', 'a/b +?']);
  });

  it.each([
    ['same', 'same'],
    ['a', 'b', 'a'],
  ])('rejects cursor cycles: %j', async (...cursors) => {
    let calls = 0;
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://example.test',
      fetch: async () => Response.json({ items: [], nextCursor: cursors[calls++] }),
    });
    const consume = async () => {
      for await (const _item of paginate(api.brains.list, { workspaceId: 'workspace' })) {
      }
    };
    await expect(consume()).rejects.toThrow('The API repeated a page cursor.');
    expect(calls).toBe(cursors.length);
  });

  it('rejects a repeated empty cursor', async () => {
    let calls = 0;
    const consume = async () => {
      for await (const _item of paginate(async (_input: { cursor?: string }) => {
        calls++;
        return { items: [], nextCursor: '' };
      }, {})) {
      }
    };
    await expect(consume()).rejects.toThrow('The API repeated a page cursor.');
    expect(calls).toBe(2);
  });

  it('includes a supplied initial cursor in cycle detection', async () => {
    let calls = 0;
    const consume = async () => {
      for await (const _item of paginate(
        async () => {
          calls++;
          return { items: [], nextCursor: 'initial' };
        },
        { cursor: 'initial' },
      )) {
      }
    };
    await expect(consume()).rejects.toThrow('The API repeated a page cursor.');
    expect(calls).toBe(1);
  });

  it('refuses a listing whose revision changes between pages', async () => {
    const pages = [
      { items: [1], nextCursor: 'next', revision: 'r-1' },
      { items: [2], nextCursor: null, revision: 'r-2' },
    ];
    const seen: number[] = [];
    const consume = async () => {
      for await (const item of paginate(async () => pages.shift() ?? pages[0], {})) seen.push(item);
    };
    await expect(consume()).rejects.toThrow('The listing changed while it was paged');
    expect(seen).toEqual([1]);
  });
});

describe('public API client conditional listing', () => {
  const page = { items: [], nextCursor: null, folderRevision: '3' };

  it.each(['full', 'except-outputs'] as const)(
    'decodes an unfamiliar symlink destination in a 200 listing in %s mode',
    async (validation) => {
      const resolved = { kind: 'collection', id: 'c1' };
      const symlink = {
        kind: 'symlink',
        id: '00000000-0000-4000-8000-000000000001',
        brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
        path: 'link',
        linkTarget: '../collection',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
        resolved,
      };
      const server = await serve(json(200, { ...page, items: [symlink] }));
      const client = createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation,
        origin: server.origin,
      });
      await expect(
        client.brains.files.list({ params: { brainId: 'brn_1' }, query: {} }),
      ).resolves.toMatchObject({
        status: 200,
        body: { items: [{ ...symlink, resolved: { kind: 'unknown', raw: resolved } }] },
      });
    },
  );

  it('sends If-None-Match and answers a 304 with its ETag and no body', async () => {
    const server = await serve((request, response) => {
      if (request.headers['if-none-match'] === '"tag-1"') {
        response.writeHead(304, { etag: '"tag-1"' });
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json', etag: '"tag-1"' });
      response.end(JSON.stringify(page));
    });
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: server.origin,
    });
    const first = await client.brains.files.list({ params: { brainId: 'brn_1' }, query: {} });
    expect(first).toMatchObject({ status: 200, headers: { etag: '"tag-1"' }, body: page });
    const again = await client.brains.files.list({
      params: { brainId: 'brn_1' },
      query: {},
      headers: { 'if-none-match': '"tag-1"' },
    });
    expect(again).toMatchObject({ status: 304, headers: { etag: '"tag-1"' } });
    expect(server.requests.at(-1)?.headers['if-none-match']).toBe('"tag-1"');
  });

  it('does not follow a redirect, even to an answer from the API', async () => {
    const server = await serve((request, response) => {
      if (request.url === '/landing') {
        json(200, me)(request, response);
        return;
      }
      response.writeHead(302, { location: '/landing' });
      response.end();
    });
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: server.origin,
    });
    const error = await rejection(client.me.get());
    expect(classifyPublicApiError(error)).toMatchObject({ source: 'gateway', status: 302 });
    expect(server.requests.map((request) => request.url)).toEqual(['/v1/me']);
  });

  it('still refuses a redirect as an answer that did not come from the API', async () => {
    const server = await serve((_request, response) => {
      response.writeHead(302, { location: 'https://elsewhere.example.test/' });
      response.end();
    });
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: server.origin,
      fetch: (url, init) => fetch(url, { ...init, redirect: 'manual' }),
    });
    const error = await rejection(
      client.brains.files.list({ params: { brainId: 'brn_1' }, query: {} }),
    );
    expect(classifyPublicApiError(error)).toMatchObject({ source: 'gateway' });
  });
});
