import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { loadPrincipal } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import { connectFetchMcpClient } from '../../server/src/mcp/client.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

interface VersionContributor {
  readonly createdBy: { readonly userId: string } | null;
  readonly actor: { readonly name: string } | null;
}

function isAgentCredit(contributor: VersionContributor): boolean {
  return contributor.createdBy !== null && contributor.actor !== null;
}

function creditLine({ createdBy, actor }: VersionContributor) {
  return { person: createdBy?.userId, agent: actor?.name };
}

interface VersionEntry {
  readonly contributors: readonly VersionContributor[];
}

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolder() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-agent-credit-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'notes.md'), '# Notes\n');
  await writeFile(join(folder, 'fixme.md'), '# Fix me\n');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
  });
  hosts.push(host);
  await host.settleProjection(10_000);
  const principal = await loadPrincipal(folder);
  return { host, folder, principal };
}

async function documentIdAt(host: LocalFolderHost, docName: string): Promise<string> {
  const metadata = await fetch(
    `${host.url}/v1/brains/local/documents/lookup?${new URLSearchParams({ path: `${docName}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(metadata.status, await metadata.clone().text()).toBe(200);
  return ((await metadata.json()) as { id: string }).id;
}

async function agentVersions(host: LocalFolderHost, docName: string): Promise<VersionEntry[]> {
  await host.settleProjection(10_000);
  const id = await documentIdAt(host, docName);
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/${encodeURIComponent(id)}/versions?limit=50`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const { items } = (await response.json()) as { items: VersionEntry[] };
  return items.filter((item) => item.contributors.some(isAgentCredit));
}

function agentLines(entry: VersionEntry | undefined) {
  return entry?.contributors.filter(isAgentCredit).map(creditLine);
}

const CLI_PIPE_HEADERS = {
  'openknowledge-session-id': 'c0ffee00-1111-4222-8333-444455556666',
  'openknowledge-session-name': 'Codex',
};

function connectAsCliPipe(url: string) {
  return connectFetchMcpClient(
    url,
    (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('openknowledge-connection-type'))
        headers.set('openknowledge-connection-type', 'cli');
      for (const [name, value] of Object.entries(CLI_PIPE_HEADERS)) headers.set(name, value);
      return fetch(input, {
        ...init,
        headers,
      });
    },
    { name: CLI_PIPE_HEADERS['openknowledge-session-name'] },
  );
}

test('a shell write through /brain-mcp is credited to the local person via the agent that sent it', async () => {
  const { host, principal } = await bootFolder();
  const client = await connectAsCliPipe(`${host.url}/brain-mcp`);
  try {
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: "printf 'More.\\n' >> notes.md" },
    });
    expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);
  } finally {
    await client.close();
  }

  const entries = await agentVersions(host, 'notes');
  expect(entries).toHaveLength(1);
  expect(agentLines(entries[0])).toEqual([{ person: principal.id, agent: 'Codex' }]);
});

const FORWARDED_CLIENT = 'codex';

async function callAsForwardedClient(
  host: LocalFolderHost,
  connectionId: string,
  tool: string,
  args: Record<string, unknown>,
  sender: { readonly header: string; readonly client: string } = {
    header: FORWARDED_CLIENT,
    client: FORWARDED_CLIENT,
  },
) {
  const response = await fetch(`${host.url}/brain-mcp`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': tool,
      'mcp-protocol-version': '2026-07-28',
      'openknowledge-session-id': connectionId,
      'openknowledge-session-name': sender.header,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: {
        name: tool,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: sender.client, version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  const text = await response.text();
  const body = JSON.parse(
    text.startsWith('event:') ? text.slice(text.indexOf('data: ') + 'data: '.length) : text,
  ) as { result?: { isError?: boolean; content?: unknown }; error?: unknown };
  return { status: response.status, isError: body.result?.isError === true, body };
}

function creditedAgents(entries: readonly VersionEntry[]) {
  return entries.map((entry) => entry.contributors.filter(isAgentCredit).map(creditLine));
}

test('a page change through the properties tool names the client it came through, as a shell write does', async () => {
  const { host, principal } = await bootFolder();
  const connection = randomUUID();
  const shell = await callAsForwardedClient(host, connection, 'exec', {
    command: "printf 'More.\\n' >> notes.md",
  });
  expect([shell.status, shell.isError], JSON.stringify(shell.body)).toEqual([200, false]);
  const properties = await callAsForwardedClient(host, connection, 'properties', {
    documentId: await documentIdAt(host, 'fixme'),
    set: { status: 'final' },
  });
  expect([properties.status, properties.isError], JSON.stringify(properties.body)).toEqual([
    200,
    false,
  ]);
  const credited = { person: principal.id, agent: FORWARDED_CLIENT };

  expect(creditedAgents(await agentVersions(host, 'notes'))).toEqual([[credited]]);
  expect(creditedAgents(await agentVersions(host, 'fixme'))).toEqual([[credited]]);
});

test('a forwarded Claude.ai write is named by the session name it sent, as the writer credit reads it', async () => {
  const { host, principal } = await bootFolder();
  const written = await callAsForwardedClient(
    host,
    randomUUID(),
    'exec',
    { command: "printf 'More.\\n' >> notes.md" },
    { header: 'Anthropic-ClaudeAI', client: 'Anthropic/ClaudeAI' },
  );
  expect([written.status, written.isError], JSON.stringify(written.body)).toEqual([200, false]);

  expect(creditedAgents(await agentVersions(host, 'notes'))).toEqual([
    [{ person: principal.id, agent: 'Anthropic-ClaudeAI' }],
  ]);
});

test('a legacy handshake on /brain-mcp is named by the session name it sent, not its MCP client name', async () => {
  const { host, principal } = await bootFolder();
  const connectionId = randomUUID();
  const client = await connectFetchMcpClient(
    `${host.url}/brain-mcp`,
    (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('openknowledge-connection-type'))
        headers.set('openknowledge-connection-type', 'cli');
      headers.set('openknowledge-session-id', connectionId);
      headers.set('openknowledge-session-name', 'Codex');
      return fetch(input, {
        ...init,
        headers,
      });
    },
    { name: 'acme-agent' },
  );
  try {
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: "printf 'More.\\n' >> notes.md" },
    });
    expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);
  } finally {
    await client.close();
  }

  expect(creditedAgents(await agentVersions(host, 'notes'))).toEqual([
    [{ person: principal.id, agent: 'Codex' }],
  ]);
});

test.each(['browser', 'desktop', 'folder_sync'])(
  'the local MCP endpoint refuses %s, which would credit an agent write to the person',
  async (connectionType) => {
    const { host } = await bootFolder();
    const call = (type: string) =>
      fetch(`${host.url}/brain-mcp`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'openknowledge-connection-type': type,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    const admitted = await call('local_mcp');
    expect(admitted.status, await admitted.text()).toBe(200);
    const refused = await call(connectionType);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('Send one of cli, local_mcp');
  },
);
