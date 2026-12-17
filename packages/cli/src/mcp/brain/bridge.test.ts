import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { NATIVE_SIGN_IN_RESOURCE_PATH } from '@inkeep/openknowledge-core';
import { CloudKeyringUnavailableError } from '@inkeep/openknowledge-core/cloud-auth';
import {
  openKnowledgeUserHomeDir,
  serveCloudTokens,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ossInstall } from '../../brain/oss-install.test-helper.ts';
import { authenticatedCloudFetch, runCloudMcpBridge } from './bridge.ts';

const endpoint = 'https://cloud.example.com/mcp';
const resource = `https://cloud.example.com${NATIVE_SIGN_IN_RESOURCE_PATH}`;

describe('authenticatedCloudFetch', () => {
  test('gets a fresh token for each request', async () => {
    let count = 0;
    const send = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      return new Response(headers.get('authorization'));
    });
    const authorized = authenticatedCloudFetch(
      endpoint,
      resource,
      async () => ({ resource, token: `token-${++count}` }),
      send,
    );
    expect(await (await authorized(endpoint)).text()).toBe('Bearer token-1');
    expect(await (await authorized(endpoint)).text()).toBe('Bearer token-2');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[1]?.redirect).toBe('error');
  });

  test('refuses a different target before sending a credential', async () => {
    const credential = vi.fn(async () => ({ resource, token: 'secret' }));
    const send = vi.fn(async () => new Response());
    const authorized = authenticatedCloudFetch(endpoint, resource, credential, send);
    await expect(authorized('https://other.example.com/mcp')).rejects.toThrow(
      'unexpected resource',
    );
    expect(credential).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  test('refuses a changed sign-in before sending a token', async () => {
    const send = vi.fn(async () => new Response());
    const authorized = authenticatedCloudFetch(
      endpoint,
      resource,
      async () => ({ resource: 'https://other.example.com/mcp', token: 'secret' }),
      send,
    );
    await expect(authorized(endpoint)).rejects.toThrow('sign-in changed');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('runCloudMcpBridge', () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function proxy(env: Record<string, string | undefined> = {}) {
    const proxied = `https://cloud.example.com${NATIVE_SIGN_IN_RESOURCE_PATH}`;
    const home = await mkdtemp(join(tmpdir(), 'ok-proxy-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    writeFederatedMcpPointer(home, {
      resource: proxied,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    const server = await serveCloudTokens(home, async (asked) =>
      asked === proxied ? { token: 'proxy-token', expiresAt: Date.now() + 300_000 } : null,
    );
    cleanups.push(() => new Promise((closed) => server.close(closed)));
    const sent: { name?: string }[] = [];
    const connections: (string | null)[] = [];
    const identities: { type: string | null; name: string | null }[] = [];
    const targets: string[] = [];
    const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      targets.push(String(input instanceof Request ? input.url : input));
      const headers = new Headers(init?.headers);
      connections.push(headers.get('openknowledge-session-id'));
      identities.push({
        type: headers.get('openknowledge-connection-type'),
        name: headers.get('openknowledge-session-name'),
      });
      const body = JSON.parse(String(init?.body ?? (input as Request).body)) as {
        id: number;
        params?: { name?: string };
      };
      sent.push({ name: body.params?.name });
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: 'forwarded' }] },
      });
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    cleanups.push(async () => {
      stdin.end();
    });
    const lines = createInterface({ input: stdout });
    const answers: Record<string, unknown>[] = [];
    const waiters: (() => void)[] = [];
    lines.on('line', (line) => {
      answers.push(JSON.parse(line) as Record<string, unknown>);
      for (const waiter of waiters.splice(0)) waiter();
    });
    await runCloudMcpBridge(proxied, { home, fetch: send as typeof fetch, stdin, stdout, env });
    const call = async (id: number, args: Record<string, unknown>) => {
      const answered = answers.length;
      stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'upload', arguments: args } })}\n`,
      );
      while (answers.length === answered) await new Promise<void>((woke) => waiters.push(woke));
      return answers[answered] as { id: number; result: { structuredContent?: unknown } };
    };
    return { call, sent, connections, identities, targets, stdin, answers };
  }

  test('the bridge sends to /mcp while signed in under the app sign-in resource', async () => {
    const bridge = await proxy();
    await bridge.call(1, { op: { kind: 'request' }, project: 'acme/wine' });
    expect(bridge.targets).toEqual(['https://cloud.example.com/mcp']);
  });

  test('every call through one bridge carries the same connection id, and another bridge gets its own', async () => {
    const first = await proxy();
    await first.call(1, { op: { kind: 'request' }, project: 'acme/wine' });
    await first.call(2, { op: { kind: 'request' }, project: 'acme/wine' });
    const second = await proxy();
    await second.call(1, { op: { kind: 'request' }, project: 'acme/wine' });

    const [id] = first.connections;
    expect(id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(first.connections).toEqual([id, id]);
    expect(second.connections).toEqual([expect.not.stringMatching(`^${id}$`)]);
    expect(second.connections[0]).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });

  test('a pinned OK_CONNECTION_ID or a harness session id is sent instead of a minted one', async () => {
    const pinned = await proxy({ OK_CONNECTION_ID: 'pinned-connection' });
    await pinned.call(1, { op: { kind: 'request' }, project: 'acme/wine' });
    const harness = await proxy({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'harness-session' });
    await harness.call(1, { op: { kind: 'request' }, project: 'acme/wine' });

    expect(pinned.connections).toEqual(['pinned-connection']);
    expect(harness.connections).toEqual(['harness-session']);
  });

  test('a proxy a Desktop chat starts names the chat, its thread and its agent on every call', async () => {
    const chat = await proxy({
      OPENKNOWLEDGE_HOSTED_AGENT: '1',
      OK_CONNECTION_ID: 'thread-7',
      OK_AGENT_NAME: 'codex',
    });
    await chat.call(1, { op: { kind: 'request' }, project: 'acme/wine' });
    const person = await proxy();
    await person.call(1, { op: { kind: 'request' }, project: 'acme/wine' });

    expect(chat.connections).toEqual(['thread-7']);
    expect(chat.identities).toEqual([{ type: 'desktop_acp_mcp', name: 'codex' }]);
    expect(person.identities).toEqual([{ type: 'local_mcp', name: null }]);
  });

  test('an upload by local path is answered here and never sent to Cloud, while other uploads pass through', async () => {
    const { call, sent } = await proxy();

    const refused = await call(7, {
      path: '/Users/me/Downloads/diagram.png',
      project: 'acme/wine',
    });
    expect(refused.id).toBe(7);
    expect(refused.result.structuredContent).toEqual({
      error: {
        code: 'local-path-unavailable',
        message: expect.stringContaining('openknowledge-cloud upload FILE --brain SCOPE/NAME'),
        retryable: false,
      },
    });
    expect(JSON.stringify(refused)).not.toContain('Downloads');
    expect(sent).toEqual([]);

    const passed = await call(8, { op: { kind: 'request' }, project: 'acme/wine' });
    expect(passed.id).toBe(8);
    expect(sent).toEqual([{ name: 'upload' }]);
  });

  test('a stdin message over the MCP request limit is refused here and the session keeps forwarding', async () => {
    const { call, sent, stdin, answers } = await proxy();
    const prefix =
      '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"upload","arguments":{"pad":"';
    const suffix = '"}},"id":5}\n';
    const big = Buffer.from(
      prefix + 'x'.repeat(11 * 1024 * 1024 - prefix.length - suffix.length) + suffix,
    );
    for (let offset = 0; offset < big.length; offset += 1024 * 1024) {
      stdin.write(big.subarray(offset, offset + 1024 * 1024));
    }
    await vi.waitFor(() => expect(answers).toHaveLength(1));

    const passed = await call(6, { op: { kind: 'request' }, project: 'acme/wine' });

    expect(answers[0]).toMatchObject({
      id: 5,
      error: {
        message: expect.stringContaining('request-too-large'),
        data: { code: 'request-too-large' },
      },
    });
    expect(passed.id).toBe(6);
    expect(sent).toEqual([{ name: 'upload' }]);
  });
});

test.each(['changed', 'legacy'])(
  '%s MCP pointer explains how a person can sign in',
  async (kind) => {
    const home = await mkdtemp(join(tmpdir(), 'ok-mcp-advice-'));
    try {
      if (kind === 'legacy')
        writeFederatedMcpPointer(home, {
          resource: endpoint,
          issuer: 'https://cloud.example.com/auth',
          keyringService: 'openknowledge-cloud-host',
        });
      await expect(runCloudMcpBridge(endpoint, { home })).rejects.toThrow(
        'Sign in in the OpenKnowledge app',
      );
      await expect(runCloudMcpBridge(endpoint, { home })).rejects.toThrow(
        'an agent should ask the user',
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test('a CLI sign-in the credential store cannot read reaches the agent with its cause and the credential store remedy', async () => {
  const proxied = `https://cloud.example.com${NATIVE_SIGN_IN_RESOURCE_PATH}`;
  const home = await mkdtemp(join(tmpdir(), 'ok-mcp-cli-store-'));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  try {
    const directory = join(openKnowledgeUserHomeDir(home), 'cloud-cli');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'account.json'),
      JSON.stringify({
        resource: proxied,
        issuer: 'https://cloud.example.com',
        keyringService: 'synthetic-keyring',
      }),
    );
    const send = vi.fn(async () => new Response());
    const answers: { id?: number; error?: { message?: string } }[] = [];
    createInterface({ input: stdout }).on('line', (line) => answers.push(JSON.parse(line)));
    await runCloudMcpBridge(proxied, {
      home,
      fetch: send as typeof fetch,
      stdin,
      stdout,
      cliAuth: {
        token: async () => {
          throw new CloudKeyringUnavailableError(new Error('synthetic store refusal'), true);
        },
      },
    });
    stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: {} } })}\n`,
    );
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(answers[0]?.id).toBe(1);
    expect(answers[0]?.error?.message).toContain('system credential store');
    expect(answers[0]?.error?.message).toContain('Cause: synthetic store refusal');
    expect(send).not.toHaveBeenCalled();
  } finally {
    stdin.end();
    await rm(home, { recursive: true, force: true });
  }
});

test('with the app signed in and not answering, the bridge sends nothing and never asks the terminal sign-in for a token', async () => {
  const proxied = `https://cloud.example.com${NATIVE_SIGN_IN_RESOURCE_PATH}`;
  const home = await mkdtemp(join(tmpdir(), 'ok-mcp-app-only-'));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  try {
    writeFederatedMcpPointer(home, {
      resource: proxied,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    const directory = join(openKnowledgeUserHomeDir(home), 'cloud-cli');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'account.json'),
      JSON.stringify({
        resource: proxied,
        issuer: 'https://cloud.example.com/auth',
        keyringService: 'synthetic-keyring',
      }),
    );
    const send = vi.fn(async () => new Response());
    const terminalToken = vi.fn(async () => ({
      token: 'terminal-token',
      expiresAt: Date.now() + 600_000,
    }));
    const answers: { id?: number; error?: { message?: string } }[] = [];
    createInterface({ input: stdout }).on('line', (line) => answers.push(JSON.parse(line)));
    await runCloudMcpBridge(proxied, {
      home,
      fetch: send as typeof fetch,
      stdin,
      stdout,
      cliAuth: { token: terminalToken },
    });
    stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: {} } })}\n`,
    );
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(answers[0]?.id).toBe(1);
    expect(answers[0]?.error?.message).toContain('OpenKnowledge is not running');
    expect(terminalToken).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally {
    stdin.end();
    await rm(home, { recursive: true, force: true });
  }
});

test('a bundled device proxy refuses with guidance before looking for a sign-in', async () => {
  const home = ossInstall();
  await expect(runCloudMcpBridge(resource, { home })).rejects.toThrow(/OK_CLOUD_ORIGIN/);
});
