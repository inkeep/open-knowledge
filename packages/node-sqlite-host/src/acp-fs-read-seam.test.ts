import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AttachmentPart,
  ThreadEvent,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { AcpRegistry } from '../../server/src/acp/registry.ts';
import type { AcpThreadManager } from '../../server/src/acp/thread-manager.ts';
import { getLogger } from '../../server/src/logger.ts';
import { createFolderAgentThreads } from './agent-threads.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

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

let managers: AcpThreadManager[] = [];
let rigs: FolderHostRig[] = [];

afterEach(async () => {
  await Promise.allSettled(managers.map((m) => m.destroy()));
  managers = [];
  await Promise.allSettled(rigs.map((rig) => rig.close()));
  rigs = [];
}, TEST_TIMEOUT_MS);

async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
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

async function folderHostThreads(files: Readonly<Record<string, string>>) {
  const rig = await bootFolderHostRig(files);
  rigs.push(rig);
  const localDir = rig.host.lockDir;
  writeFixtureEntries(localDir);
  const opens = vi.spyOn(rig.host.runtime.application.sessionManager, 'getSession');
  const manager = createFolderAgentThreads(rig.host, () => ({ url: rig.url, port: rig.port }), {
    globalDir: join(rig.home, '.openknowledge'),
    testAgentsFile: join(localDir, 'acp-agents.json'),
    registry: new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () => {
        throw new Error('offline test');
      }) as typeof fetch,
    }),
  });
  managers.push(manager);
  return { rig, manager, opens };
}

describe('ACP fs reads through the folder host document read seam (real subprocess loop)', () => {
  test(
    'loaded docs answer live bytes, unloaded docs the stored head, absent docs -32002',
    async () => {
      const persistedAlpha = '# Alpha\n\npersisted alpha body\n';
      const storedBeta = '# Beta\n\nstored beta body\n';
      const { rig, manager, opens } = await folderHostThreads({
        'alpha.md': persistedAlpha,
        'beta.md': storedBeta,
      });
      const { hocuspocus, application } = rig.host.runtime;
      await waitFor(
        () =>
          application.documentReadService.exists(storedDocumentPath('alpha.md')) &&
          application.documentReadService.exists(storedDocumentPath('beta.md')),
        10_000,
        'seeded docs indexed',
      );

      const conn = await hocuspocus.openDirectConnection('alpha.md');
      try {
        await waitFor(
          () =>
            hocuspocus.documents.get('alpha.md')?.getText('source').toString() === persistedAlpha,
          10_000,
          'alpha loaded',
        );
        const alphaDoc = hocuspocus.documents.get('alpha.md');
        if (!alphaDoc) throw new Error('alpha did not load');
        alphaDoc.transact(() => alphaDoc.getText('source').insert(0, 'LIVE UNPERSISTED EDIT\n'));

        const residentBefore = hocuspocus.documents.size;
        const thread = await openFixtureThread(manager, 'fs-reader');

        await thread.runTurn('alpha.md');
        const alphaRead = markerPayload(thread.transcript(), 'READ_OK', 'alpha.md') as
          | { content: string }
          | undefined;
        expect(alphaRead).toBeDefined();
        expect(alphaRead?.content).toContain('LIVE UNPERSISTED EDIT');
        expect(alphaRead?.content).toContain('persisted alpha body');

        await thread.runTurn('beta.md');
        const betaRead = markerPayload(thread.transcript(), 'READ_OK', 'beta.md') as
          | { content: string }
          | undefined;
        expect(betaRead?.content).toBe(storedBeta);

        await thread.runTurn('ghost.md');
        const ghostRead = markerPayload(thread.transcript(), 'READ_ERR', 'ghost.md') as
          | { error: { code: number } }
          | undefined;
        expect(ghostRead).toBeDefined();
        expect(ghostRead?.error.code).toBe(-32002);
        expect(JSON.stringify(ghostRead?.error)).not.toContain('ENOENT');
        expect(JSON.stringify(ghostRead?.error)).not.toContain('-32603');

        await thread.runTurn('SKIP_READ', [{ kind: 'file', path: 'beta.md', name: 'beta.md' }]);
        const betaAttachment = markerPayload(thread.transcript(), 'SAW_RESOURCE', 'beta.md') as
          | { text: string | null }
          | undefined;
        expect(betaAttachment?.text).toBe(storedBeta);

        expect(opens).not.toHaveBeenCalled();
        expect(hocuspocus.documents.size).toBe(residentBefore);
        expect(hocuspocus.documents.has('beta.md')).toBe(false);
        expect(hocuspocus.documents.has('ghost')).toBe(false);
      } finally {
        await conn.disconnect();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a doc attachment rides as resource_link with seam-derived size for a no-embed agent',
    async () => {
      const storedBeta = '# Beta\n\nstored beta body — ünïcode\n';
      const { rig, manager, opens } = await folderHostThreads({ 'beta.md': storedBeta });
      const { hocuspocus, application } = rig.host.runtime;
      await waitFor(
        () => application.documentReadService.exists(storedDocumentPath('beta.md')),
        10_000,
        'beta indexed',
      );

      const thread = await openFixtureThread(manager, 'fs-reader-no-embed');
      await thread.runTurn('SKIP_READ', [{ kind: 'file', path: 'beta.md', name: 'beta.md' }]);
      const link = markerPayload(thread.transcript(), 'SAW_LINK', 'beta.md') as
        | { size: number | null }
        | undefined;
      expect(link?.size).toBe(Buffer.byteLength(storedBeta, 'utf8'));
      expect(Buffer.byteLength(storedBeta, 'utf8')).toBeGreaterThan(storedBeta.length);
      expect(hocuspocus.documents.has('beta.md')).toBe(false);
      expect(opens).not.toHaveBeenCalled();
    },
    TEST_TIMEOUT_MS,
  );
});
