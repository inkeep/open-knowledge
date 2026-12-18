import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { BrainBootstrapSchema } from '@inkeep/openknowledge-core/public-api';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import type { Principal } from '@inkeep/openknowledge-server';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import * as Y from 'yjs';
import { bootNodeBrain, startNodeBrain } from './boot.ts';
import { attachNodeBrain, listenNodeBrain } from './listener.ts';
import { localTokenResolver } from './token-resolver.ts';

function localMcpFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set(CONNECTION_TYPE_HEADER, 'local_mcp');
  return fetch(input, { ...init, headers });
}

const principal: Principal = {
  id: 'principal-local-browser-test',
  displayName: 'Local Author',
  displayEmail: 'local@example.test',
  display_name: 'Local Author',
  display_email: 'local@example.test',
  source: 'synthesized',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const brainId = '22345678-1234-4234-8234-123456789012';
const comments = `/v1/brains/${brainId}/comments`;

test('browser bootstrap, stored metadata and comments preserve the file principal on restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'node-browser-'));
  const options = {
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: principal,
    brainName: 'notes',
  };
  let host = await bootNodeBrain(options);
  try {
    const config = await fetch(`${host.url}/v1/brains/local/bootstrap`, {
      headers: { 'openknowledge-connection-type': 'cli', origin: host.url },
    });
    expect(config.status).toBe(200);
    expect(await config.json()).toMatchObject({
      collabUrl: `${host.url.replace('http:', 'ws:')}/collab`,
      runtimeProfile: 'store-backed',
      commentsProvider: 'sqlite-comments-v1',
      projectName: 'notes',
      projectId: brainId,
    });
    const created = await fetch(`${host.url}/v1/brains/local/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ path: 'notes.md', content: '' }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const document = new Y.Doc();
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name: 'notes.md',
      document,
    });
    let docId: unknown;
    try {
      await expect.poll(() => provider.isSynced).toBe(true);
      docId = document.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY);
      expect(docId).toEqual(expect.any(String));
    } finally {
      provider.destroy();
      document.destroy();
    }
    const createdComment = await fetch(`${host.url}${comments}`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        origin: host.url,
      },
      body: JSON.stringify({
        documentId: docId,
        target: { kind: 'document' },
        visibility: 'shared',
        body: 'Remember this',
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(createdComment.status, await createdComment.clone().text()).toBe(201);
    const comment = await createdComment.json();
    expect(comment).toMatchObject({ createdBy: { id: principal.id }, actor: null });
    expect(comment.messages[0]).toMatchObject({
      createdBy: { id: principal.id, name: 'Local Author' },
      actor: null,
    });
    const client = await connectFetchMcpClient(`${host.url}/mcp`, localMcpFetch);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('comments');
      const created = await client.callTool({
        name: 'comments',
        arguments: {
          op: {
            kind: 'create',
            path: 'notes.md',
            target: { kind: 'document' },
            visibility: 'shared',
            body: 'Agent note',
          },
        },
      });
      expect(created.isError).not.toBe(true);
      expect(created.structuredContent).toMatchObject({
        createdBy: { id: principal.id },
        messages: [
          expect.objectContaining({
            body: 'Agent note',
            createdBy: expect.objectContaining({ id: principal.id }),
            actor: { name: 'fetch-test-client' },
          }),
        ],
      });
    } finally {
      await client.close();
    }
    const tree = await fetch(`${host.url}/v1/brains/local/files?recursive=true`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    }).then((response) => response.json());
    const listed = tree.items.find((item: { kind: string }) => item.kind === 'document');
    expect(listed.updatedAt).toEqual(expect.any(String));
    expect(listed.updatedAt).not.toBe('1970-01-01T00:00:00.000Z');
    await host.close();
    host = await bootNodeBrain(options);
    for (const brain of [brainId, 'local']) {
      const persisted = await fetch(`${host.url}/v1/brains/${brain}/comments`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      expect(persisted.status, brain).toBe(200);
      expect((await persisted.json()).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            createdBy: expect.objectContaining({ id: principal.id }),
            messages: [expect.objectContaining({ body: 'Remember this' })],
          }),
        ]),
      );
    }
  } finally {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the comments tool reads each text thread’s passage from the saved document', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'node-passages-'));
  const host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: principal,
  });
  const client = await connectFetchMcpClient(`${host.url}/mcp`, fetch);
  const comments = async (op: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'comments', arguments: { op } });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return result.structuredContent as {
      id: string;
      passage?: unknown;
      items?: { id: string; passage?: unknown }[];
    };
  };
  const passageOf = async (threadId: string) => (await comments({ kind: 'get', threadId })).passage;
  const saved = { timeout: 15_000, interval: 100 };
  try {
    const written = await client.callTool({
      name: 'exec',
      arguments: {
        command: "printf 'Plans cost ten dollars.\\n\\nSee the billing policy.\\n' > pricing.md",
      },
    });
    expect(written.structuredContent).toMatchObject({ exitCode: 0 });
    const fromTool = (
      await comments({
        kind: 'create',
        path: 'pricing.md',
        target: { kind: 'text', quote: 'billing policy', prefix: 'See the ' },
        visibility: 'shared',
        body: 'Is this current?',
      })
    ).id;
    await expect
      .poll(() => passageOf(fromTool), saved)
      .toEqual({ kind: 'current', text: 'billing policy' });

    let appThread = '';
    const document = new Y.Doc();
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name: 'pricing.md',
      document,
    });
    try {
      await expect.poll(() => provider.isSynced).toBe(true);
      const docId = document.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY);
      const fromApp = await fetch(`${host.url}/v1/brains/${brainId}/comments`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          origin: host.url,
        },
        body: JSON.stringify({
          documentId: docId,
          target: { kind: 'text' },
          visibility: 'shared',
          body: 'Too low?',
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      expect(fromApp.status, await fromApp.clone().text()).toBe(201);
      appThread = (await fromApp.json()).id;
      expect(await passageOf(appThread)).toEqual({ kind: 'lost', reason: null });

      const firstParagraph = document.getXmlFragment('default').get(0);
      const line = firstParagraph instanceof Y.XmlElement ? firstParagraph.get(0) : undefined;
      if (!(line instanceof Y.XmlText)) throw new Error('expected the first paragraph’s text');
      line.format('Plans cost '.length, 'ten dollars'.length, {
        commentThread: { threadId: appThread },
      });
      await expect
        .poll(() => passageOf(appThread), saved)
        .toEqual({ kind: 'current', text: 'ten dollars' });
    } finally {
      provider.destroy();
      document.destroy();
    }

    const rewritten = await client.callTool({
      name: 'exec',
      arguments: {
        command: "cat pricing.md > /dev/null && printf 'Nothing about money here.\\n' > pricing.md",
      },
    });
    expect(rewritten.structuredContent).toMatchObject({ exitCode: 0 });
    await expect.poll(() => passageOf(fromTool), saved).toEqual({ kind: 'lost', reason: null });
    expect(
      (await comments({ kind: 'list' })).items?.map(({ id, passage }) => ({
        threadId: id,
        passage,
      })),
    ).toEqual(
      expect.arrayContaining([
        { threadId: fromTool, passage: { kind: 'lost', reason: null } },
        { threadId: appThread, passage: { kind: 'lost', reason: null } },
      ]),
    );
  } finally {
    await client.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

test('an agent comment through /v1 credits the member it acted for and the session and name the agent sent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'node-comment-session-'));
  const databasePath = join(directory, 'project.sqlite');
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath,
    brainId,
    localPrincipal: principal,
  });
  try {
    const created = await brain.fetch(
      new Request('http://127.0.0.1/v1/brains/local/documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ path: 'agent-notes.md', content: '' }),
      }),
    );
    expect(created.status, await created.clone().text()).toBe(201);
    const comment = await brain.fetch(
      new Request(`http://127.0.0.1${comments}`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          'openknowledge-session-name': 'claude-code',
          'openknowledge-session-id': 'comment-session',
        },
        body: JSON.stringify({
          path: 'agent-notes.md',
          target: { kind: 'document' },
          visibility: 'shared',
          body: 'Written by an agent',
          idempotencyKey: crypto.randomUUID(),
        }),
      }),
    );
    expect(comment.status, await comment.clone().text()).toBe(201);
    const db = openNodeSqliteDb(databasePath, { fileMustExist: true });
    try {
      expect(
        (
          await db.query(
            'SELECT created_by AS createdBy, principal_id AS principalId, actor_session_id AS sessionId, actor_session_name AS sessionName FROM comment_threads',
          )
        ).rows,
      ).toEqual([
        {
          createdBy: principal.id,
          principalId: principal.id,
          sessionId: 'comment-session',
          sessionName: 'claude-code',
        },
      ]);
    } finally {
      db.close();
    }
  } finally {
    await brain.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a page an agent named restore-bot creates shares one history entry with the edit made right after it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'node-restore-named-agent-'));
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: principal,
  });
  const send = (path: string, init?: RequestInit) =>
    brain.fetch(
      new Request(`http://127.0.0.1${path}`, {
        ...init,
        headers: {
          'content-type': 'application/json',
          'openknowledge-connection-type': 'cli',
          ...Object.fromEntries(new Headers(init?.headers)),
        },
      }),
    );
  try {
    const created = await send('/v1/brains/local/documents', {
      method: 'POST',
      headers: {
        'openknowledge-session-id': 'restore-create',
        'openknowledge-session-name': 'restore-bot',
      },
      body: JSON.stringify({ path: 'plan.md', content: '# Plan\n' }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const metadata = await send(`/v1/brains/${brainId}/documents/lookup?path=plan.md`);
    expect(metadata.status, await metadata.clone().text()).toBe(200);
    const { id } = (await metadata.json()) as { id: string };
    const edited = await send(`/v1/brains/${brainId}/documents/${id}/content/write`, {
      method: 'POST',
      body: JSON.stringify({ content: '\nNext\n', mode: 'append' }),
    });
    expect(edited.status, await edited.clone().text()).toBe(200);

    const listed = await send(`/v1/brains/${brainId}/documents/${id}/versions`);
    expect(listed.status, await listed.clone().text()).toBe(200);
    const { items } = (await listed.json()) as {
      items: {
        contributors: {
          createdBy: { id: string } | null;
          actor: { name: string } | null;
        }[];
      }[];
    };
    expect(
      items.map((item) => item.contributors.map(({ createdBy, actor }) => [createdBy?.id, actor])),
    ).toEqual([
      [
        [principal.id, null],
        [principal.id, { name: expect.any(String) }],
      ],
    ]);
  } finally {
    await brain.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the config carries the identity of the caller the host admitted, using the local profile only for the pinned local principal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'node-local-identity-'));
  try {
    const identities: unknown[] = [];
    const hosts = [
      { localPrincipal: principal },
      { principalResolver: localTokenResolver('config-secret', 'config-user') },
      {
        localPrincipal: principal,
        principalResolver: localTokenResolver('config-secret', 'config-user'),
      },
      {
        localPrincipal: principal,
        principalResolver: localTokenResolver('config-secret', principal.id),
      },
    ];
    for (const host of hosts) {
      const brain = await startNodeBrain({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        databasePath: join(directory, `project-${String(identities.length)}.sqlite`),
        brainId,
        ...host,
      });
      try {
        const config = await brain.fetch(
          new Request('http://127.0.0.1/v1/brains/local/bootstrap', {
            headers: {
              'openknowledge-connection-type': 'cli',
              authorization: 'Bearer config-secret',
            },
          }),
        );
        expect(config.status).toBe(200);
        identities.push(BrainBootstrapSchema.parse(await config.json()).localIdentity);
      } finally {
        await brain.close();
      }
    }
    const admitted = {
      id: 'config-user',
      displayName: 'config-user',
      displayEmail: '',
      source: 'authenticated',
    };
    expect(identities).toEqual([
      {
        id: principal.id,
        displayName: principal.displayName,
        displayEmail: principal.displayEmail,
        source: principal.source,
      },
      admitted,
      admitted,
      { ...admitted, id: principal.id, displayName: principal.id },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the config advertises the search provider only when the host mounts search', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'node-search-provider-'));
  try {
    const advertised: (string | undefined)[] = [];
    for (const search of [
      undefined,
      {
        service: {
          buildSearchResponse: () => Promise.reject(new Error('search is not exercised')),
          prewarm() {},
        },
      },
    ]) {
      const brain = await startNodeBrain({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        databasePath: join(directory, `project-${String(advertised.length)}.sqlite`),
        brainId,
        localPrincipal: principal,
        ...(search === undefined ? {} : { search }),
      });
      try {
        const config = await brain.fetch(
          new Request('http://127.0.0.1/v1/brains/local/bootstrap', {
            headers: { 'openknowledge-connection-type': 'cli' },
          }),
        );
        expect(config.status).toBe(200);
        advertised.push(((await config.json()) as { searchProvider?: string }).searchProvider);
      } finally {
        await brain.close();
      }
    }
    expect(advertised).toEqual([null, 'sqlite-fts5']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('attachment leaves other routes and upgrades to its listener and releases only its resources', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'node-attachment-'));
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: principal,
  });
  const server = createServer();
  const attachment = attachNodeBrain(server, brain);
  server.on('request', (request, response) =>
    attachment.middleware(request, response, () => {
      response.end('vite');
    }),
  );
  const hmr = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    if (request.url === '/hmr') hmr.handleUpgrade(request, socket, head, (ws) => ws.send('hmr'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TCP listener required');
  const url = `http://127.0.0.1:${address.port}`;
  try {
    expect(
      await fetch(`${url}/`, { headers: { 'openknowledge-connection-type': 'cli' } }).then(
        (response) => response.text(),
      ),
    ).toBe('vite');
    const ws = new WebSocket(`${url.replace('http:', 'ws:')}/hmr`);
    const [message] = await once(ws, 'message');
    expect(message.toString()).toBe('hmr');
    ws.close();
    await once(ws, 'close');
    for (const path of ['/v1/brains/local/bootstrap', comments, '/mcp']) {
      for (const origin of [
        'https://evil.example',
        'null',
        'file://',
        'file://localhost',
        'capacitor://localhost',
        'ftp://localhost',
      ]) {
        const response = await fetch(`${url}${path}`, {
          headers: { 'openknowledge-connection-type': 'cli', origin },
        });
        expect(response.status, `${path} from ${origin}`).toBe(403);
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
      }
      expect(
        (
          await fetch(`${url}${path}`, {
            headers: { 'openknowledge-connection-type': 'cli', 'x-forwarded-for': '127.0.0.1' },
          })
        ).status,
      ).toBe(403);
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const request = httpRequest(
          `${url}${path}`,
          { headers: { host: 'evil.example' } },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        request.on('error', reject);
        request.end();
      });
      expect(status).toBe(403);
    }
    for (const origin of ['null', 'file://']) {
      const preflight = await fetch(`${url}/mcp`, {
        method: 'OPTIONS',
        headers: {
          'openknowledge-connection-type': 'cli',
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      });
      expect(preflight.status).toBe(403);
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
      const apiPreflight = await fetch(`${url}/v1/brains/local/documents`, {
        method: 'OPTIONS',
        headers: {
          'openknowledge-connection-type': 'cli',
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      });
      expect(apiPreflight.status, origin).toBe(403);
      expect(apiPreflight.headers.get('access-control-allow-origin')).toBeNull();
      expect(apiPreflight.headers.get('access-control-allow-methods')).toBeNull();
      const write = await fetch(`${url}/v1/brains/local/documents`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          origin,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ path: 'unauthorized.md', content: '' }),
      });
      expect(write.status).toBe(403);
    }
    for (const origin of ['null', 'file://']) {
      const opaque = new WebSocket(`${url.replace('http:', 'ws:')}/collab`, { origin });
      const [error] = await once(opaque, 'error');
      expect(error, origin).toBeInstanceOf(Error);
      opaque.terminate();
    }
    const app = new WebSocket(`${url.replace('http:', 'ws:')}/collab`, {
      origin: 'ok-app://localhost',
    });
    await once(app, 'open');
    app.close();
    const admitted = await fetch(`${url}/mcp`, {
      method: 'OPTIONS',
      headers: {
        'openknowledge-connection-type': 'cli',
        origin: url,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'mcp-method, mcp-name, mcp-protocol-version',
      },
    });
    expect(admitted.status).toBe(204);
    const allowed = admitted.headers.get('access-control-allow-headers') ?? '';
    for (const header of ['Mcp-Method', 'Mcp-Name', 'MCP-Protocol-Version'])
      expect(allowed, header).toContain(header);
    const listing = await fetch(`${url}/v1/brains/local/files`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    }).then((response) => response.json());
    expect(listing.items).toEqual([]);
    await attachment.close();
    await attachment.close();
    expect(server.listening).toBe(true);
    expect(
      (
        await brain.fetch(
          new Request(`${url}/v1/brains/local/server`, {
            headers: { 'openknowledge-connection-type': 'cli' },
          }),
        )
      ).status,
    ).toBe(200);
  } finally {
    await attachment.close();
    hmr.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await brain.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a local route that throws answers a /v1 error or breaks its started response, and the listener keeps serving', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'node-attachment-local-route-'));
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: principal,
  });
  const server = createServer();
  const attachment = attachNodeBrain(server, brain, {
    localApi: {
      owns: (path) => path.startsWith('/v1/local/'),
      routeLabel: async () => undefined,
      handle: async (request, response) => {
        if (request.url === '/v1/local/skills') throw new Error('skills scan failed');
        if (request.url !== '/v1/local/partial') return false;
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.write('partial');
        throw new Error('skills scan failed midway');
      },
    },
  });
  server.on('request', (request, response) =>
    attachment.middleware(request, response, () => {
      response.writeHead(404);
      response.end();
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TCP listener required');
  const url = `http://127.0.0.1:${address.port}`;
  const get = (path: string) =>
    fetch(`${url}${path}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      signal: AbortSignal.timeout(5_000),
    });
  try {
    const failed = await get('/v1/local/skills');
    expect(failed.status).toBe(500);
    expect(failed.headers.get('connection')).toBe('close');
    expect(failed.headers.get('content-type')).toBe('application/json');
    expect(failed.headers.get('cache-control')).toBe('no-store');
    expect(failed.headers.get('x-request-id')).toBeTruthy();
    expect(failed.headers.has('retry-after')).toBe(false);
    expect(await failed.json()).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal server error.',
      data: { type: 'urn:openknowledge:error:internal' },
    });
    const partial = await get('/v1/local/partial');
    expect(partial.status).toBe(200);
    await expect(partial.text()).rejects.toThrow();
    const config = await get('/v1/brains/local/bootstrap');
    expect(config.status).toBe(200);
    expect(await config.json()).toMatchObject({ projectId: brainId });
  } finally {
    await attachment.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await brain.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('runtime shutdown drains an admitted write before closing storage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'node-drain-'));
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const options = {
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: principal,
  };
  const brain = await startNodeBrain(options);
  const create = brain.runtime.application.createDocumentWithContent;
  if (typeof create !== 'function') throw new Error('The host must support document creation.');
  brain.runtime.application.createDocumentWithContent = async (
    ...args: Parameters<typeof create>
  ) => {
    entered.resolve();
    await released.promise;
    return create(...args);
  };
  try {
    const pending = brain.fetch(
      new Request('http://localhost/v1/brains/local/documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ path: 'drained.md', content: '# Drained\n' }),
      }),
    );
    await entered.promise;
    const closing = brain.close();
    expect(
      (
        await brain.fetch(
          new Request('http://localhost/v1/brains/local/server', {
            headers: { 'openknowledge-connection-type': 'cli' },
          }),
        )
      ).status,
    ).toBe(503);
    released.resolve();
    const completed = await pending;
    expect(completed.status, await completed.clone().text()).toBe(201);
    await closing;
    const reopened = await startNodeBrain(options);
    try {
      const response = await reopened.fetch(
        new Request(`http://localhost/v1/brains/${brainId}/documents/content?path=drained.md`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ document: { path: 'drained.md' } });
    } finally {
      await reopened.close();
    }
  } finally {
    released.resolve();
    brain.runtime.application.createDocumentWithContent = create;
    await brain.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the brain HTTP surface exposes no approval decision routes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'node-approvals-'));
  const host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: principal,
    brainName: 'notes',
  });
  try {
    for (const request of [
      new Request(`${host.url}/api/approvals`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
      new Request(`${host.url}/api/approvals/some-id`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    ]) {
      const response = await fetch(request, {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      const body = await response.text();
      expect(response.status, body).toBe(404);
      expect(JSON.parse(body)).toEqual({
        type: 'urn:openknowledge:error:not-found',
        title: 'API endpoint not found.',
        status: 404,
        detail: `No handler for ${request.method} ${new URL(request.url).pathname}`,
      });
    }
  } finally {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the SQLite listener refuses settings reads and changes from an unapproved origin', async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'sqlite-settings-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: principal,
  });
  onTestFinished(() => brain.close());
  const host = await listenNodeBrain(brain);
  onTestFinished(() => host.close());
  const url = `${host.url}/v1/brains/local/settings`;
  const headers = { 'openknowledge-connection-type': 'cli' };
  const read = await fetch(url, { headers });
  expect(read.status).toBe(200);
  const answer = await read.json();
  expect(answer).not.toHaveProperty('unreadable');
  expect(answer).toMatchObject({
    settings: { 'validation.links': { capabilities: { change: { allowed: true, reasons: [] } } } },
  });
  const denied = { ...headers, origin: 'https://example.com' };
  const blocked = await fetch(url, { headers: denied });
  expect(blocked.status).toBe(403);
  const error = await blocked.json();
  expect(error.code).toBe('INVALID_ORIGIN');
  expect(error).not.toHaveProperty('data.reasons');
  const refused = await fetch(url, {
    method: 'PATCH',
    headers: { ...denied, 'content-type': 'application/json' },
    body: JSON.stringify({ reset: ['validation.links'] }),
  });
  expect(refused.status).toBe(403);
  const refusal = await refused.json();
  expect(refusal.code).toBe('INVALID_ORIGIN');
  expect(refusal).not.toHaveProperty('data.reasons');
});
