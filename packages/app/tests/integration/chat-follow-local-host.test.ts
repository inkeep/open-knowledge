import { randomUUID } from 'node:crypto';
import { HocuspocusProvider } from '@hocuspocus/provider';
import {
  type AgentFlashEntry,
  threadAgentSessionId,
} from '@inkeep/openknowledge-core/types/awareness';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, expect, type TestContext, test } from 'vitest';
import * as Y from 'yjs';
import { latestThreadWrite } from '@/components/acp/presence-follow';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { agentFlashFollowWriter } from '@/presence/follow-target-store';
import { followedAgentPresence } from '@/presence/followed-agent-presence';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { readLocalConfig } from './local-identity.test-helper';
import {
  createDocument,
  createTestServer,
  pollUntil,
  type TestServer,
  waitForSync,
} from './test-harness';

const CHAT_CONNECTION_HEADER = 'openknowledge-session-id';

let server: TestServer;
let system: HocuspocusProvider;
const suiteReleases: Array<() => Promise<void> | void> = [];
let suiteClosed = false;

async function releaseAll(releases: Array<() => Promise<void> | void>): Promise<void> {
  const failures: unknown[] = [];
  for (const release of releases.reverse()) {
    try {
      await release();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Suite cleanup failed');
}

function ownForSuite(release: () => Promise<void> | void): void {
  if (suiteClosed) void releaseAll([release]);
  else suiteReleases.push(release);
}

beforeAll(async () => {
  const booting = createTestServer();
  ownForSuite(() =>
    booting.then(
      (booted) => booted.cleanup(),
      () => undefined,
    ),
  );
  server = await booting;
  system = await syncedProvider('__system__', ownForSuite);
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  suiteClosed = true;
  await releaseAll(suiteReleases.splice(0));
});

async function syncedProvider(
  name: string,
  own: (release: () => void) => void,
): Promise<HocuspocusProvider> {
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${server.port}/collab`,
    name,
    document,
  });
  own(() => {
    provider.destroy();
    document.destroy();
  });
  await waitForSync(provider);
  return provider;
}

async function followAsThisHostsPerson(context: TestContext): Promise<void> {
  const { principal } = await readLocalConfig(server.baseUrl);
  context.signal.throwIfAborted();
  setBrowserBrainId('local');
  context.onTestFinished(() => setBrowserBrainId(null));
  expect(bindBrowserBrainPrincipal(principal)).toBe(true);
}

async function chatMcpClient(context: TestContext, path: '/brain-mcp', thread: string) {
  const client = await connectFetchMcpClient(
    `http://127.0.0.1:${server.port}${path}`,
    (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set('openknowledge-connection-type', 'desktop_acp_mcp');
      headers.set(CHAT_CONNECTION_HEADER, thread);
      return fetch(url, { ...init, headers });
    },
  );
  if (context.signal.aborted) {
    await client.close();
    context.signal.throwIfAborted();
  }
  context.onTestFinished(() => client.close());
  return client;
}

async function pageFlashes(context: TestContext, documentPath: string) {
  await createDocument(server.port, documentPath);
  context.signal.throwIfAborted();
  const page = await syncedProvider(documentPath, (release) => context.onTestFinished(release));
  return page.document.getMap<AgentFlashEntry>('agent-flash');
}

test("a chat's own write through this host's project MCP door moves the person following it", async (context) => {
  await followAsThisHostsPerson(context);
  const thread = randomUUID();
  const chat = threadAgentSessionId(thread);
  const documentPath = `chat-follow-${randomUUID().slice(0, 8)}.md`;
  const flashes = await pageFlashes(context, documentPath);
  const opened = new Set<string>();
  const followedInChatPanel = new Set<string>();
  const onAwareness = () => {
    const doc = followedAgentPresence(system.awareness, chat)?.writingDoc;
    if (doc != null) opened.add(doc);
    const write = latestThreadWrite(system.awareness, thread, Date.now());
    if (write !== null) followedInChatPanel.add(write.doc);
  };
  system.awareness?.on('change', onAwareness);
  context.onTestFinished(() => system.awareness?.off('change', onAwareness));
  const client = await chatMcpClient(context, '/brain-mcp', thread);

  const written = await client.callTool({
    name: 'exec',
    arguments: { command: `printf '%s\\n' 'chat line' >> '${documentPath}'` },
  });
  expect(written.isError ?? false, JSON.stringify(written)).toBe(false);
  await pollUntil(() => flashes.size > 0, 5_000, 20, 'the chat write flashes the page');
  await pollUntil(
    () => followedInChatPanel.size > 0,
    5_000,
    20,
    "the chat's presence reaches the follower",
  );

  expect({
    opens: [...opened],
    followsInChatPanel: [...followedInChatPanel],
    scrolls: [...flashes.values()].map((entry) => agentFlashFollowWriter(entry)),
  }).toEqual({ opens: [documentPath], followsInChatPanel: [documentPath], scrolls: [chat] });
});
