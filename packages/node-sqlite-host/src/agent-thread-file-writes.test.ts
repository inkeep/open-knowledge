import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ThreadEvent,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { AcpRegistry, type AcpThreadManager, getLogger } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import { holdFirstOpenCheck, nextAdmission } from './first-open-window.test-helper.ts';
import {
  createFolderAgentThreads,
  type LocalFolderBrain,
  startLocalFolderBrain,
} from './local-folder.ts';

const log = getLogger('agent-thread-file-writes-test');

const TEST_TIMEOUT_MS = 60_000;

const NEW_PAGE = '# Agent notes\n\nThe agent wrote this page.\n';
const EDITED_PAGE = '# Today\n\nThe agent rewrote this page.\n';

const WRITER_AGENT_SOURCE = `
import { createInterface } from 'node:readline';

let nextId = 1000;
const pending = new Map();
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const respond = (id, result) => send({ jsonrpc: '2.0', id, result });
const report = (sessionId, text) =>
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text + '\\n' } },
    },
  });
const request = (method, params) =>
  new Promise((resolveResponse) => {
    const id = nextId++;
    pending.set(id, resolveResponse);
    send({ jsonrpc: '2.0', id, method, params });
  });

async function write(sessionId, { path, content }) {
  const response = await request('fs/write_text_file', { sessionId, path, content });
  report(sessionId, 'WROTE:' + JSON.stringify({ path, error: response.error ?? null }));
}

async function handlePrompt(msg) {
  const sessionId = msg.params.sessionId;
  const text = (msg.params.prompt ?? []).find((block) => block.type === 'text')?.text ?? '';
  const lines = text.split('\\n').map((line) => line.trim()).filter((line) => line !== '');
  const { writes } = JSON.parse(lines[lines.length - 1] ?? '{}');
  for (const entry of writes ?? []) await write(sessionId, entry);
  respond(msg.id, { stopReason: 'end_turn' });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === '') return;
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    const settle = pending.get(msg.id);
    pending.delete(msg.id);
    settle?.(msg);
    return;
  }
  if (msg.method === 'initialize') {
    respond(msg.id, {
      protocolVersion: msg.params.protocolVersion,
      agentCapabilities: { loadSession: false },
    });
    return;
  }
  if (msg.method === 'session/new') {
    respond(msg.id, { sessionId: 'writer-session' });
    return;
  }
  if (msg.method === 'session/prompt') {
    void handlePrompt(msg);
    return;
  }
  if (msg.id !== undefined) respond(msg.id, {});
});
`;

interface WriteOutcome {
  readonly path: string;
  readonly error: {
    readonly code?: number;
    readonly message?: string;
    readonly data?: unknown;
  } | null;
}

const roots: string[] = [];
const brains: LocalFolderBrain[] = [];
const managers: AcpThreadManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.destroy();
  for (const brain of brains.splice(0)) await brain.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function openFolder(
  files: Readonly<Record<string, string>>,
  holds: Pick<Parameters<typeof startLocalFolderBrain>[0], 'holdIntake' | 'holdPublication'> = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-agent-thread-writes-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const start = async () => {
    const started = await startLocalFolderBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      configHomeDir: join(root, 'home'),
      contentDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      ...holds,
    });
    brains.push(started);
    return started;
  };
  return { root, folder, project: await start(), start };
}

async function writerThreads(brain: LocalFolderBrain, root: string): Promise<AcpThreadManager> {
  const agents = join(root, 'agents');
  await mkdir(agents, { recursive: true });
  const script = join(agents, 'writer.mjs');
  await writeFile(script, WRITER_AGENT_SOURCE);
  await writeFile(
    join(brain.lockDir, 'acp-agents.json'),
    JSON.stringify([{ id: 'writer', name: 'Writer', command: process.execPath, args: [script] }]),
  );
  const threads = createFolderAgentThreads(brain, () => ({ url: 'http://127.0.0.1:1', port: 1 }), {
    globalDir: join(root, 'global'),
    testAgentsFile: join(brain.lockDir, 'acp-agents.json'),
    registry: new AcpRegistry({
      localDir: brain.lockDir,
      log,
      fetchImpl: (async () => {
        throw new Error('offline test');
      }) as typeof fetch,
    }),
  });
  managers.push(threads);
  return threads;
}

function eventLog() {
  const events: ThreadEvent[] = [];
  const waiters: Array<{ matches: () => boolean; resolve: () => void }> = [];
  const settle = () => {
    for (const waiter of waiters.splice(0)) {
      if (waiter.matches()) waiter.resolve();
      else waiters.push(waiter);
    }
  };
  return {
    events,
    sink(frame: ThreadServerFrame) {
      if (frame.op === 'event') events.push(frame.event);
      if (frame.op === 'events') events.push(...frame.events);
      settle();
    },
    until(matches: () => boolean): Promise<void> {
      if (matches()) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiters.push({ matches, resolve });
      return promise;
    },
  };
}

function writeOutcomes(events: readonly ThreadEvent[]): WriteOutcome[] {
  const transcript = events
    .filter((event) => event.kind === 'session_update')
    .map((event) => {
      const update = event.update as { content?: { type?: string; text?: string } };
      return update.content?.type === 'text' ? (update.content.text ?? '') : '';
    })
    .join('');
  return transcript
    .split('\n')
    .filter((line) => line.startsWith('WROTE:'))
    .map((line) => JSON.parse(line.slice('WROTE:'.length)) as WriteOutcome);
}

async function openWriter(threads: AcpThreadManager) {
  const frames = eventLog();
  const info = await threads.createThread({ agent: { source: 'custom', id: 'writer' } });
  await threads.subscribe(info.threadId, 0, (frame) => frames.sink(frame));
  await frames.until(() =>
    frames.events.some((event) => event.kind === 'status' && event.status === 'ready'),
  );
  return {
    threadId: info.threadId,
    async write(writes: readonly { path: string; content: string }[]): Promise<WriteOutcome[]> {
      const turns = () => frames.events.filter((event) => event.kind === 'turn_ended').length;
      const ended = turns();
      const seen = writeOutcomes(frames.events).length;
      threads.sendPrompt(info.threadId, JSON.stringify({ writes }));
      await frames.until(() => turns() > ended);
      return writeOutcomes(frames.events).slice(seen);
    },
  };
}

async function stored(brain: LocalFolderBrain, name: DocumentPath): Promise<string | null> {
  const read = await brain.runtime.application.documentReadService.readDoc(name);
  return read.ok ? read.content : null;
}

async function expectAgentCreatesPage(name: DocumentPath): Promise<void> {
  const {
    root,
    folder,
    project: brain,
    start,
  } = await openFolder({ 'journal/today.md': '# Today\n' });
  const threads = await writerThreads(brain, root);
  const writer = await openWriter(threads);
  const path = join(folder, name);

  expect(await writer.write([{ path, content: NEW_PAGE }])).toEqual([{ path, error: null }]);
  const created = brain.runtime.application.docRegistry.idForPath(name);
  expect(created).toBeDefined();
  expect(await stored(brain, name)).toBe(NEW_PAGE);

  await threads.destroy();
  expect(await brain.settleProjection(15_000)).toBe(true);
  expect(await readFile(path, 'utf8')).toBe(NEW_PAGE);
  await brain.close();

  const reopened = await start();
  expect(reopened.runtime.application.docRegistry.idForPath(name)).toBe(created);
  expect(await stored(reopened, name)).toBe(NEW_PAGE);
}

test(
  'an agent thread that writes a new page creates it, and the page reads back after the thread ends and after a restart',
  () => expectAgentCreatesPage(storedDocumentPath('journal/agent-notes.md')),
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread that writes a new page into folders that do not exist yet creates the folders with the page',
  () => expectAgentCreatesPage(storedDocumentPath('projects/launch/plan.md')),
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread that rewrites a page whose file changed outside keeps both versions and answers that both were kept',
  async () => {
    const saved = '# Today\n\nShared paragraph.\n\nTail.\n';
    const {
      root,
      folder,
      project: brain,
    } = await openFolder(
      { 'journal/today.md': saved },
      { holdIntake: (relPath) => relPath === 'journal/today.md' },
    );
    const writer = await openWriter(await writerThreads(brain, root));
    const path = join(folder, 'journal', 'today.md');
    await writeFile(path, saved.replace('Shared paragraph.', 'Shared paragraph, edited outside.'));

    const [answer] = await writer.write([
      {
        path,
        content: saved.replace('Shared paragraph.', 'Shared paragraph, edited by the agent.'),
      },
    ]);

    expect(answer?.error).toMatchObject({
      code: -32010,
      data: {
        type: 'urn:openknowledge:error:both-kept',
        outcome: 'both-kept',
        saved: true,
        nextStep: 're-read',
      },
    });
    const onDisk = await readFile(path, 'utf8');
    expect(onDisk).toContain('Shared paragraph, edited outside.');
    expect(onDisk).toContain('Shared paragraph, edited by the agent.');
    expect(await stored(brain, storedDocumentPath('journal/today.md'))).toBe(onDisk);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread that rewrites a page whose file is no longer UTF-8 text is told the save waits for the file to be saved as text',
  async () => {
    const saved = '# Today\n\nShared paragraph.\n';
    const {
      root,
      folder,
      project: brain,
    } = await openFolder(
      { 'journal/today.md': saved },
      { holdIntake: (relPath) => relPath === 'journal/today.md' },
    );
    const writer = await openWriter(await writerThreads(brain, root));
    const path = join(folder, 'journal', 'today.md');
    const notText = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);
    await writeFile(path, notText);

    const [answer] = await writer.write([{ path, content: '# Today\n\nAgent paragraph.\n' }]);

    expect(answer?.error).toMatchObject({
      code: -32010,
      data: {
        type: 'urn:openknowledge:error:save-held',
        outcome: 'refused',
        saved: false,
        nextStep: 'none',
      },
    });
    expect(answer?.error?.message).toContain(
      'The file on disk is not valid UTF-8 text. The edit is kept in the document.',
    );
    expect(answer?.error?.message).toContain(
      'no save runs until someone saves the file as text again',
    );
    expect(answer?.error?.message).not.toContain('dealt with the file in the OpenKnowledge app');
    expect(await readFile(path)).toEqual(notText);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread that rewrites an existing page lands in that page and survives a restart',
  async () => {
    const {
      root,
      folder,
      project: brain,
      start,
    } = await openFolder({ 'journal/today.md': '# Today\n' });
    const page = brain.runtime.application.docRegistry.idForPath(
      storedDocumentPath('journal/today.md'),
    );
    const writer = await openWriter(await writerThreads(brain, root));
    const path = join(folder, 'journal', 'today.md');

    expect(await writer.write([{ path, content: EDITED_PAGE }])).toEqual([{ path, error: null }]);
    expect(
      brain.runtime.application.docRegistry.idForPath(storedDocumentPath('journal/today.md')),
    ).toBe(page);
    expect(await stored(brain, storedDocumentPath('journal/today.md'))).toBe(EDITED_PAGE);
    expect(await brain.settleProjection(15_000)).toBe(true);
    expect(await readFile(path, 'utf8')).toBe(EDITED_PAGE);
    await brain.close();

    const reopened = await start();
    expect(
      reopened.runtime.application.docRegistry.idForPath(storedDocumentPath('journal/today.md')),
    ).toBe(page);
    expect(await stored(reopened, storedDocumentPath('journal/today.md'))).toBe(EDITED_PAGE);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread cannot create a page outside the content directory, under an ignored path or under a reserved name',
  async () => {
    const {
      root,
      folder,
      project: brain,
    } = await openFolder({
      'journal/today.md': '# Today\n',
      '.gitignore': 'drafts/\n',
    });
    const writer = await openWriter(await writerThreads(brain, root));
    const targets = [
      join(root, 'outside.md'),
      join(folder, 'drafts', 'secret.md'),
      join(folder, '__template__', 'agent.md'),
    ];

    const outcomes = await writer.write(targets.map((path) => ({ path, content: NEW_PAGE })));
    expect(outcomes.map(({ path, error }) => ({ path, refused: error !== null }))).toEqual(
      targets.map((path) => ({ path, refused: true })),
    );
    for (const path of targets) await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    const { docRegistry } = brain.runtime.application;
    expect(
      ['outside.md', 'drafts/secret.md', '__template__/agent.md'].map((path) =>
        docRegistry.idForPath(storedDocumentPath(path)),
      ),
    ).toEqual([undefined, undefined, undefined]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread writing a page whose file was renamed on disk is told the name the page has now, and creates nothing at the old name',
  async () => {
    const { root, folder, project: brain } = await openFolder({ 'journal/today.md': '# Today\n' });
    const path = join(folder, 'journal', 'today.md');
    await rename(path, join(folder, 'journal', 'yesterday.md'));
    expect(await brain.settleProjection(15_000)).toBe(true);
    const writer = await openWriter(await writerThreads(brain, root));

    expect(await writer.write([{ path, content: EDITED_PAGE }])).toMatchObject([
      {
        path,
        error: {
          code: -32010,
          message: expect.stringContaining('re-read the document at journal/yesterday'),
          data: {
            type: 'urn:openknowledge:error:document-removed',
            file: 'journal/today.md',
            outcome: 'refused',
            saved: false,
            nextStep: 're-read',
          },
        },
      },
    ]);
    expect(
      brain.runtime.application.docRegistry.idForPath(storedDocumentPath('journal/today.md')),
    ).toBeUndefined();
    expect(await stored(brain, storedDocumentPath('journal/yesterday.md'))).toBe('# Today\n');
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  },
  TEST_TIMEOUT_MS,
);

test(
  'two agent threads rewriting the same existing page at once keep that one page and refuse the later overwrite',
  async () => {
    const { root, folder, project: brain } = await openFolder({ 'journal/today.md': '# Today\n' });
    const { docRegistry } = brain.runtime.application;
    const page = docRegistry.idForPath(storedDocumentPath('journal/today.md'));
    const threads = await writerThreads(brain, root);
    const first = await openWriter(threads);
    const second = await openWriter(threads);
    const path = join(folder, 'journal', 'today.md');
    const contents = [
      '# Today\n\nFrom the first thread.\n',
      '# Today\n\nFrom the second thread.\n',
    ];

    const outcomes = (
      await Promise.all([
        first.write([{ path, content: contents[0] ?? '' }]),
        second.write([{ path, content: contents[1] ?? '' }]),
      ])
    ).map(([outcome]) => outcome);
    const accepted = outcomes.flatMap((outcome, index) =>
      outcome?.error === null ? [contents[index]] : [],
    );
    expect(accepted).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome?.error?.code === -32009)).toHaveLength(1);
    expect(await stored(brain, storedDocumentPath('journal/today.md'))).toBe(accepted[0]);
    expect(docRegistry.idForPath(storedDocumentPath('journal/today.md'))).toBe(page);
  },
  TEST_TIMEOUT_MS,
);

test(
  'two agent threads writing the same new page at once create one page and refuse the later overwrite',
  async () => {
    const { root, folder, project: brain } = await openFolder({ 'journal/today.md': '# Today\n' });
    const { docRegistry } = brain.runtime.application;
    const threads = await writerThreads(brain, root);
    const first = await openWriter(threads);
    const second = await openWriter(threads);
    const path = join(folder, 'journal', 'agent-notes.md');
    const contents = [
      '# Agent notes\n\nFrom the first thread.\n',
      '# Agent notes\n\nFrom the second thread.\n',
    ];

    const outcomes = (
      await Promise.all([
        first.write([{ path, content: contents[0] ?? '' }]),
        second.write([{ path, content: contents[1] ?? '' }]),
      ])
    ).map(([outcome]) => outcome);
    const accepted = outcomes.flatMap((outcome, index) =>
      outcome?.error === null ? [contents[index]] : [],
    );
    expect(accepted).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome?.error?.code === -32009)).toHaveLength(1);
    expect(docRegistry.idForPath(storedDocumentPath('journal/agent-notes.md'))).toBeDefined();
    expect(await stored(brain, storedDocumentPath('journal/agent-notes.md'))).toBe(accepted[0]);
  },
  TEST_TIMEOUT_MS,
);

function closingPageRefusal(path: string) {
  return {
    path,
    error: {
      code: -32010,
      message: expect.stringMatching(
        /^This document is being renamed or deleted\..*Retry after 1 second\./,
      ),
      data: {
        type: 'urn:openknowledge:error:brain-busy',
        file: 'journal/today.md',
        outcome: 'refused',
        saved: false,
        nextStep: 'retry',
      },
    },
  };
}

test(
  'an agent thread writing a page whose deletion is still closing is refused before and after its resident unloads, and does not bring the page back',
  async () => {
    const { root, folder, project: brain } = await openFolder({ 'journal/today.md': '# Today\n' });
    await brain.opening;
    const { application, hocuspocus } = brain.runtime;
    const writer = await openWriter(await writerThreads(brain, root));
    const path = join(folder, 'journal', 'today.md');
    const resident = await hocuspocus.openDirectConnection('journal/today.md');
    const unloading = Promise.withResolvers<void>();
    const unloaded = Promise.withResolvers<void>();
    const releaseUnloading = Promise.withResolvers<void>();
    const releaseUnloaded = Promise.withResolvers<void>();
    hocuspocus.configuration.extensions.push({
      async beforeUnloadDocument({ documentName }) {
        if (documentName !== 'journal/today.md') return;
        unloading.resolve();
        await releaseUnloading.promise;
      },
      async afterUnloadDocument({ documentName }) {
        if (documentName !== 'journal/today.md') return;
        unloaded.resolve();
        await releaseUnloaded.promise;
      },
    });
    try {
      const deleting = application.deleteDocuments?.({
        scope: 'doc',
        path: storedDocumentPath('journal/today.md'),
        attribution: { actor: 'agent-deleter', session: 'deleter', summary: undefined },
      });
      await unloading.promise;
      expect(
        application.docRegistry.idForPath(storedDocumentPath('journal/today.md')),
      ).toBeUndefined();
      const whileUnloading = await writer.write([{ path, content: EDITED_PAGE }]);
      expect(
        application.docRegistry.idForPath(storedDocumentPath('journal/today.md')),
      ).toBeUndefined();
      expect(whileUnloading).toEqual([closingPageRefusal(path)]);

      releaseUnloading.resolve();
      await unloaded.promise;
      expect(hocuspocus.documents.has('journal/today.md')).toBe(false);
      const afterUnload = await writer.write([{ path, content: EDITED_PAGE }]);
      expect(
        application.docRegistry.idForPath(storedDocumentPath('journal/today.md')),
      ).toBeUndefined();
      expect(afterUnload).toEqual([closingPageRefusal(path)]);

      releaseUnloaded.resolve();
      expect(await deleting).toMatchObject({ ok: true });
      expect(
        application.docRegistry.idForPath(storedDocumentPath('journal/today.md')),
      ).toBeUndefined();
      expect(await stored(brain, storedDocumentPath('journal/today.md'))).toBeNull();
    } finally {
      releaseUnloading.resolve();
      releaseUnloaded.resolve();
      await resident.disconnect();
    }
  },
  TEST_TIMEOUT_MS,
);

const DIAGRAM = 'graph TD\n  A-->B\n';
const BOARD = '{"type":"excalidraw","version":2,"elements":[]}\n';
const NOTES = 'plain notes\n';

function agentFlashOf(brain: LocalFolderBrain, name: DocumentPath, writer: string): unknown {
  return brain.runtime.hocuspocus.documents.get(name)?.getMap('agent-flash').get(writer);
}

async function expectWrittenThroughDocuments(
  brain: LocalFolderBrain,
  threadId: string,
  written: Readonly<Record<string, string>>,
): Promise<void> {
  const writer = `agent-acp-${threadId}`;
  for (const [file, content] of Object.entries(written)) {
    const path = storedDocumentPath(file);
    expect(await stored(brain, path)).toBe(content);
    expect(brain.runtime.application.sessionManager.hasSession(path, writer)).toBe(true);
    expect(agentFlashOf(brain, path, writer)).toMatchObject({ agentId: writer, type: 'insert' });
  }
  expect(await brain.settleProjection(15_000)).toBe(true);
}

test(
  'an agent thread that rewrites a Mermaid diagram, an Excalidraw board and a text file lands each in its document under the agent session',
  async () => {
    const {
      root,
      folder,
      project: brain,
    } = await openFolder({
      'diagrams/flow.mmd': 'graph TD\n  A-->Start\n',
      'boards/plan.excalidraw': '{"type":"excalidraw","version":2,"elements":[{"id":"x"}]}\n',
      'notes/todo.txt': 'old notes\n',
    });
    const writer = await openWriter(await writerThreads(brain, root));
    const writes = [
      { path: join(folder, 'diagrams', 'flow.mmd'), content: DIAGRAM },
      { path: join(folder, 'boards', 'plan.excalidraw'), content: BOARD },
      { path: join(folder, 'notes', 'todo.txt'), content: NOTES },
    ];

    expect(await writer.write(writes)).toEqual(writes.map(({ path }) => ({ path, error: null })));

    await expectWrittenThroughDocuments(brain, writer.threadId, {
      'diagrams/flow.mmd': DIAGRAM,
      'boards/plan.excalidraw': BOARD,
      'notes/todo.txt': NOTES,
    });
    for (const { path, content } of writes) expect(await readFile(path, 'utf8')).toBe(content);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread that writes a new Mermaid diagram, Excalidraw board and text file creates each as a document under the agent session',
  async () => {
    const { root, folder, project: brain } = await openFolder({ 'journal/today.md': '# Today\n' });
    const writer = await openWriter(await writerThreads(brain, root));
    const writes = [
      { path: join(folder, 'diagrams', 'new-flow.mmd'), content: DIAGRAM },
      { path: join(folder, 'new-board.excalidraw'), content: BOARD },
      { path: join(folder, 'new-notes.txt'), content: NOTES },
    ];

    expect(await writer.write(writes)).toEqual(writes.map(({ path }) => ({ path, error: null })));

    await expectWrittenThroughDocuments(brain, writer.threadId, {
      'diagrams/new-flow.mmd': DIAGRAM,
      'new-board.excalidraw': BOARD,
      'new-notes.txt': NOTES,
    });
    for (const { path, content } of writes) expect(await readFile(path, 'utf8')).toBe(content);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread rewrites a page that already holds a control character and a skill under a dot folder, as files',
  async () => {
    const pasted = '# Log\n\n\u001b[31mred\u001b[0m output\n';
    const skill = '---\nname: acp-skill\ndescription: Use when testing.\n---\n\n# Skill\n';
    const {
      root,
      folder,
      project: brain,
    } = await openFolder({
      'logs/run.md': pasted,
      '.claude/skills/acp-skill/SKILL.md': skill,
    });
    const writer = await openWriter(await writerThreads(brain, root));
    const writes = [
      { path: join(folder, 'logs', 'run.md'), content: `${pasted}\nAgent line.\n` },
      {
        path: join(folder, '.claude', 'skills', 'acp-skill', 'SKILL.md'),
        content: `${skill}\nFirst step.\n`,
      },
    ];

    expect(await writer.write(writes)).toEqual(writes.map(({ path }) => ({ path, error: null })));

    expect(await stored(brain, storedDocumentPath('logs/run.md'))).toBe(`${pasted}\nAgent line.\n`);
    expect(await stored(brain, storedDocumentPath('.claude/skills/acp-skill/SKILL.md'))).toBe(
      `${skill}\nFirst step.\n`,
    );
    expect(await brain.settleProjection(15_000)).toBe(true);
    for (const { path, content } of writes) expect(await readFile(path, 'utf8')).toBe(content);
  },
  TEST_TIMEOUT_MS,
);

async function agentWritingInWindow() {
  const check = holdFirstOpenCheck();
  const { root, folder, project: brain } = await openFolder({ 'journal/today.md': '# Today\n' });
  brain.opening?.catch(() => undefined);
  await check.checking;
  const writer = await openWriter(await writerThreads(brain, root));
  const held = nextAdmission(brain.brainOpen);
  const path = join(folder, 'journal', 'agent-notes.md');
  const wrote = writer.write([{ path, content: NEW_PAGE }]);
  await held;
  expect(await readFile(path, 'utf8').catch(() => undefined)).toBeUndefined();
  return { project: brain, check, path, wrote };
}

test(
  'an agent thread that writes a page while a first open checks its import waits, then the page lands once the check passes',
  async () => {
    const { project: brain, check, path, wrote } = await agentWritingInWindow();

    check.release();
    expect(await wrote).toEqual([{ path, error: null }]);
    await brain.opening;
    expect(await stored(brain, storedDocumentPath('journal/agent-notes.md'))).toBe(NEW_PAGE);
    expect(await brain.settleProjection(15_000)).toBe(true);
    expect(await readFile(path, 'utf8')).toBe(NEW_PAGE);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread write held by a first open whose check fails is refused for good, and nothing is written',
  async () => {
    const { project: brain, check, path, wrote } = await agentWritingInWindow();

    check.fail('journal/today.md');
    const [answer] = await wrote;
    expect(answer?.error).toMatchObject({
      code: -32010,
      data: {
        type: 'urn:openknowledge:error:brain-open-failed',
        outcome: 'refused',
        saved: false,
        nextStep: 'none',
      },
    });
    await expect(brain.opening).rejects.toThrow();
    expect(await stored(brain, storedDocumentPath('journal/agent-notes.md'))).toBeNull();
    expect(await readFile(path, 'utf8').catch(() => undefined)).toBeUndefined();
  },
  TEST_TIMEOUT_MS,
);
