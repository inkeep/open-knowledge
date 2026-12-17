import { HocuspocusProvider } from '@hocuspocus/provider';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMdRequest,
  createPageRequest,
  createTestServer,
  type TestServer,
  waitForSync,
} from './test-harness';

interface PresenceEntry {
  readonly threadId?: string;
  readonly displayName: string;
  readonly currentDoc?: string;
  readonly mode: string;
  readonly ts: number;
}

let server: TestServer;
let system: HocuspocusProvider;

beforeAll(async () => {
  server = await createTestServer();
  system = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: '__system__',
    document: new Y.Doc(),
  });
  await waitForSync(system);
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  system.destroy();
  await server.cleanup();
});

function presenceWhere(
  matches: (key: string, entry: PresenceEntry) => boolean,
): PresenceEntry | undefined {
  for (const state of system.awareness?.getStates().values() ?? []) {
    const entries = (state.agentPresence as Record<string, PresenceEntry> | undefined) ?? {};
    for (const [key, entry] of Object.entries(entries)) if (matches(key, entry)) return entry;
  }
  return undefined;
}

async function presenceSettlesWhere(
  label: string,
  matches: (key: string, entry: PresenceEntry) => boolean,
  since: number,
): Promise<PresenceEntry> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const entry = presenceWhere(matches);
    if (entry && entry.ts >= since && entry.mode === 'idle') return entry;
    if (Date.now() > deadline)
      throw new Error(
        `presence for ${label} did not settle to idle on the system document; last seen ${entry === undefined ? 'nothing' : `mode ${entry.mode} at ${entry.ts}`}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function presenceSettlesOn(documentPath: string, since: number): Promise<PresenceEntry> {
  return presenceSettlesWhere(
    `the agent that wrote ${documentPath}`,
    (_key, seen) => seen.currentDoc === documentPath,
    since,
  );
}

async function writeAs(writer: { agentId: string; agentName?: string }, documentPath: string) {
  const response = await agentWriteMdRequest(server, {
    markdown: '# Written\n',
    documentPath,
    position: 'replace',
    ...writer,
  });
  expect(response.ok).toBe(true);
}

describe('an agent edit reaches the system document as presence', () => {
  test('a named agent appears on the document it wrote, settled to idle', async () => {
    const documentPath = `agent-write-presence/named-${crypto.randomUUID().slice(0, 8)}.md`;
    const since = Date.now();
    await writeAs({ agentId: 'presence-writer', agentName: 'Claude T1' }, documentPath);
    const entry = await presenceSettlesOn(documentPath, since);
    expect(entry).toMatchObject({
      displayName: 'Claude T1',
      currentDoc: documentPath,
      mode: 'idle',
    });
  });

  test('a writer named only by its connection id appears on the document it wrote, settled to idle', async () => {
    const documentPath = `agent-write-presence/unnamed-${crypto.randomUUID().slice(0, 8)}.md`;
    const since = Date.now();
    await writeAs({ agentId: 'unnamed-presence-writer' }, documentPath);
    const entry = await presenceSettlesOn(documentPath, since);
    expect(entry).toMatchObject({ currentDoc: documentPath, mode: 'idle' });
  });

  test('a named agent that only creates a page appears on that page, settled to idle', async () => {
    const documentPath = `agent-write-presence/created-${crypto.randomUUID().slice(0, 8)}.md`;
    const since = Date.now();
    const response = await createPageRequest(
      server,
      { path: documentPath, content: '# Created\n' },
      {
        headers: {
          [SESSION_ID_HEADER]: 'creating-presence-writer',
          [SESSION_NAME_HEADER]: 'Claude Creator',
        },
      },
    );
    expect(response.status).toBe(201);
    const entry = await presenceSettlesWhere(
      `the agent that created ${documentPath}`,
      (_key, seen) => seen.currentDoc === documentPath,
      since,
    );
    expect(entry).toMatchObject({ displayName: 'Claude Creator', mode: 'idle' });
  });

  test("a Desktop chat that creates a page keeps naming its chat on that page's avatar", async () => {
    const documentPath = `agent-write-presence/chat-created-${crypto.randomUUID().slice(0, 8)}.md`;
    const since = Date.now();
    const response = await createPageRequest(
      server,
      { path: documentPath, content: '# Created\n' },
      {
        headers: {
          [SESSION_ID_HEADER]: 'chat-thread-presence',
          [SESSION_NAME_HEADER]: 'Claude Code',
          [CONNECTION_TYPE_HEADER]: 'desktop_acp_cli',
        },
      },
    );
    expect(response.status).toBe(201);
    const entry = await presenceSettlesOn(documentPath, since);
    expect(entry).toMatchObject({ threadId: 'chat-thread-presence', mode: 'idle' });
  });
});
