import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { colorFromSeed, iconFromClientName } from '@inkeep/openknowledge-core';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  BROADCASTER_EVICTION_MS,
  KEEPALIVE_PRESENCE_REFRESH_MS,
  toBroadcasterKey,
} from '@inkeep/openknowledge-server';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { type RunningNodeBrain, startNodeBrain } from './boot.ts';
import { asCli } from './connection-type.test-helper.ts';
import { attachNodeBrain } from './listener.ts';
import { localTokenResolver } from './token-resolver.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const brainId = '62345678-1234-4234-8234-123456789012';
const token = 'keepalive-cleanup-secret';

interface Host {
  readonly brain: RunningNodeBrain;
  readonly port: number;
}

async function bootTokenHost(
  agentSessionOptions?: Parameters<typeof startNodeBrain>[0]['agentSessionOptions'],
  principal = 'keepalive-user',
): Promise<Host> {
  const directory = await mkdtemp(join(tmpdir(), 'node-keepalive-cleanup-'));
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    principalResolver: localTokenResolver(token, principal),
    ...(agentSessionOptions === undefined ? {} : { agentSessionOptions }),
  });
  const server = createServer();
  const attachment = attachNodeBrain(server, brain, { keepaliveGraceMs: 50 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  onTestFinished(async () => {
    await attachment.close();
    server.close();
    await brain.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { brain, port: address.port };
}

interface Minted {
  readonly session: string;
  readonly key: string;
  readonly presence: string;
}

function postEdit(
  host: Host,
  docName: string,
  connectionId: string,
  agentName?: string,
): Promise<Response> {
  return writeDocumentAt(
    `http://127.0.0.1:${host.port}/v1/brains/${brainId}`,
    `${docName}.md`,
    { content: '# Edited\n', mode: 'replace' },
    {
      headers: {
        authorization: `Bearer ${token}`,
        [SESSION_ID_HEADER]: connectionId,
        ...(agentName === undefined ? {} : { [SESSION_NAME_HEADER]: agentName }),
      },
      send: (url, init) => host.brain.fetch(new Request(url, asCli(init))),
    },
  );
}

async function edit(
  host: Host,
  docName: string,
  connectionId: string,
  agentName?: string,
): Promise<Minted> {
  const response = await postEdit(host, docName, connectionId, agentName);
  expect(response.status, await response.clone().text()).toBe(200);
  const { sessionId: session } = (await response.json()) as { sessionId: string };
  const presence = await vi.waitFor(() => {
    const found = presenceOn(host, docName);
    if (found === undefined) throw new Error(`expected an agent writing ${docName}`);
    return found;
  });
  return { session, key: toBroadcasterKey(session), presence };
}

function presenceOn(host: Host, docName: string): string | undefined {
  const entries = Object.entries(host.brain.runtime.agentPresence.getPresenceMap());
  return entries.find(([, entry]) => entry.currentDoc === docName)?.[0];
}

async function createdByPerson(host: Host): Promise<string> {
  const name = docName();
  const response = await host.brain.fetch(
    new Request(`http://127.0.0.1:${host.port}/v1/brains/${brainId}/documents`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ path: `${name}.md`, content: '# Seed\n' }),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(201);
  return name;
}

function openKeepalive(host: Host, connectionId: string): Promise<WebSocket> {
  const query = new URLSearchParams({
    connectionId,
    displayName: 'Claude Code',
    clientName: 'claude-code',
    colorSeed: connectionId,
  });
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${host.port}/collab/keepalive?${query}`);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

async function closeSocket(socket: WebSocket): Promise<void> {
  const closed = once(socket, 'close');
  socket.close();
  await closed;
}

const docName = () => `keepalive-${randomUUID().slice(0, 8)}`;

test('a keepalive without credentials closes the session and presence a bearer-authenticated named edit opened', async () => {
  const host = await bootTokenHost();
  const { agentPresence, application } = host.brain.runtime;
  const agent = `token-agent-${randomUUID().slice(0, 8)}`;
  const doc = docName();
  const keepalive = await openKeepalive(host, agent);
  const { key, presence } = await edit(host, doc, agent, 'claude-code');
  expect(application.sessionManager.hasSession(doc, key)).toBe(true);
  expect(agentPresence.getPresenceMap()[presence]).toBeDefined();
  await closeSocket(keepalive);
  await vi.waitFor(() => {
    expect(application.sessionManager.hasSession(doc, key)).toBe(false);
    expect(agentPresence.getPresenceMap()).toEqual({});
  });
});

test('a keepalive closes the session and presence of an unnamed caller whose connection id has the mcp- prefix', async () => {
  const host = await bootTokenHost();
  const { agentPresence, application } = host.brain.runtime;
  const agent = `mcp-${randomUUID().slice(0, 8)}`;
  const doc = docName();
  const keepalive = await openKeepalive(host, agent);
  const { key, presence } = await edit(host, doc, agent);
  expect(application.sessionManager.hasSession(doc, key)).toBe(true);
  expect(agentPresence.getPresenceMap()[presence]).toBeDefined();
  await closeSocket(keepalive);
  await vi.waitFor(() => {
    expect(application.sessionManager.hasSession(doc, key)).toBe(false);
    expect(agentPresence.getPresenceMap()).toEqual({});
  });
});

test('a keepalive adds no presence entry beside the one its connection edits share', async () => {
  const host = await bootTokenHost();
  const { agentPresence } = host.brain.runtime;
  const agent = `token-agent-${randomUUID().slice(0, 8)}`;
  await openKeepalive(host, agent);
  const named = await edit(host, docName(), agent, 'claude-code');
  const unnamed = await edit(host, docName(), agent);
  await openKeepalive(host, agent);
  expect(unnamed.presence).toBe(named.presence);
  expect(Object.keys(agentPresence.getPresenceMap())).toEqual([named.presence]);
});

test('a keepalive named after another caller session leaves that session and its presence open', async () => {
  const host = await bootTokenHost();
  const { agentPresence, application } = host.brain.runtime;
  const victimDoc = docName();
  const victim = await edit(host, victimDoc, `victim-${randomUUID().slice(0, 8)}`, 'claude-code');
  await closeSocket(await openKeepalive(host, victim.key));
  await closeSocket(await openKeepalive(host, victim.session));
  const bystanderDoc = docName();
  const bystanderId = `bystander-${randomUUID().slice(0, 8)}`;
  const bystanderKeepalive = await openKeepalive(host, bystanderId);
  const bystander = await edit(host, bystanderDoc, bystanderId, 'claude-code');
  await closeSocket(bystanderKeepalive);
  await vi.waitFor(() =>
    expect(application.sessionManager.hasSession(bystanderDoc, bystander.key)).toBe(false),
  );
  expect(application.sessionManager.hasSession(victimDoc, victim.key)).toBe(true);
  expect(agentPresence.getPresenceMap()[victim.presence]).toBeDefined();
});

test('a live keepalive keeps its recorded keys while more edit-only connections than the ledger holds record theirs', async () => {
  const host = await bootTokenHost({ maxRecordedConnections: 4 });
  const { application } = host.brain.runtime;
  const agent = `held-${randomUUID().slice(0, 8)}`;
  const doc = docName();
  const keepalive = await openKeepalive(host, agent);
  const { key } = await edit(host, doc, agent, 'claude-code');
  for (let i = 0; i < 6; i++)
    await edit(host, docName(), `edit-only-${i}-${randomUUID().slice(0, 8)}`);
  await closeSocket(keepalive);
  await vi.waitFor(() => expect(application.sessionManager.hasSession(doc, key)).toBe(false));
});

test('a keepalive that never edits shows its agent in presence until its grace cleanup', async () => {
  const host = await bootTokenHost();
  const { agentPresence } = host.brain.runtime;
  const agent = `mcp-${randomUUID().slice(0, 8)}`;
  const keepalive = await openKeepalive(host, agent);
  expect(Object.keys(agentPresence.getPresenceMap())).toEqual([toBroadcasterKey(agent)]);
  expect(agentPresence.getPresenceMap()[toBroadcasterKey(agent)]?.displayName).toBe('Claude Code');
  await closeSocket(keepalive);
  await vi.waitFor(() => expect(agentPresence.getPresenceMap()).toEqual({}));
});

test('a keepalive keeps its agent in presence when the first edit on its connection is refused', async () => {
  const host = await bootTokenHost({ maxSessions: 1, minEvictableIdleMs: 60_000 });
  const { agentPresence } = host.brain.runtime;
  await edit(host, docName(), `holder-${randomUUID().slice(0, 8)}`, 'claude-code');
  const agent = `refused-${randomUUID().slice(0, 8)}`;
  await openKeepalive(host, agent);
  const refused = await postEdit(host, await createdByPerson(host), agent, 'claude-code');
  expect(refused.status, await refused.clone().text()).toBe(503);
  expect(agentPresence.getPresenceMap()[toBroadcasterKey(agent)]?.displayName).toBe('Claude Code');
});

async function awaitBystanderCleanup(host: Host): Promise<void> {
  const doc = docName();
  const id = `bystander-${randomUUID().slice(0, 8)}`;
  const keepalive = await openKeepalive(host, id);
  const bystander = await edit(host, doc, id, 'claude-code');
  await closeSocket(keepalive);
  await vi.waitFor(() =>
    expect(host.brain.runtime.application.sessionManager.hasSession(doc, bystander.key)).toBe(
      false,
    ),
  );
}

test('a keepalive named after a key in a namespace the server derives from identity neither refreshes nor clears it', async () => {
  const host = await bootTokenHost();
  const { agentPresence } = host.brain.runtime;
  const derived = [
    `agent-mcp-sign-in-${'a'.repeat(43)}`,
    `agent-api-caller-${'b'.repeat(43)}`,
    `agent-writer-${'c'.repeat(43)}`,
  ];
  const ts = Date.now() - 1_000;
  for (const key of derived)
    agentPresence.setPresence(key, {
      displayName: 'Victim',
      icon: iconFromClientName('claude-code'),
      color: colorFromSeed(key),
      currentDoc: 'victim',
      mode: 'idle',
      ts,
    });
  for (const key of derived) {
    const keepalive = await openKeepalive(host, key);
    expect(agentPresence.getPresenceMap()[key]?.ts).toBe(ts);
    await closeSocket(keepalive);
  }
  await awaitBystanderCleanup(host);
  for (const key of derived)
    expect(agentPresence.getPresenceMap()[key]).toMatchObject({ displayName: 'Victim', ts });
});

test('a keepalive named after the presence key the server minted for an unnamed caller neither refreshes nor clears it', async () => {
  const host = await bootTokenHost(undefined, 'local-user');
  const { agentPresence } = host.brain.runtime;
  const client = await connectFetchMcpClient(
    `http://127.0.0.1:${host.port}/mcp`,
    (input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('openknowledge-connection-type'))
        headers.set('openknowledge-connection-type', 'cli');
      headers.set('authorization', `Bearer ${token}`);
      return host.brain.fetch(new Request(input, { ...init, headers }));
    },
  );
  onTestFinished(() => client.close());
  const ran = await client.callTool({
    name: 'exec',
    arguments: { command: "printf '# Fallback\\n' > fallback.md" },
  });
  expect(ran.structuredContent).toMatchObject({ exitCode: 0 });
  const [minted, ...others] = Object.keys(agentPresence.getPresenceMap());
  expect(others).toEqual([]);
  expect(minted).toMatch(/^agent-writer-/);
  if (minted === undefined) throw new Error('expected the unnamed caller in presence');
  const ts = agentPresence.getPresenceMap()[minted]?.ts;
  const keepalive = await openKeepalive(host, minted);
  expect(agentPresence.getPresenceMap()[minted]?.ts).toBe(ts);
  await closeSocket(keepalive);
  await awaitBystanderCleanup(host);
  expect(agentPresence.getPresenceMap()[minted]?.ts).toBe(ts);
});

test('a keepalive named after a key the server minted for an unnamed caller does not take it, and leaves the minted entry at its grace cleanup', async () => {
  const host = await bootTokenHost(undefined, 'local-user');
  const { agentPresence } = host.brain.runtime;
  const client = await connectFetchMcpClient(
    `http://127.0.0.1:${host.port}/mcp`,
    (input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('openknowledge-connection-type'))
        headers.set('openknowledge-connection-type', 'cli');
      headers.set('authorization', `Bearer ${token}`);
      return host.brain.fetch(new Request(input, { ...init, headers }));
    },
  );
  onTestFinished(() => client.close());
  const write = async (file: string) =>
    expect(
      (
        await client.callTool({
          name: 'exec',
          arguments: { command: `printf '# Fallback\\n' > ${file}.md` },
        })
      ).structuredContent,
    ).toMatchObject({ exitCode: 0 });
  await write('first');
  const [minted] = Object.keys(agentPresence.getPresenceMap());
  if (minted === undefined) throw new Error('expected the unnamed caller in presence');
  agentPresence.clearPresence(minted);
  const keepalive = await openKeepalive(host, minted);
  expect(agentPresence.getPresenceMap()[minted]).toBeUndefined();
  await write('second');
  const written = agentPresence.getPresenceMap()[minted];
  expect(written?.currentDoc).toBe('second');
  await closeSocket(keepalive);
  await awaitBystanderCleanup(host);
  expect(agentPresence.getPresenceMap()[minted]).toEqual(written);
});

test('a keepalive whose id only looks like a key the server derives from identity shows its own agent until its grace cleanup', async () => {
  const host = await bootTokenHost(undefined, 'local-user');
  const { agentPresence } = host.brain.runtime;
  for (const id of ['my-anonymous', 'mcp-local-user', `a-local-${randomUUID()}`]) {
    const keepalive = await openKeepalive(host, id);
    expect(agentPresence.getPresenceMap()[toBroadcasterKey(id)]?.displayName).toBe('Claude Code');
    await closeSocket(keepalive);
    await vi.waitFor(() => expect(agentPresence.getPresenceMap()).toEqual({}));
  }
});

test("a keepalive's own presence entry stays fresh past the presence eviction window, also after a refused first edit", async () => {
  const host = await bootTokenHost({ maxSessions: 1, minEvictableIdleMs: 60_000 });
  const { agentPresence } = host.brain.runtime;
  await edit(host, docName(), `holder-${randomUUID().slice(0, 8)}`, 'claude-code');
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const agent = `refused-${randomUUID().slice(0, 8)}`;
  const key = toBroadcasterKey(agent);
  await openKeepalive(host, agent);
  const refused = await postEdit(host, await createdByPerson(host), agent, 'claude-code');
  expect(refused.status, await refused.clone().text()).toBe(503);
  vi.advanceTimersByTime(BROADCASTER_EVICTION_MS + KEEPALIVE_PRESENCE_REFRESH_MS);
  const entry = agentPresence.getPresenceMap()[key];
  expect(entry?.displayName).toBe('Claude Code');
  expect(Date.now() - (entry?.ts ?? 0)).toBeLessThan(BROADCASTER_EVICTION_MS);
  vi.useRealTimers();
});

test('a keepalive named after the connection id a named edit sent keeps that edit fresh in presence', async () => {
  const host = await bootTokenHost();
  const { agentPresence } = host.brain.runtime;
  const agent = `fold-probe-${randomUUID().slice(0, 8)}`;
  const { presence: key } = await edit(host, docName(), agent, 'fold-probe');
  expect(agentPresence.getPresenceMap()[key]).toBeDefined();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const keepalive = await openKeepalive(host, agent);
  onTestFinished(() => closeSocket(keepalive));
  vi.advanceTimersByTime(BROADCASTER_EVICTION_MS + KEEPALIVE_PRESENCE_REFRESH_MS);
  expect(Date.now() - (agentPresence.getPresenceMap()[key]?.ts ?? 0)).toBeLessThan(
    KEEPALIVE_PRESENCE_REFRESH_MS,
  );
});
