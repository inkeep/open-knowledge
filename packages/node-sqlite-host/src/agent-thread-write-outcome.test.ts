import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ThreadEvent,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  AcpRegistry,
  type AcpThreadManager,
  getLogger,
  type Principal,
} from '@inkeep/openknowledge-server';
import type { AgentWriteDisk, AgentWriteSettle } from '@inkeep/openknowledge-server/brain-runtime';
import { shutdownTelemetry } from '@inkeep/openknowledge-server/telemetry';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { createNoopMeter, type Meter, metrics } from '@opentelemetry/api';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { createFolderAgentThreads } from './agent-threads.ts';
import {
  type ComposeNodeBrainOptions,
  type RunningNodeBrain,
  type StartNodeBrainOptions,
  startNodeBrain,
} from './boot.ts';

const log = getLogger('agent-thread-write-outcome-test');

const TEST_TIMEOUT_MS = 60_000;

const person: Principal = {
  id: 'principal-agent-thread-write-outcome',
  displayName: 'Sam Rivera',
  displayEmail: 'sam@example.test',
  display_name: 'Sam Rivera',
  display_email: 'sam@example.test',
  source: 'synthesized',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const brainId = '72345678-1234-4234-8234-123456789012';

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

async function handlePrompt(msg) {
  const sessionId = msg.params.sessionId;
  const text = (msg.params.prompt ?? []).find((block) => block.type === 'text')?.text ?? '';
  const lines = text.split('\\n').map((line) => line.trim()).filter((line) => line !== '');
  const { path, content } = JSON.parse(lines[lines.length - 1] ?? '{}');
  const response = await request('fs/write_text_file', { sessionId, path, content });
  report(
    sessionId,
    'WROTE:' + JSON.stringify({ result: response.result ?? null, error: response.error ?? null }),
  );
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
    respond(msg.id, { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} });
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

const DIVERGENCE_GATE_COUNTER = 'ok.agent_write.gate_fired_total';
const gateHandlers: unknown[] = [];

function gateRecordingMeter(): Meter {
  const noop = createNoopMeter();
  return {
    createCounter: (name, options) =>
      name === DIVERGENCE_GATE_COUNTER
        ? {
            add: (_value, attributes) => {
              gateHandlers.push(attributes?.handler);
            },
          }
        : noop.createCounter(name, options),
    createGauge: (name, options) => noop.createGauge(name, options),
    createHistogram: (name, options) => noop.createHistogram(name, options),
    createUpDownCounter: (name, options) => noop.createUpDownCounter(name, options),
    createObservableGauge: (name, options) => noop.createObservableGauge(name, options),
    createObservableCounter: (name, options) => noop.createObservableCounter(name, options),
    createObservableUpDownCounter: (name, options) =>
      noop.createObservableUpDownCounter(name, options),
    addBatchObservableCallback: (callback, observables) =>
      noop.addBatchObservableCallback(callback, observables),
    removeBatchObservableCallback: (callback, observables) =>
      noop.removeBatchObservableCallback(callback, observables),
  };
}

beforeAll(async () => {
  metrics.disable();
  await shutdownTelemetry();
  const meter = gateRecordingMeter();
  metrics.setGlobalMeterProvider({ getMeter: () => meter });
});

afterAll(async () => {
  metrics.disable();
  await shutdownTelemetry();
});

interface WriteAnswer {
  readonly result: unknown;
  readonly error: {
    readonly code?: number;
    readonly message?: string;
    readonly data?: unknown;
  } | null;
}

interface DiskCall {
  readonly hook: 'before' | 'after';
  readonly name: string;
  readonly intake?: boolean;
}

const roots: string[] = [];
const brains: RunningNodeBrain[] = [];
const managers: AcpThreadManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.destroy();
  for (const brain of brains.splice(0)) await brain.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function openHost(settle: () => AgentWriteSettle) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-agent-thread-outcome-')));
  roots.push(root);
  const folder = join(root, 'notes');
  const lockDir = join(root, 'lock');
  const agents = join(root, 'agents');
  await Promise.all([folder, lockDir, agents].map((dir) => mkdir(dir, { recursive: true })));
  const calls: DiskCall[] = [];
  const agentWriteDisk: AgentWriteDisk = {
    beforeWrite: async (name) => {
      calls.push({ hook: 'before', name });
      return { kind: 'none' };
    },
    afterWrite: async (name, { intake }) => {
      calls.push({ hook: 'after', name, intake });
      return settle();
    },
  };
  const options: StartNodeBrainOptions & Pick<ComposeNodeBrainOptions, 'agentWriteDisk'> = {
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(root, 'project.sqlite'),
    brainId,
    localPrincipal: person,
    agentWriteDisk,
  };
  const brain = await startNodeBrain(options);
  brains.push(brain);
  const script = join(agents, 'writer.mjs');
  await writeFile(script, WRITER_AGENT_SOURCE);
  await writeFile(
    join(lockDir, 'acp-agents.json'),
    JSON.stringify([{ id: 'writer', name: 'Writer', command: process.execPath, args: [script] }]),
  );
  const threads = createFolderAgentThreads(
    {
      lockDir,
      localPrincipal: person,
      runtime: brain.runtime,
      localBrain: {
        project: { folder, filter: { isExcluded: () => false, isPathIgnored: () => false } },
      },
    },
    () => ({ url: 'http://127.0.0.1:1', port: 1 }),
    {
      globalDir: join(root, 'global'),
      testAgentsFile: join(lockDir, 'acp-agents.json'),
      registry: new AcpRegistry({
        localDir: lockDir,
        log,
        fetchImpl: (async () => {
          throw new Error('offline test');
        }) as typeof fetch,
      }),
    },
  );
  managers.push(threads);
  return { folder, project: brain, threads, calls };
}

function answersOf(events: readonly ThreadEvent[]): WriteAnswer[] {
  return events
    .filter((event) => event.kind === 'session_update')
    .map((event) => {
      const update = event.update as { content?: { type?: string; text?: string } };
      return update.content?.type === 'text' ? (update.content.text ?? '') : '';
    })
    .join('')
    .split('\n')
    .filter((line) => line.startsWith('WROTE:'))
    .map((line) => JSON.parse(line.slice('WROTE:'.length)) as WriteAnswer);
}

async function openWriter(threads: AcpThreadManager) {
  const events: ThreadEvent[] = [];
  const waiters: Array<{ matches: () => boolean; resolve: () => void }> = [];
  const until = (matches: () => boolean): Promise<void> => {
    if (matches()) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    waiters.push({ matches, resolve });
    return promise;
  };
  const sink = (frame: ThreadServerFrame) => {
    if (frame.op === 'event') events.push(frame.event);
    if (frame.op === 'events') events.push(...frame.events);
    for (const waiter of waiters.splice(0)) {
      if (waiter.matches()) waiter.resolve();
      else waiters.push(waiter);
    }
  };
  const info = await threads.createThread({ agent: { source: 'custom', id: 'writer' } });
  await threads.subscribe(info.threadId, 0, sink);
  await until(() => events.some((event) => event.kind === 'status' && event.status === 'ready'));
  return {
    threadId: info.threadId,
    async write(path: string, content: string): Promise<WriteAnswer> {
      const turns = () => events.filter((event) => event.kind === 'turn_ended').length;
      const ended = turns();
      const seen = answersOf(events).length;
      threads.sendPrompt(info.threadId, JSON.stringify({ path, content }));
      await until(() => turns() > ended);
      const [answer] = answersOf(events).slice(seen);
      if (answer === undefined) throw new Error('the writer agent reported no write answer');
      return answer;
    },
  };
}

async function stored(brain: RunningNodeBrain, name: DocumentPath): Promise<string | null> {
  const read = await brain.runtime.application.documentReadService.readDoc(name);
  return read.ok ? read.content : null;
}

test(
  'an agent thread write whose save takes in an outside change kept in both versions answers -32010 both-kept, and a plain save answers success with the outcome',
  async () => {
    let settle: AgentWriteSettle = { saved: true };
    const { folder, project: brain, threads, calls } = await openHost(() => settle);
    const writer = await openWriter(threads);
    const path = join(folder, 'journal', 'today.md');

    const plain = await writer.write(path, '# Today\n\nFirst draft.\n');

    expect(plain.error).toBeNull();
    expect(plain.result).toEqual({
      _meta: { openknowledge: { outcome: 'applied', saved: true, nextStep: 'none' } },
    });
    const flash = brain.runtime.hocuspocus.documents
      .get('journal/today.md')
      ?.getMap('agent-flash')
      .get(`agent-acp-${writer.threadId}`);
    expect(flash).toMatchObject({
      agentId: `agent-acp-${writer.threadId}`,
      type: 'insert',
      description: 'Added (Writer): # Today\n\nFirst draft.',
    });

    settle = {
      saved: true,
      atSave: { kind: 'taken-in', mergeOutcome: 'both-kept', baseBytes: 24, diskBytes: 41 },
    };
    const bothKept = await writer.write(path, '# Today\n\nSecond draft.\n');

    expect(bothKept.result).toBeNull();
    expect(bothKept.error?.code).toBe(-32010);
    expect(bothKept.error?.message).toContain('do not retry it');
    expect(bothKept.error?.data).toEqual({
      type: 'urn:openknowledge:error:both-kept',
      file: 'journal/today.md',
      outcome: 'both-kept',
      saved: true,
      nextStep: 're-read',
    });
    expect(await stored(brain, storedDocumentPath('journal/today.md'))).toBe(
      '# Today\n\nSecond draft.\n',
    );
    expect(calls).toEqual([
      { hook: 'after', name: 'journal/today.md', intake: true },
      { hook: 'after', name: 'journal/today.md', intake: true },
    ]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'closing an agent thread closes the document session its writes opened',
  async () => {
    const { folder, project: brain, threads } = await openHost(() => ({ saved: true }));
    const writer = await openWriter(threads);
    const { sessionManager } = brain.runtime.application;
    const session = `agent-acp-${writer.threadId}`;

    expect((await writer.write(join(folder, 'plan.md'), '# Plan\n')).error).toBeNull();
    expect(sessionManager.hasSession(storedDocumentPath('plan.md'), session)).toBe(true);

    await threads.closeThread(writer.threadId);

    expect(sessionManager.hasSession(storedDocumentPath('plan.md'), session)).toBe(false);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread write whose save stays in conflict answers -32010 save-held, refused with no next step, and tells the agent to stop rather than re-read',
  async () => {
    const {
      folder,
      project: brain,
      threads,
    } = await openHost(() => ({
      saved: false,
      reason: 'conflict',
    }));
    const writer = await openWriter(threads);

    const held = await writer.write(join(folder, 'plan.md'), '# Plan\n\nAgent line.\n');

    expect(held.result).toBeNull();
    expect(held.error?.code).toBe(-32010);
    expect(held.error?.data).toEqual({
      type: 'urn:openknowledge:error:save-held',
      file: 'plan.md',
      outcome: 'refused',
      saved: false,
      nextStep: 'none',
    });
    expect(held.error?.message).toContain('tell the user which file it is');
    expect(held.error?.message).toContain('Do not repeat this write.');
    expect(held.error?.message).not.toMatch(/re-read/i);
    expect(await stored(brain, storedDocumentPath('plan.md'))).toBe('# Plan\n\nAgent line.\n');
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread write whose save is held by a link to its file answers -32010 save-held, refused with no next step, naming the link and what releases it',
  async () => {
    const cause = 'plan.md has more than one hard link; removing the extra links releases the page';
    const {
      folder,
      project: brain,
      threads,
    } = await openHost(() => ({
      saved: false,
      reason: 'path-held',
      hazard: 'hard-link',
      heldPath: 'plan.md',
      heldKind: 'file',
      cause,
    }));
    const writer = await openWriter(threads);

    const held = await writer.write(join(folder, 'plan.md'), '# Plan\n\nAgent line.\n');

    expect(held.result).toBeNull();
    expect(held.error?.code).toBe(-32010);
    expect(held.error?.data).toEqual({
      type: 'urn:openknowledge:error:save-held',
      file: 'plan.md',
      outcome: 'refused',
      saved: false,
      nextStep: 'none',
    });
    expect(held.error?.message).toContain(`${cause}. The edit is kept in the document.`);
    expect(held.error?.message).toContain('Do not repeat this write.');
    expect(held.error?.message).not.toContain('on its own');
    expect(await stored(brain, storedDocumentPath('plan.md'))).toBe('# Plan\n\nAgent line.\n');
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread write whose file write failed answers -32010 save-held, projection-held with a re-read, naming the file and the error',
  async () => {
    const cause =
      'OpenKnowledge could not write plan.md (EBUSY: resource busy or locked) and tries again on every pass';
    const {
      folder,
      project: brain,
      threads,
    } = await openHost(() => ({
      saved: false,
      reason: 'write-error',
      heldPath: 'plan.md',
      heldKind: 'file',
      cause,
    }));
    const writer = await openWriter(threads);

    const held = await writer.write(join(folder, 'plan.md'), '# Plan\n\nAgent line.\n');

    expect(held.result).toBeNull();
    expect(held.error?.code).toBe(-32010);
    expect(held.error?.data).toEqual({
      type: 'urn:openknowledge:error:save-held',
      file: 'plan.md',
      outcome: 'projection-held',
      saved: false,
      nextStep: 're-read',
    });
    expect(held.error?.message).toContain(`${cause}. The edit is kept in the document.`);
    expect(held.error?.message).toContain(
      'If later writes come back with the same error, tell the user which file it is and the error.',
    );
    expect(held.error?.message).toContain(
      'Do not repeat this write: re-read the document before editing it further.',
    );
    expect(await stored(brain, storedDocumentPath('plan.md'))).toBe('# Plan\n\nAgent line.\n');
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread write counts in the divergence gate under the ACP route handler name, as on the Node server',
  async () => {
    const { folder, threads } = await openHost(() => ({ saved: true }));
    const writer = await openWriter(threads);
    gateHandlers.length = 0;

    expect((await writer.write(join(folder, 'gate.md'), '# Gate\n')).error).toBeNull();
    expect((await writer.write(join(folder, 'gate.md'), '# Gate\n\nAgain.\n')).error).toBeNull();

    expect(gateHandlers).toEqual(['acp-document-write', 'acp-document-write']);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an agent thread file write on a local brain stores the person, the thread as session and the agent as name, with the desktop_acp_mcp connection type',
  async () => {
    const { folder, threads } = await openHost(() => ({ saved: true }));
    const writer = await openWriter(threads);

    const answer = await writer.write(join(folder, 'journal', 'agent.md'), '# Agent\n\nWritten.\n');

    expect(answer.error).toBeNull();
    const db = openNodeSqliteDb(join(dirname(folder), 'project.sqlite'), { fileMustExist: true });
    try {
      const rows = await db.query<Record<string, string | null>>(
        `SELECT DISTINCT principal_id, actor_client_id, actor_connection_type, actor_session_id,
           actor_session_name FROM doc_updates WHERE principal_id IS NOT NULL`,
      );
      expect(rows.rows).toEqual([
        {
          principal_id: person.id,
          actor_client_id: null,
          actor_connection_type: 'desktop_acp_mcp',
          actor_session_id: writer.threadId,
          actor_session_name: 'writer',
        },
      ]);
    } finally {
      db.close();
    }
  },
  TEST_TIMEOUT_MS,
);
