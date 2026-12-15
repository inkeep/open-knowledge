import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { z } from 'zod';
import { bootNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

test('Node MCP authenticates and shares document lifecycle and checkpoints with HTTP', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'project-mcp-'));
  const host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId: '12345678-1234-4234-8234-123456789012',
    principalResolver: localTokenResolver('mcp-secret', 'local-person'),
  });
  try {
    const refused = await fetch(`${host.url}/mcp`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      method: 'POST',
      body: '{}',
    });
    expect(refused.status).toBe(401);
    const oversized = await new Promise<{ status: number | undefined; body: string }>(
      (resolve, reject) => {
        const request = httpRequest(
          `${host.url}/mcp`,
          {
            method: 'POST',
            headers: {
              authorization: 'Bearer mcp-secret',
              'content-type': 'application/json',
              'transfer-encoding': 'chunked',
            },
          },
          (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
              body += chunk;
            });
            response.on('end', () => resolve({ status: response.statusCode, body }));
            response.on('error', reject);
          },
        );
        request.on('error', reject);
        for (let index = 0; index < 129; index += 1) request.write('x'.repeat(64 * 1024));
        request.end();
      },
    );
    expect(oversized.status).toBe(413);
    expect(JSON.parse(oversized.body)).toMatchObject({
      error: { data: { code: 'request-too-large', appliedNothing: true } },
    });
    const foreign = await fetch(`${host.url}/mcp`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        origin: 'https://foreign.example',
        authorization: 'Bearer mcp-secret',
      },
      body: '{}',
    });
    expect(foreign.status).toBe(403);
    const malformed = await fetch(`${host.url}/mcp`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        authorization: 'Bearer mcp-secret',
        'content-type': 'application/json',
      },
      body: '{',
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { data: { code: 'parse-error' } } });
    const unsupported = await fetch(`${host.url}/mcp`, {
      headers: { 'openknowledge-connection-type': 'cli', authorization: 'Bearer mcp-secret' },
    });
    expect(unsupported.status).toBe(405);
    expect(unsupported.headers.get('allow')).toBe('POST');
    const client = await connectFetchMcpClient(`${host.url}/mcp`, async (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('openknowledge-connection-type'))
        headers.set('openknowledge-connection-type', 'cli');
      headers.set('authorization', 'Bearer mcp-secret');
      return fetch(input, {
        ...init,
        headers,
      });
    });
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
        'exec',
        'properties',
        'versions',
        'skills',
        'search',
        'comments',
        'links',
        'brains',
        'trash',
        'settings',
      ]);
      const search = await client.callTool({ name: 'search', arguments: { query: 'notes' } });
      expect(search.isError).toBe(true);
      expect(search.structuredContent).toMatchObject({
        error: { code: 'api-unavailable', message: expect.not.stringContaining('Cloud') },
      });
      const readFile = await client.callTool({ name: 'read_asset', arguments: { path: 'a.png' } });
      expect(readFile.isError).toBe(true);
      expect(JSON.stringify(readFile.content)).toContain('unsupported-brain');
      const assetVersions = await client.callTool({
        name: 'versions',
        arguments: { op: { kind: 'list_asset', assetId: generateResourceId('asset') } },
      });
      expect(assetVersions.structuredContent).toEqual({
        error: {
          code: 'not-implemented',
          message:
            '`list_asset` is not available on this connection, so nothing ran. A local brain keeps no versions of uploaded files, so there are none to list, read or restore.',
          retryable: false,
        },
      });
      async function exec(command: string) {
        const result = await client.callTool({ name: 'exec', arguments: { command } });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ exitCode: 0 });
        return result.structuredContent;
      }
      await exec("printf '# First\\n' > notes.md");
      const metadata = await client.callTool({
        name: 'versions',
        arguments: { op: { kind: 'lookup_document', path: 'notes.md' } },
      });
      expect(metadata.isError, JSON.stringify(metadata)).not.toBe(true);
      const { id: documentId } = z.object({ id: z.string() }).parse(metadata.structuredContent);
      const listed = await client.callTool({
        name: 'versions',
        arguments: { op: { kind: 'list_document', documentId, limit: 1 } },
      });
      expect(listed.isError, JSON.stringify(listed)).not.toBe(true);
      const { version } = z
        .object({ items: z.tuple([z.object({ version: z.string() })]) })
        .parse(listed.structuredContent).items[0];
      await exec("cat notes.md > /dev/null && printf '# Second\\n' > notes.md");
      const restored = await client.callTool({
        name: 'versions',
        arguments: {
          op: { kind: 'restore_document', documentId, version },
        },
      });
      expect(restored.isError, JSON.stringify(restored)).not.toBe(true);
      const documentContent = (docName: string) =>
        fetch(
          `${host.url}/v1/brains/12345678-1234-4234-8234-123456789012/documents/content?${new URLSearchParams({ path: `${docName}.md` })}`,
          {
            headers: { 'openknowledge-connection-type': 'cli', authorization: 'Bearer mcp-secret' },
          },
        );
      const read = await documentContent('notes');
      expect((await read.json()).content).toBe('# First\n');
      await exec('mkdir moved && mv notes.md moved/renamed.md');
      expect(await exec('cat moved/renamed.md')).toMatchObject({ stdout: '# First\n' });
      await exec('rm moved/renamed.md');
      const missing = await documentContent('moved/renamed');
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({
        code: 'NOT_FOUND',
        data: { resource: 'document' },
      });
    } finally {
      await client.close();
    }
    const named = await connectFetchMcpClient(`${host.url}/mcp`, async (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('openknowledge-connection-type'))
        headers.set('openknowledge-connection-type', 'cli');
      headers.set('authorization', 'Bearer mcp-secret');
      headers.set('openknowledge-session-id', 'persistent-client');
      return fetch(input, {
        ...init,
        headers,
      });
    });
    await named.listTools();
    await named.close();
  } finally {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Node MCP answers a retryable identity outage, retry after 2 seconds, when principal resolution is unavailable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'project-mcp-unavailable-'));
  const host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId: '12345678-1234-4234-8234-123456789012',
    principalResolver: {
      name: 'unavailable',
      async resolve() {
        return { outcome: 'unavailable', reason: 'test outage' };
      },
    },
  });
  try {
    const response = await fetch(`${host.url}/mcp`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      method: 'POST',
      body: '{}',
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(await response.json()).toMatchObject({
      error: {
        data: { code: 'identity-unavailable', retryable: true, status: 503, appliedNothing: true },
      },
    });
  } finally {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(['legacy', 'modern'] as const)(
  'a %s destructive exec on an approval-labeled connection applies at once',
  async (era) => {
    const directory = await mkdtemp(join(tmpdir(), 'project-mcp-immediate-'));
    const host = await bootNodeBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      databasePath: join(directory, 'project.sqlite'),
      brainId: '12345678-1234-4234-8234-123456789012',
      principalResolver: localTokenResolver('mcp-secret', 'local-person'),
    });
    const document = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name: '__system__',
      document,
      token: JSON.stringify({ credential: 'mcp-secret', clientConnectionType: 'browser' }),
    });
    let contentType: string | null = null;
    const client = await connectFetchMcpClient(
      `${host.url}/mcp`,
      async (input, init) => {
        const headers = new Headers(init?.headers);
        if (!headers.has('openknowledge-connection-type'))
          headers.set('openknowledge-connection-type', 'cli');
        headers.set('authorization', 'Bearer mcp-secret');
        headers.set('x-ok-approval', 'ok-ui');
        const response = await fetch(input, {
          ...init,
          headers,
        });
        contentType = response.headers.get('content-type');
        return response;
      },
      { era },
    );
    try {
      await expect.poll(() => provider.isSynced).toBe(true);
      await client.callTool({ name: 'exec', arguments: { command: 'echo content > gone.md' } });

      const removed = await client.callTool({ name: 'exec', arguments: { command: 'rm gone.md' } });
      const result = removed.structuredContent as {
        error?: unknown;
        wrote: { path: string; op: string }[];
      };
      expect(removed.isError).toBeFalsy();
      expect(result.error).toBeUndefined();
      expect(result.wrote).toContainEqual(
        expect.objectContaining({ path: '/brain/gone.md', op: 'delete' }),
      );
      expect(result).not.toHaveProperty('approved');
      expect(contentType).toContain(era === 'modern' ? 'application/json' : 'text/event-stream');

      const listed = await client.callTool({ name: 'exec', arguments: { command: 'ls' } });
      expect((listed.structuredContent as { stdout: string }).stdout).not.toContain('gone.md');
    } finally {
      await client.close();
      provider.destroy();
      document.destroy();
      await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  10_000,
);

test('Node MCP serves a 2026-07-28 client discovery, tools and a tool call with no session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'project-mcp-modern-'));
  const host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId: '12345678-1234-4234-8234-123456789012',
    principalResolver: localTokenResolver('mcp-secret', 'local-person'),
  });
  const sessionIds: (string | null)[] = [];
  const authorized = async (input: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (!headers.has('openknowledge-connection-type'))
      headers.set('openknowledge-connection-type', 'cli');
    headers.set('authorization', 'Bearer mcp-secret');
    const response = await fetch(input, {
      ...init,
      headers,
    });
    sessionIds.push(response.headers.get('mcp-session-id'));
    return response;
  };
  const client = await connectFetchMcpClient(`${host.url}/mcp`, authorized, { era: 'modern' });
  try {
    expect(client.getProtocolEra()).toBe('modern');
    const discovered = await authorized(`${host.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-method': 'server/discover',
        'mcp-protocol-version': '2026-07-28',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'd1',
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'raw-probe', version: '0.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    expect((await discovered.json()).result).toMatchObject({
      supportedVersions: expect.arrayContaining(['2026-07-28']),
      capabilities: { tools: { listChanged: false } },
      resultType: 'complete',
    });
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'exec',
      'properties',
      'versions',
      'skills',
      'search',
      'comments',
      'links',
      'brains',
      'trash',
      'settings',
    ]);
    const ran = await client.callTool({
      name: 'exec',
      arguments: { command: "printf 'modern\\n' > modern.md && cat modern.md" },
    });
    expect(ran.structuredContent).toMatchObject({ exitCode: 0, stdout: 'modern\n' });
    expect(sessionIds.every((id) => id === null)).toBe(true);
  } finally {
    await client.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test('the Node host forwards the 2026-07-28 header and version ladder to the shared handler', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'project-mcp-ladder-'));
  const host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId: '12345678-1234-4234-8234-123456789012',
    principalResolver: localTokenResolver('mcp-secret', 'local-person'),
  });
  const modernMeta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'raw-probe', version: '0.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const post = async (headers: Record<string, string>, body: unknown) => {
    const response = await fetch(`${host.url}/mcp`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        authorization: 'Bearer mcp-secret',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      sessionId: response.headers.get('mcp-session-id'),
      body: JSON.parse(
        text.startsWith('event:') ? text.slice(text.indexOf('data: ') + 'data: '.length) : text,
      ) as { error?: { code: number }; result?: { protocolVersion?: string } },
    };
  };
  try {
    const mismatched = await post(
      { 'mcp-method': 'tools/call', 'mcp-name': 'versions', 'mcp-protocol-version': '2026-07-28' },
      {
        jsonrpc: '2.0',
        id: 'm1',
        method: 'tools/call',
        params: { name: 'exec', arguments: { command: 'ls' }, _meta: modernMeta },
      },
    );
    expect(mismatched.status).toBe(400);
    expect(mismatched.body.error?.code).toBe(-32020);

    const headerless = await post(
      { 'mcp-protocol-version': '2026-07-28' },
      { jsonrpc: '2.0', id: 'm2', method: 'tools/list', params: { _meta: modernMeta } },
    );
    expect(headerless.status).toBe(400);
    expect(headerless.body.error?.code).toBe(-32020);

    const outdated = await post(
      { 'mcp-method': 'tools/list', 'mcp-protocol-version': '2099-01-01' },
      {
        jsonrpc: '2.0',
        id: 'v1',
        method: 'tools/list',
        params: {
          _meta: { ...modernMeta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' },
        },
      },
    );
    expect(outdated.status).toBe(400);
    expect(outdated.body.error?.code).toBe(-32022);

    const unknown = await post(
      { 'mcp-method': 'roots/list', 'mcp-protocol-version': '2026-07-28' },
      { jsonrpc: '2.0', id: 'u1', method: 'roots/list', params: { _meta: modernMeta } },
    );
    expect(unknown.status).toBe(404);
    expect(unknown.body.error?.code).toBe(-32601);

    const handshake = await post(
      {},
      {
        jsonrpc: '2.0',
        id: 'h1',
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'older-revision-client', version: '0.0.1' },
        },
      },
    );
    expect(handshake.status).toBe(200);
    expect(handshake.sessionId).toMatch(/^okc1\./);
    expect(handshake.body.result?.protocolVersion).toBe('2025-06-18');
  } finally {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test('a local SQLite host answers to its own qualified name and refuses any other', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'project-mcp-selector-'));
  const host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId: '12345678-1234-4234-8234-123456789013',
    principalResolver: localTokenResolver('mcp-secret', 'local-person'),
    brain: { scope: 'this-device', name: 'wine' },
  });
  try {
    const client = await connectFetchMcpClient(`${host.url}/mcp`, async (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('openknowledge-connection-type'))
        headers.set('openknowledge-connection-type', 'cli');
      headers.set('authorization', 'Bearer mcp-secret');
      return fetch(input, {
        ...init,
        headers,
      });
    });
    try {
      const run = async (brain?: string) =>
        JSON.stringify(
          await client.callTool({
            name: 'exec',
            arguments: { command: 'ls', ...(brain === undefined ? {} : { brain }) },
          }),
        );
      for (const served of [undefined, 'wine', 'this-device/wine', 'brains/wine', 'projects/wine'])
        expect(await run(served)).not.toContain('unknown-brain');
      const refused = await run('beer');
      expect(refused).toContain('unknown-brain');
      expect(refused).toContain('this-device/wine');
    } finally {
      await client.close();
    }
  } finally {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});
