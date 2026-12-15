import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AttachmentPart,
  ThreadEvent,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, describe, expect, test } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { localDocExtensions } from '../local-doc-extensions.ts';
import { getLogger } from '../logger.ts';
import { AcpRegistry } from './registry.ts';
import { AcpThreadManager } from './thread-manager.ts';

const log = getLogger('acp-fs-read-seam-test');

const TEST_TIMEOUT_MS = 60_000;

const FIXTURE_AGENT_SOURCE = `
import { createInterface } from 'node:readline';

const embed = process.env.FIXTURE_EMBED === '1';
let nextId = 1000;
const pending = new Map();
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const respond = (id, result) => send({ jsonrpc: '2.0', id, result });
const notifyChunk = (sessionId, text) =>
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: text + '\\n' },
      },
    },
  });
const request = (method, params) =>
  new Promise((resolveResponse) => {
    const id = nextId++;
    pending.set(id, resolveResponse);
    send({ jsonrpc: '2.0', id, method, params });
  });

async function handlePrompt(msg) {
  const sessionId = msg.params.sessionId;
  const blocks = msg.params.prompt ?? [];
  for (const block of blocks) {
    if (block.type === 'resource') {
      notifyChunk(
        sessionId,
        'SAW_RESOURCE:' +
          JSON.stringify({
            uri: block.resource.uri,
            mimeType: block.resource.mimeType ?? null,
            text: block.resource.text ?? null,
          }),
      );
    } else if (block.type === 'resource_link') {
      notifyChunk(
        sessionId,
        'SAW_LINK:' +
          JSON.stringify({ uri: block.uri, name: block.name, size: block.size ?? null }),
      );
    }
  }
  const text = (blocks.find((b) => b.type === 'text') ?? {}).text ?? '';
  const lines = text
    .split('\\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const path = lines[lines.length - 1] ?? '';
  if (path !== '' && path !== 'SKIP_READ') {
    const res = await request('fs/read_text_file', { sessionId, path });
    if (res.error !== undefined) {
      notifyChunk(sessionId, 'READ_ERR:' + JSON.stringify({ path, error: res.error }));
    } else {
      notifyChunk(sessionId, 'READ_OK:' + JSON.stringify({ path, content: res.result.content }));
    }
  }
  respond(msg.id, { stopReason: 'end_turn' });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === '') return;
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    const settle = pending.get(msg.id);
    pending.delete(msg.id);
    if (settle !== undefined) settle(msg);
    return;
  }
  if (msg.method === 'initialize') {
    respond(msg.id, {
      protocolVersion: msg.params.protocolVersion,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { embeddedContext: embed },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    respond(msg.id, { sessionId: 'fs-read-fixture-session' });
    return;
  }
  if (msg.method === 'session/prompt') {
    void handlePrompt(msg);
    return;
  }
  if (msg.id !== undefined) respond(msg.id, {});
});
`;

let dirs: string[] = [];
let managers: AcpThreadManager[] = [];

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  await Promise.allSettled(managers.map((m) => m.destroy()));
  managers = [];
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
}, TEST_TIMEOUT_MS);

async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function tripwireSessionManager(counter: { opens: number }): AgentSessionManager {
  return {
    getSession: async () => {
      counter.opens += 1;
      throw new Error('fs reads must not open an agent session');
    },
    closeAllForAgent: async () => {},
  } as unknown as AgentSessionManager;
}

function writeFixtureEntries(localDir: string): string {
  const agentPath = join(localDir, 'fs-reading-agent.mjs');
  writeFileSync(agentPath, FIXTURE_AGENT_SOURCE);
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([
      {
        id: 'fs-reader',
        name: 'FS Reader',
        command: 'node',
        args: [agentPath],
        env: { FIXTURE_EMBED: '1' },
      },
      {
        id: 'fs-reader-no-embed',
        name: 'FS Reader (no embed)',
        command: 'node',
        args: [agentPath],
        env: { FIXTURE_EMBED: '0' },
      },
    ]),
  );
  return agentPath;
}

interface FixtureThread {
  threadId: string;
  transcript: () => string;
  runTurn: (content: string, attachments?: readonly AttachmentPart[]) => Promise<void>;
}

async function openFixtureThread(
  manager: AcpThreadManager,
  agentId: string,
): Promise<FixtureThread> {
  const events: ThreadEvent[] = [];
  const info = await manager.createThread({ agent: { source: 'custom', id: agentId } });
  await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
    if (frame.op === 'event') events.push(frame.event);
    if (frame.op === 'events') events.push(...frame.events);
  });
  await waitFor(
    () => events.some((e) => e.kind === 'status' && e.status === 'ready'),
    20_000,
    'thread ready',
  );
  const transcript = () =>
    events
      .filter((e) => e.kind === 'session_update')
      .map((e) => {
        const update = e.update as { content?: { type?: string; text?: string } };
        return update.content?.type === 'text' ? (update.content.text ?? '') : '';
      })
      .join('');
  const runTurn = async (content: string, attachments?: readonly AttachmentPart[]) => {
    const endedBefore = events.filter((e) => e.kind === 'turn_ended').length;
    manager.sendPrompt(info.threadId, content, attachments);
    await waitFor(
      () => events.filter((e) => e.kind === 'turn_ended').length > endedBefore,
      20_000,
      `turn for ${content.slice(0, 40)}`,
    );
  };
  return { threadId: info.threadId, transcript, runTurn };
}

function markerPayload(transcript: string, marker: string, path: string): unknown {
  for (const line of transcript.split('\n')) {
    if (!line.startsWith(`${marker}:`)) continue;
    const payload = JSON.parse(line.slice(marker.length + 1)) as { path?: string; uri?: string };
    if (payload.path === path || payload.uri?.endsWith(path) === true) return payload;
  }
  return undefined;
}

describe('ACP fs reads through the document read seam (real subprocess loop)', () => {
  test(
    'a seam miss for a doc still on disk reads the disk bytes, not resource-not-found',
    async () => {
      const contentDir = tmp('ok-acp-fslag-content-');
      const onDisk = '# Gamma\n\nwritten but not yet indexed\n';
      writeFileSync(join(contentDir, 'gamma.md'), onDisk);

      const localDir = tmp('ok-acp-fslag-local-');
      writeFixtureEntries(localDir);
      const sessions = { opens: 0 };
      const manager = new AcpThreadManager({
        attachmentSources: 'project',
        docExtensions: localDocExtensions,
        contentDir,
        localDir,
        projectSkillSourceDir: null,
        testAgentsFile: join(localDir, 'acp-agents.json'),
        globalDir: null,
        registry: new AcpRegistry({
          localDir,
          log,
          fetchImpl: (async () => {
            throw new Error('offline test');
          }) as typeof fetch,
        }),
        sessionManager: tripwireSessionManager(sessions),
        isExcludedPath: () => false,
        isIgnoredPath: () => false,
        log,
        resolveLoginShellPath: async () => null,
        readDocText: async () => null,
      });
      managers.push(manager);

      const thread = await openFixtureThread(manager, 'fs-reader');

      await thread.runTurn('gamma.md');
      const gammaRead = markerPayload(thread.transcript(), 'READ_OK', 'gamma.md') as
        | { content: string }
        | undefined;
      expect(gammaRead).toBeDefined();
      expect(gammaRead?.content).toBe(onDisk);

      await thread.runTurn('ghost.md');
      const ghostRead = markerPayload(thread.transcript(), 'READ_ERR', 'ghost.md') as
        | { error: { code: number } }
        | undefined;
      expect(ghostRead?.error.code).toBe(-32002);

      expect(sessions.opens).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );
});
