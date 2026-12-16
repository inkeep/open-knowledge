import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY, SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import type { Principal } from '@inkeep/openknowledge-server';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, expect, test } from 'vitest';
import * as Y from 'yjs';
import { bootNodeBrain, type NodeBrain } from './boot.ts';

function localMcpFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set(CONNECTION_TYPE_HEADER, 'local_mcp');
  return fetch(input, { ...init, headers });
}

const person: Principal = {
  id: 'principal-agent-reply-test',
  displayName: 'Sam Rivera',
  displayEmail: 'sam@example.test',
  display_name: 'Sam Rivera',
  display_email: 'sam@example.test',
  source: 'synthesized',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const brainId = '32345678-1234-4234-8234-123456789012';
const comments = `/v1/brains/${brainId}/comments`;

interface SystemMessage {
  readonly ch: string;
  readonly [field: string]: unknown;
}

let directory = '';
let host: NodeBrain;
let agent: Awaited<ReturnType<typeof connectFetchMcpClient>>;
let window: { messages: SystemMessage[]; close(): void };

async function openWindow(): Promise<typeof window> {
  const messages: SystemMessage[] = [];
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `${host.url.replace('http:', 'ws:')}/collab`,
    name: SYSTEM_DOC_NAME,
    document,
    onStateless: ({ payload }) => {
      messages.push(JSON.parse(payload) as SystemMessage);
    },
  });
  await new Promise<void>((resolve) => provider.on('synced', () => resolve()));
  return {
    messages,
    close() {
      provider.destroy();
      document.destroy();
    },
  };
}

async function seedDocument(path: string): Promise<string> {
  const created = await fetch(`${host.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path, content: '' }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `${host.url.replace('http:', 'ws:')}/collab`,
    name: path,
    document,
  });
  try {
    await expect.poll(() => provider.isSynced).toBe(true);
    const docId = document.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY);
    if (typeof docId !== 'string') throw new Error(`expected a document id for ${path}`);
    return docId;
  } finally {
    provider.destroy();
    document.destroy();
  }
}

async function personStartsThread(docId: string, body: string): Promise<string> {
  const response = await fetch(`${host.url}${comments}`, {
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
      body,
      idempotencyKey: crypto.randomUUID(),
    }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

async function personReplies(threadId: string, body: string): Promise<void> {
  const response = await fetch(`${host.url}${comments}/${threadId}/messages`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      origin: host.url,
    },
    body: JSON.stringify({ body, idempotencyKey: crypto.randomUUID() }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
}

async function agentComments(op: Record<string, unknown>): Promise<string> {
  const result = await agent.callTool({ name: 'comments', arguments: { op } });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const answer = result.structuredContent as { id?: string; threadId?: string };
  const threadId = op.kind === 'create' ? answer.id : answer.threadId;
  if (threadId === undefined) throw new Error(`No thread in ${JSON.stringify(answer)}`);
  return threadId;
}

function agentReplies(): SystemMessage[] {
  return window.messages.filter((message) => message.ch === 'agent-reply');
}

async function commentsRefreshed(after: number): Promise<void> {
  await expect
    .poll(() => window.messages.filter((message) => message.ch === 'comments').length)
    .toBeGreaterThan(after);
}

function commentsSignals(): number {
  return window.messages.filter((message) => message.ch === 'comments').length;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'node-agent-reply-'));
  host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: person,
    brainName: 'Roadmap',
  });
  agent = await connectFetchMcpClient(`${host.url}/mcp`, localMcpFetch);
  window = await openWindow();
}, 30_000);

afterAll(async () => {
  window?.close();
  await agent?.close();
  await host?.close();
  await rm(directory, { recursive: true, force: true });
});

test('an agent reply in a thread the person wrote in reaches the person’s brain window', async () => {
  const docId = await seedDocument('plans/q3.md');
  const threadId = await personStartsThread(docId, 'Can you check the numbers?');
  const before = agentReplies().length;

  await agentComments({ kind: 'create_message', threadId, body: 'The numbers add up.' });

  await expect.poll(() => agentReplies().length).toBe(before + 1);
  expect(agentReplies().at(-1)).toEqual({
    v: 1,
    ch: 'agent-reply',
    seq: expect.any(Number),
    threadId,
    title: 'q3',
    agentName: "Sam Rivera's fetch-test-client",
  });
});

test('an agent reply in a thread only agents wrote in reaches no one', async () => {
  await seedDocument('notes.md');
  const threadId = await agentComments({
    kind: 'create',
    path: 'notes.md',
    target: { kind: 'document' },
    visibility: 'shared',
    body: 'Started a checklist.',
  });
  const before = agentReplies().length;
  const signals = commentsSignals();

  await agentComments({ kind: 'create_message', threadId, body: 'Checked the first item.' });

  await commentsRefreshed(signals);
  expect(agentReplies()).toHaveLength(before);
});

test('the person’s own reply and an agent starting a thread announce nothing', async () => {
  const docId = await seedDocument('handbook.md');
  const threadId = await personStartsThread(docId, 'Draft the intro.');
  const before = agentReplies().length;

  await personReplies(threadId, 'Also the outro.');
  const signals = commentsSignals();
  await agentComments({
    kind: 'create',
    path: 'handbook.md',
    target: { kind: 'document' },
    visibility: 'shared',
    body: 'Opened a new thread.',
  });

  await commentsRefreshed(signals);
  expect(agentReplies()).toHaveLength(before);
});
