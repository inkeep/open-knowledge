import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OK_THREAD_ID_ENV } from '@inkeep/openknowledge-core';
import type {
  ThreadEvent,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { afterEach, expect, test, vi } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { localDocExtensions } from '../local-doc-extensions.ts';
import { getLogger } from '../logger.ts';
import { waitWithinTestBudget } from '../wait-within-test-budget.test-helper.ts';
import { AgentInstallStore } from './install-store.ts';
import { processEnded } from './npx-cache-entry.test-helper.ts';
import { AcpRegistry, type RegistryAgent, registryPlatformKey } from './registry.ts';
import { AcpThreadManager, type AcpThreadManagerOptions } from './thread-manager.ts';
import { attachAcpThreadSocket } from './thread-socket.ts';

const log = getLogger('unclaimed-agent-test');
const WAIT = { timeoutMs: 15_000 };
const AGENT_A = { source: 'custom', id: 'agent-a' } as const;
const AGENT_B = { source: 'custom', id: 'agent-b' } as const;
const NO_NPX_AGENT = { source: 'registry', id: 'no-npx' } as const;
const TEST_TIMEOUT_MS = 60_000;
const PATH_KEY = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';

const SCRIPTED_AGENT = `
import { appendFileSync, existsSync } from 'node:fs';
const STATE = process.env.AGENT_STATE;
appendFileSync(
  STATE + '/starts.jsonl',
  JSON.stringify({
    pid: process.pid,
    agent: process.env.AGENT_NAME,
    at: Date.now(),
    threadId: process.env[${JSON.stringify(OK_THREAD_ID_ENV)}] ?? null,
  }) + '\\n',
);
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const opened = (name) => existsSync(STATE + '/' + name);
const when = (ready, fn) => {
  if (ready()) return fn();
  const timer = setInterval(() => {
    if (ready()) {
      clearInterval(timer);
      fn();
    }
  }, 20);
};
process.on('exit', () =>
  appendFileSync(STATE + '/exits.jsonl', JSON.stringify({ pid: process.pid, at: Date.now() }) + '\\n'),
);
const quit = () => setTimeout(() => process.exit(0), Number(process.env.SLOW_EXIT_MS ?? 0));
process.on('SIGTERM', quit);
setInterval(() => {
  if (opened('crash')) process.exit(3);
}, 20);
const MODELS = ['small', 'large'];
let model = 'small';
const configOptions = () =>
  process.env.MODEL_OPTION === '1'
    ? [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          category: 'model',
          currentValue: model,
          options: MODELS.map((value) => ({ value, name: value })),
        },
      ]
    : undefined;
process.stdin.on('end', quit);
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf('\\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\\n');
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    if (msg.method === 'initialize') {
      reply({
        protocolVersion: 1,
        agentCapabilities: process.env.RESUMABLE === '1' ? { loadSession: true } : {},
        ...(process.env.AUTH_MODE === '1' ? { authMethods: [{ id: 'login', name: 'Log in' }] } : {}),
      });
    } else if (msg.method === 'session/new' && process.env.AUTH_MODE === '1') {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
    } else if (msg.method === 'session/new') {
      appendFileSync(STATE + '/session-requests.log', process.pid + '\\n');
      when(
        () => process.env.HOLD_SESSION !== '1' || opened('session-open'),
        () => reply({ sessionId: 'sess-' + process.pid, configOptions: configOptions() }),
      );
    } else if (msg.method === 'session/set_config_option') {
      model = msg.params.value;
      appendFileSync(
        STATE + '/agent-calls.jsonl',
        JSON.stringify({ pid: process.pid, call: 'model:' + model }) + '\\n',
      );
      reply({ configOptions: configOptions() });
    } else if (msg.method === 'session/prompt') {
      const text = msg.params.prompt
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\\n');
      appendFileSync(STATE + '/prompts.jsonl', JSON.stringify({ pid: process.pid, text }) + '\\n');
      appendFileSync(
        STATE + '/agent-calls.jsonl',
        JSON.stringify({ pid: process.pid, call: 'prompt' }) + '\\n',
      );
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`;

type StartedAgent = { pid: number; agent: string; at: number; threadId: string | null };
type Received = { pid: number; text: string };
type AgentCall = { pid: number; call: string };
type Exit = { pid: number; at: number };

let dirs: string[] = [];
let managers: AcpThreadManager[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(managers.map((manager) => manager.destroy()));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  managers = [];
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'unclaimed-agent-'));
  dirs.push(dir);
  return dir;
}

function linesOf(path: string): string[] {
  return existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
    : [];
}

function checksummedBinaryAgent(
  id: string,
  agentPath: string,
  state: string,
  installed: boolean,
): RegistryAgent {
  if (installed) {
    const versionDir = join(openKnowledgeUserHomeDir(), 'acp-agents', id, '1.0.0');
    mkdirSync(versionDir, { recursive: true });
    dirs.push(join(openKnowledgeUserHomeDir(), 'acp-agents', id));
    const cmd = join(versionDir, 'agent');
    writeFileSync(cmd, `#!/bin/sh\nexec "${process.execPath}" "${agentPath}" "$@"\n`);
    chmodSync(cmd, 0o755);
  }
  return {
    id,
    name: `Installed ${id}`,
    version: '1.0.0',
    distribution: {
      binary: {
        [registryPlatformKey() ?? 'darwin-aarch64']: {
          archive: `https://agents.example.invalid/${id}.tar.gz`,
          cmd: './agent',
          sha256: 'a'.repeat(64),
          env: { AGENT_STATE: state, AGENT_NAME: id },
        },
      },
    },
  };
}

async function harness(
  options: {
    readonly env?: Record<string, string>;
    readonly lifetimeMs?: number;
    readonly maxThreads?: number;
    readonly registryAgents?: readonly RegistryAgent[];
    readonly installedBinaryAgents?: readonly string[];
    readonly missingBinaryAgents?: readonly string[];
    readonly registryFetch?: () => Promise<Response>;
    readonly onThreadCreate?: AcpThreadManagerOptions['onThreadCreate'];
    readonly hostSnapshot?: AcpThreadManagerOptions['hostSnapshot'];
    readonly onChatOpened?: AcpThreadManagerOptions['onChatOpened'];
    readonly onSessionEnd?: AcpThreadManagerOptions['onSessionEnd'];
  } = {},
) {
  const contentDir = tmp();
  const localDir = tmp();
  const state = tmp();
  const agentPath = join(localDir, 'scripted-agent.mjs');
  writeFileSync(agentPath, SCRIPTED_AGENT);
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify(
      [AGENT_A, AGENT_B].map(({ id }) => ({
        id,
        name: `Scripted ${id}`,
        command: process.execPath,
        args: [agentPath],
        env: { AGENT_STATE: state, AGENT_NAME: id, ...options.env },
      })),
    ),
  );
  let rosterChanges = 0;
  const registry = new AcpRegistry({
    localDir,
    log,
    ...(options.registryFetch === undefined ? {} : { ttlMs: 0 }),
    fetchImpl:
      options.registryFetch ??
      (async () =>
        new Response(
          JSON.stringify({
            agents: [
              ...(options.registryAgents ?? []),
              ...(options.installedBinaryAgents ?? []).map((id) =>
                checksummedBinaryAgent(id, agentPath, state, true),
              ),
              ...(options.missingBinaryAgents ?? []).map((id) =>
                checksummedBinaryAgent(id, agentPath, state, false),
              ),
            ],
          }),
        )),
  });
  const manager = new AcpThreadManager({
    attachmentSources: 'project',
    docExtensions: localDocExtensions,
    contentDir,
    localDir,
    testAgentsFile: join(localDir, 'acp-agents.json'),
    globalDir: null,
    registry,
    sessionManager: {
      getSession: async () => {
        throw new Error('the scripted agent never uses client fs');
      },
      closeAllForAgent: async () => {},
    } as unknown as AgentSessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    projectSkillSourceDir: null,
    resolveLoginShellPath: async () => null,
    runtimeInstall: { root: join(localDir, 'no-runtimes') },
    threadIdEnv: true,
    onThreadsChanged: () => {
      rosterChanges += 1;
    },
    ...(options.lifetimeMs === undefined ? {} : { unclaimedAgentLifetimeMs: options.lifetimeMs }),
    ...(options.maxThreads === undefined ? {} : { maxThreads: options.maxThreads }),
    ...(options.onThreadCreate === undefined ? {} : { onThreadCreate: options.onThreadCreate }),
    ...(options.hostSnapshot === undefined ? {} : { hostSnapshot: options.hostSnapshot }),
    ...(options.onChatOpened === undefined ? {} : { onChatOpened: options.onChatOpened }),
    ...(options.onSessionEnd === undefined ? {} : { onSessionEnd: options.onSessionEnd }),
    log,
  });
  managers.push(manager);
  await manager.init();
  const info = vi.spyOn(log, 'info');
  const warn = vi.spyOn(log, 'warn');
  const started = (): StartedAgent[] =>
    linesOf(join(state, 'starts.jsonl')).map((line) => JSON.parse(line) as StartedAgent);
  const received = (): Received[] =>
    linesOf(join(state, 'prompts.jsonl')).map((line) => JSON.parse(line) as Received);
  const logged = (message: string): Array<Record<string, unknown>> =>
    info.mock.calls.flatMap(([fields, text]) =>
      text === message ? [fields as unknown as Record<string, unknown>] : [],
    );
  const agentsFile = join(localDir, 'acp-agents.json');
  return {
    manager,
    registry,
    owner: {},
    forgetAgent: (id: string) =>
      writeFileSync(
        agentsFile,
        JSON.stringify(
          (JSON.parse(readFileSync(agentsFile, 'utf8')) as Array<{ id: string }>).filter(
            (entry) => entry.id !== id,
          ),
        ),
      ),
    started,
    firstStarted: (): StartedAgent => {
      const [agent] = started();
      if (agent === undefined) throw new Error('no agent process started');
      return agent;
    },
    liveAgents: (): StartedAgent[] => started().filter(({ pid }) => !processEnded(pid)),
    ended: (agent: StartedAgent): Promise<void> =>
      waitWithinTestBudget('the agent process to end', () => processEnded(agent.pid), WAIT),
    received,
    firstMessage: (): Promise<void> =>
      waitWithinTestBudget('the first message', () => received().length === 1, WAIT),
    sessionRequests: () => linesOf(join(state, 'session-requests.log')),
    agentCalls: (): AgentCall[] =>
      linesOf(join(state, 'agent-calls.jsonl')).map((line) => JSON.parse(line) as AgentCall),
    exits: (): Exit[] =>
      linesOf(join(state, 'exits.jsonl')).map((line) => JSON.parse(line) as Exit),
    open: (gate: string) => writeFileSync(join(state, gate), ''),
    shut: (gate: string) => rmSync(join(state, gate), { force: true }),
    rosterChanges: () => rosterChanges,
    savedChats: (): string[] => {
      const threadsDir = join(localDir, 'threads');
      return existsSync(threadsDir) ? readdirSync(threadsDir) : [];
    },
    readyAgents: () => logged('[acp-threads] agent ready'),
    opens: () => logged('[acp-threads] agent open timeline'),
    stops: () => logged('[acp-threads] unclaimed agent stopped'),
    stoppedBeforeLaunch: () => logged('[acp-threads] early agent start stopped before its launch'),
    stopped: (): Promise<void> =>
      waitWithinTestBudget(
        'the unclaimed agent stop to be logged',
        () => logged('[acp-threads] unclaimed agent stopped').length === 1,
        WAIT,
      ),
    gaveUp: () => [
      ...logged('[acp-threads] early agent start gave up'),
      ...logged('[acp-threads] early agent start gave up before its launch'),
    ],
    failureWarnings: () =>
      warn.mock.calls.filter(([, text]) => text === '[acp-threads] thread failure status').length,
    eventsOf: async (threadId: string): Promise<ThreadEvent[]> => {
      const events: ThreadEvent[] = [];
      const sink = (frame: ThreadServerFrame): void => {
        if (frame.op === 'event') events.push(frame.event);
        if (frame.op === 'events') events.push(...frame.events);
      };
      await manager.subscribe(threadId, 0, sink);
      manager.unsubscribe(threadId, sink);
      return events;
    },
  };
}

async function unclaimedAgentReady(h: Awaited<ReturnType<typeof harness>>): Promise<StartedAgent> {
  await waitWithinTestBudget(
    'the unclaimed agent to open its session',
    () => h.readyAgents().length === 1,
    WAIT,
  );
  return h.firstStarted();
}

test(
  'a create claims a ready unclaimed agent: one process, ready at once, and the first message reaches it',
  async () => {
    const h = await harness();
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const early = await unclaimedAgentReady(h);

    expect(h.manager.listThreads()).toEqual([]);
    expect(h.rosterChanges()).toBe(0);
    expect(h.savedChats()).toEqual([]);

    expect(h.opens()).toEqual([
      expect.objectContaining({ threadId: early.threadId, earlyStart: 'unclaimed' }),
    ]);

    const created = await h.manager.createThread({
      agent: AGENT_A,
      clickLead: { msToCreateCall: 30, msToCreateFrame: 45 },
    });

    expect(created.status).toBe('ready');
    expect(created.threadId).toBe(early.threadId);
    expect(h.manager.earlyStartOf(created)).toBe('claimed');
    const [, claimed] = h.opens();
    expect(claimed).toMatchObject({
      threadId: early.threadId,
      status: 'ready',
      earlyStart: 'claimed',
      claimedWhile: 'ready',
      heldForMs: expect.any(Number),
      clickLead: { msToCreateCall: 30, msToCreateFrame: 45 },
    });
    expect(claimed?.msFromClick).toBe(45 + Number(claimed?.msFromCreate));
    expect(h.opens()).toHaveLength(2);
    expect(h.manager.listThreads().map((thread) => thread.threadId)).toEqual([created.threadId]);
    expect(h.rosterChanges()).toBeGreaterThan(0);

    h.manager.sendPrompt(created.threadId, 'hello');
    await h.firstMessage();
    expect(h.received()).toEqual([{ pid: early.pid, text: expect.stringContaining('hello') }]);
    expect(h.started()).toHaveLength(1);
    await waitWithinTestBudget('the chat to be saved', () => h.savedChats().length > 0, WAIT);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create that arrives while the unclaimed agent still starts waits for that start and sends its message after it',
  async () => {
    const h = await harness({ env: { HOLD_SESSION: '1' } });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget(
      'the early session request',
      () => h.sessionRequests().length === 1,
      WAIT,
    );

    const created = await h.manager.createThread({
      agent: AGENT_A,
      prompt: 'sent during the start',
    });

    expect(created.status).toBe('spawning');
    expect(h.manager.listThreads().map((thread) => thread.threadId)).toEqual([created.threadId]);
    expect(h.received()).toEqual([]);

    h.open('session-open');
    await h.firstMessage();
    const early = h.firstStarted();
    expect(h.started()).toHaveLength(1);
    expect(h.opens()).toEqual([
      expect.objectContaining({
        threadId: created.threadId,
        status: 'ready',
        earlyStart: 'claimed',
        claimedWhile: 'spawning',
      }),
    ]);
    expect(h.received()).toEqual([
      { pid: early.pid, text: expect.stringContaining('sent during the start') },
    ]);
    expect(created.threadId).toBe(early.threadId);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create that races the intent in the same turn becomes one chat on one process',
  async () => {
    const h = await harness();
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const created = await h.manager.createThread({ agent: AGENT_A, prompt: 'raced' });

    await h.firstMessage();
    expect(h.started()).toHaveLength(1);
    expect(h.started()[0]?.threadId).toBe(created.threadId);
    expect(h.manager.listThreads()).toHaveLength(1);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create for another agent stops the unclaimed agent and starts a normal chat',
  async () => {
    const h = await harness();
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const early = await unclaimedAgentReady(h);

    const created = await h.manager.createThread({ agent: AGENT_B, prompt: 'for b' }, h.owner);

    expect(created.threadId).not.toBe(early.threadId);
    expect(created.status).toBe('spawning');
    expect(h.manager.earlyStartOf(created)).toBe('missed');
    await h.firstMessage();
    expect(h.opens().find((open) => open.threadId === created.threadId)).toMatchObject({
      earlyStart: 'missed',
      earlyStartMiss: 'missed',
    });
    await h.ended(early);
    await h.stopped();
    expect(h.started().map(({ agent }) => agent)).toEqual(['agent-a', 'agent-b']);
    expect(h.received()[0]?.pid).not.toBe(early.pid);
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'missed' })]);
    expect(h.manager.listThreads()).toHaveLength(1);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create with another model claims the ready unclaimed agent and switches the model before its first message',
  async () => {
    const h = await harness({ env: { MODEL_OPTION: '1' } });
    h.manager.startOnIntent(
      { agent: AGENT_A, newChatSettings: { configOptions: { model: 'small' } } },
      h.owner,
    );
    const early = await unclaimedAgentReady(h);

    const created = await h.manager.createThread({
      agent: AGENT_A,
      prompt: 'with the large model',
      newChatSettings: { configOptions: { model: 'large' } },
    });

    expect(created.threadId).toBe(early.threadId);
    expect(created.configOptions?.find((option) => option.id === 'model')?.currentValue).toBe(
      'large',
    );
    await h.firstMessage();
    await waitWithinTestBudget('the prompt call', () => h.agentCalls().length === 2, WAIT);
    expect(h.started()).toHaveLength(1);
    expect(h.agentCalls()).toEqual([
      { pid: early.pid, call: 'model:large' },
      { pid: early.pid, call: 'prompt' },
    ]);
    expect(h.stops()).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create with another model during the early start sets that model before the first message',
  async () => {
    const h = await harness({ env: { MODEL_OPTION: '1', HOLD_SESSION: '1' } });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget(
      'the early session request',
      () => h.sessionRequests().length === 1,
      WAIT,
    );

    const created = await h.manager.createThread({
      agent: AGENT_A,
      prompt: 'with the large model',
      newChatSettings: { configOptions: { model: 'large' } },
    });
    h.open('session-open');
    await h.firstMessage();
    await waitWithinTestBudget('the prompt call', () => h.agentCalls().length === 2, WAIT);

    const early = h.firstStarted();
    expect(created.threadId).toBe(early.threadId);
    expect(h.started()).toHaveLength(1);
    expect(h.agentCalls()).toEqual([
      { pid: early.pid, call: 'model:large' },
      { pid: early.pid, call: 'prompt' },
    ]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create that no longer has a saved option does not claim the unclaimed agent',
  async () => {
    const h = await harness({ env: { MODEL_OPTION: '1' } });
    h.manager.startOnIntent(
      { agent: AGENT_A, newChatSettings: { configOptions: { model: 'large' } } },
      h.owner,
    );
    const early = await unclaimedAgentReady(h);

    const created = await h.manager.createThread({ agent: AGENT_A });

    expect(created.threadId).not.toBe(early.threadId);
    await h.ended(early);
    await waitWithinTestBudget('the chat of the create', () => h.started().length === 2, WAIT);
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'missed' })]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create that misses at the chat limit starts its agent only after the unclaimed agent ended',
  async () => {
    const h = await harness({ maxThreads: 1, env: { SLOW_EXIT_MS: '500' } });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const early = await unclaimedAgentReady(h);

    const created = await h.manager.createThread({ agent: AGENT_B, prompt: 'for b' });
    await h.firstMessage();

    const [, second] = h.started();
    const earlyExit = h.exits().find(({ pid }) => pid === early.pid);
    expect(second?.threadId).toBe(created.threadId);
    expect(earlyExit).toBeDefined();
    expect(second?.at).toBeGreaterThanOrEqual(earlyExit?.at ?? Number.POSITIVE_INFINITY);
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'missed' })]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an intent for another agent at the chat limit starts its agent only after the replaced agent ended',
  async () => {
    const h = await harness({ maxThreads: 1, env: { SLOW_EXIT_MS: '500' } });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const early = await unclaimedAgentReady(h);

    h.manager.startOnIntent({ agent: AGENT_B }, h.owner);
    await waitWithinTestBudget('the second early start', () => h.started().length === 2, WAIT);
    const created = await h.manager.createThread({ agent: AGENT_B });

    const [, second] = h.started();
    const earlyExit = h.exits().find(({ pid }) => pid === early.pid);
    expect(second?.threadId).toBe(created.threadId);
    expect(earlyExit).toBeDefined();
    expect(second?.at).toBeGreaterThanOrEqual(earlyExit?.at ?? Number.POSITIVE_INFINITY);
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'replaced' })]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an unclaimed agent stops when its lifetime ends, and only a later create from its owner is a miss, even after another window stops its own early agent',
  async () => {
    const h = await harness({ lifetimeMs: 2_000 });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);

    await waitWithinTestBudget('the lifetime to end', () => h.stops().length === 1, WAIT);
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'expired' })]);
    expect(h.liveAgents()).toEqual([]);
    expect(h.manager.listThreads()).toEqual([]);
    expect(h.savedChats()).toEqual([]);
    const earlyThreadIds = h.started().map(({ threadId }) => threadId);

    const otherWindow = {};
    h.manager.startOnIntent({ agent: AGENT_B }, otherWindow);
    h.manager.withdrawIntent(otherWindow, 'withdrawn');
    await waitWithinTestBudget(
      'the other window to withdraw',
      () => h.stops().length + h.stoppedBeforeLaunch().length === 2,
      WAIT,
    );
    const elsewhere = await h.manager.createThread({ agent: AGENT_A }, {});
    expect(h.manager.earlyStartOf(elsewhere)).toBeUndefined();
    const created = await h.manager.createThread({ agent: AGENT_A }, h.owner);
    expect(created.status).toBe('spawning');
    expect(earlyThreadIds).not.toContain(created.threadId);
    expect(h.manager.earlyStartOf(created)).toBe('missed');
    await waitWithinTestBudget(
      'the open of the later chat',
      () => h.opens().some((open) => open.threadId === created.threadId),
      WAIT,
    );
    expect(h.opens().find((open) => open.threadId === created.threadId)).toMatchObject({
      earlyStart: 'missed',
      earlyStartMiss: 'expired',
    });
    const second = await h.manager.createThread({ agent: AGENT_A }, h.owner);
    expect(h.manager.earlyStartOf(second)).toBeUndefined();
    await waitWithinTestBudget(
      'the open of the chat with no early start',
      () => h.opens().some((open) => open.threadId === second.threadId),
      WAIT,
    );
    expect(h.opens().find((open) => open.threadId === second.threadId)).not.toHaveProperty(
      'earlyStart',
    );
  },
  TEST_TIMEOUT_MS,
);

test(
  'a withdraw from another owner leaves the unclaimed agent, and a create still claims it',
  async () => {
    const h = await harness();
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const early = await unclaimedAgentReady(h);

    h.manager.withdrawIntent({}, 'withdrawn');
    const created = await h.manager.createThread({ agent: AGENT_A });

    expect(created.threadId).toBe(early.threadId);
    expect(h.started()).toHaveLength(1);
    expect(h.stops()).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a withdrawn intent stops the unclaimed agent at once',
  async () => {
    const h = await harness();
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const early = await unclaimedAgentReady(h);

    h.manager.withdrawIntent(h.owner, 'withdrawn');
    await h.ended(early);
    await h.stopped();
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'withdrawn' })]);
    expect(h.manager.listThreads()).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

function attachSocket(h: Awaited<ReturnType<typeof harness>>) {
  const listeners = new Map<string, (data?: unknown) => void>();
  const sent: ThreadServerFrame[] = [];
  attachAcpThreadSocket(
    {
      send: (data) => sent.push(JSON.parse(data) as ThreadServerFrame),
      close: () => {},
      on: (event: string, listener: (data: never) => void) => {
        listeners.set(event, listener as (data?: unknown) => void);
      },
    },
    h.manager,
    log,
  );
  return {
    sent,
    receive: (frame: object) => listeners.get('message')?.(JSON.stringify(frame)),
    close: () => listeners.get('close')?.(),
  };
}

test(
  'the socket that sent the intent stops the unclaimed agent when it closes',
  async () => {
    const h = await harness();
    const socket = attachSocket(h);
    socket.receive({ op: 'list' });
    await waitWithinTestBudget('the roster', () => socket.sent.length === 1, WAIT);
    expect(socket.sent[0]).toMatchObject({
      op: 'threads',
      attachmentCapabilities: { earlyStart: true },
    });

    socket.receive({ op: 'intent', agent: AGENT_A });
    const early = await unclaimedAgentReady(h);
    expect(socket.sent).toHaveLength(1);

    socket.close();
    await h.ended(early);
    await h.stopped();
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'owner-gone' })]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an intent_withdraw frame stops the unclaimed agent of its socket',
  async () => {
    const h = await harness();
    const owner = attachSocket(h);
    owner.receive({ op: 'intent', agent: AGENT_A });
    const early = await unclaimedAgentReady(h);

    owner.receive({ op: 'intent_withdraw' });
    await h.ended(early);
    await h.stopped();
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'withdrawn' })]);
    expect(h.started()).toHaveLength(1);

    owner.receive({ op: 'create', reqId: 'after-withdraw', agent: AGENT_A });
    await waitWithinTestBudget(
      'the created answer',
      () => owner.sent.some((frame) => frame.op === 'created'),
      WAIT,
    );
    expect(owner.sent.find((frame) => frame.op === 'created')).toMatchObject({
      earlyStart: 'missed',
    });
    await waitWithinTestBudget('the open of the new chat', () => h.opens().length === 2, WAIT);
    expect(h.opens()[1]).toMatchObject({
      earlyStart: 'missed',
      earlyStartMiss: 'withdrawn',
      earlyStartMissAgeMs: expect.any(Number),
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  'the created answer of a create that claims the unclaimed agent says so',
  async () => {
    const h = await harness();
    const owner = attachSocket(h);
    owner.receive({ op: 'intent', agent: AGENT_A });
    const early = await unclaimedAgentReady(h);

    owner.receive({
      op: 'create',
      reqId: 'claims',
      agent: AGENT_A,
      clickLead: { msToCreateCall: 5, msToCreateFrame: 9 },
    });
    await waitWithinTestBudget(
      'the created answer',
      () => owner.sent.some((frame) => frame.op === 'created'),
      WAIT,
    );

    expect(owner.sent.find((frame) => frame.op === 'created')).toMatchObject({
      info: { threadId: early.threadId },
      earlyStart: 'claimed',
    });
    expect(h.opens()[1]).toMatchObject({
      earlyStart: 'claimed',
      clickLead: { msToCreateCall: 5, msToCreateFrame: 9 },
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  'a host shutdown leaves no unclaimed agent process behind',
  async () => {
    const h = await harness({ env: { HOLD_SESSION: '1' } });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget(
      'the early session request',
      () => h.sessionRequests().length === 1,
      WAIT,
    );
    const early = h.firstStarted();

    await h.manager.destroy();

    expect(processEnded(early.pid)).toBe(true);
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'shutdown' })]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an early start that needs sign-in ends with no chat and no failure report, and the later chat asks for sign-in',
  async () => {
    const h = await harness({ env: { AUTH_MODE: '1' } });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget('the early start to give up', () => h.stops().length === 1, WAIT);
    const early = h.firstStarted();

    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'failed' })]);
    expect(processEnded(early.pid)).toBe(true);
    expect(h.manager.listThreads()).toEqual([]);
    expect(h.rosterChanges()).toBe(0);
    expect(h.savedChats()).toEqual([]);
    expect(h.failureWarnings()).toBe(0);
    expect(h.gaveUp()).toEqual([expect.objectContaining({ endedBy: 'auth_required' })]);

    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const created = await h.manager.createThread({ agent: AGENT_A });
    await waitWithinTestBudget(
      'the chat to ask for sign-in',
      () => h.manager.getInfo(created.threadId)?.status === 'auth_required',
      WAIT,
    );
    expect(h.started()).toHaveLength(2);
    expect(h.failureWarnings()).toBe(1);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an early start that needs a runtime download asks nobody, and the later chat shows the consent request',
  async () => {
    const emptyBin = tmp();
    mkdirSync(join(emptyBin, 'bin'));
    const h = await harness({
      registryAgents: [
        {
          id: NO_NPX_AGENT.id,
          name: 'No npx',
          version: '1.0.0',
          distribution: {
            npx: { package: 'no-npx-agent@1.0.0', env: { [PATH_KEY]: join(emptyBin, 'bin') } },
          },
        },
      ],
    });
    h.manager.startOnIntent({ agent: NO_NPX_AGENT }, h.owner);
    await waitWithinTestBudget('the early start to give up', () => h.stops().length === 1, WAIT);

    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'failed' })]);
    expect(h.manager.listThreads()).toEqual([]);
    expect(h.failureWarnings()).toBe(0);

    const created = await h.manager.createThread({ agent: NO_NPX_AGENT });
    await waitWithinTestBudget(
      'the consent request of the chat',
      async () =>
        (await h.eventsOf(created.threadId)).some(
          (event) => event.kind === 'runtime_consent_request',
        ),
      WAIT,
    );
  },
  TEST_TIMEOUT_MS,
);

test(
  'an unclaimed agent that crashes is forgotten, and the next create starts a normal chat',
  async () => {
    const h = await harness();
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const early = await unclaimedAgentReady(h);

    h.open('crash');
    await waitWithinTestBudget('the crash to be noticed', () => h.stops().length === 1, WAIT);
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'failed' })]);
    expect(h.manager.listThreads()).toEqual([]);
    expect(h.failureWarnings()).toBe(0);
    expect(processEnded(early.pid)).toBe(true);

    h.shut('crash');
    const created = await h.manager.createThread({ agent: AGENT_A, prompt: 'after the crash' });
    expect(created.threadId).not.toBe(early.threadId);
    await h.firstMessage();
    expect(h.received()[0]?.pid).not.toBe(early.pid);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an early start that cannot open its chat starts again for the same intent after the lifetime, though the same intent came in between',
  async () => {
    const lifetimeMs = 2_000;
    const agent: RegistryAgent = {
      id: NO_NPX_AGENT.id,
      name: 'No npx',
      version: '1.0.0',
      distribution: { npx: { package: 'no-npx-agent@1.0.0', env: { [PATH_KEY]: tmp() } } },
    };
    let catalogReads = 0;
    const h = await harness({
      lifetimeMs,
      registryFetch: async () => {
        catalogReads += 1;
        if (catalogReads === 1) throw new Error('the registry is down');
        return new Response(JSON.stringify({ agents: [agent] }));
      },
    });
    const pause = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, lifetimeMs * 0.6));

    h.manager.startOnIntent({ agent: NO_NPX_AGENT }, h.owner);
    await waitWithinTestBudget('the early start to give up', () => h.gaveUp().length === 1, WAIT);
    await pause();
    h.manager.startOnIntent({ agent: NO_NPX_AGENT }, h.owner);
    await pause();
    h.manager.startOnIntent({ agent: NO_NPX_AGENT }, h.owner);

    await waitWithinTestBudget('the second early start', () => h.gaveUp().length === 2, WAIT);
    expect(catalogReads).toBeGreaterThan(1);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a resume at the chat limit stops the unclaimed agent and takes its place',
  async () => {
    const h = await harness({ maxThreads: 1, env: { RESUMABLE: '1' } });
    const other = await h.manager.createThread({ agent: AGENT_B });
    await waitWithinTestBudget(
      'the other chat to be ready',
      () => h.manager.getInfo(other.threadId)?.status === 'ready',
      WAIT,
    );
    h.manager.sendPrompt(other.threadId, 'keep this chat');
    await h.firstMessage();
    await h.manager.closeThread(other.threadId);
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget(
      'the unclaimed agent to open its session',
      () => h.readyAgents().length === 2,
      WAIT,
    );

    await h.manager.resumeThread(other.threadId);

    await h.stopped();
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'capacity' })]);
    expect(h.manager.getInfo(other.threadId)?.archived).toBe(false);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an intent while the host is at its chat limit starts no agent',
  async () => {
    const h = await harness({ maxThreads: 1 });
    const other = await h.manager.createThread({ agent: AGENT_B });
    await waitWithinTestBudget(
      'the other chat to be ready',
      () => h.manager.getInfo(other.threadId)?.status === 'ready',
      WAIT,
    );

    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const created = h.manager.createThread({ agent: AGENT_A });

    await expect(created).rejects.toMatchObject({ code: 'capacity' });
    expect(h.started().map(({ agent }) => agent)).toEqual(['agent-b']);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an intent for another agent while the first early agent still prepares its launch, one chat below the limit, ends with one early agent and no hang',
  async () => {
    const h = await harness({ maxThreads: 1 });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    h.manager.startOnIntent({ agent: AGENT_B }, h.owner);

    await waitWithinTestBudget(
      'the second early agent to open its session',
      () => h.readyAgents().length === 1,
      WAIT,
    );
    const created = await h.manager.createThread({ agent: AGENT_B });

    expect(created.status).toBe('ready');
    expect(h.started().map(({ agent }) => agent)).toEqual(['agent-b']);
    await h.manager.destroy();
  },
  TEST_TIMEOUT_MS,
);

test(
  'a repeated intent near the chat limit keeps the early agent that serves it while the replaced one still ends',
  async () => {
    const h = await harness({ maxThreads: 2, env: { SLOW_EXIT_MS: '1500' } });
    const other = await h.manager.createThread({ agent: AGENT_A });
    await waitWithinTestBudget(
      'the other chat to be ready',
      () => h.manager.getInfo(other.threadId)?.status === 'ready',
      WAIT,
    );
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget('the early agent', () => h.readyAgents().length === 2, WAIT);

    h.manager.startOnIntent({ agent: AGENT_B }, h.owner);
    h.manager.startOnIntent({ agent: AGENT_B }, h.owner);
    await waitWithinTestBudget(
      'the replacing early agent',
      () => h.readyAgents().length === 3,
      WAIT,
    );
    const created = await h.manager.createThread({ agent: AGENT_B });

    expect(created.status).toBe('ready');
    expect(h.started().map(({ agent }) => agent)).toEqual(['agent-a', 'agent-a', 'agent-b']);
    expect(h.stops()).toEqual([expect.objectContaining({ reason: 'replaced' })]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a claim whose settings replace stale ones of the intent leaves no stale-settings notice',
  async () => {
    const h = await harness({ env: { MODEL_OPTION: '1' } });
    h.manager.startOnIntent(
      { agent: AGENT_A, newChatSettings: { configOptions: { model: 'retired' } } },
      h.owner,
    );
    await unclaimedAgentReady(h);

    const created = await h.manager.createThread({
      agent: AGENT_A,
      newChatSettings: { configOptions: { model: 'large' } },
    });

    expect(created.newChatSettingsStale).toBeUndefined();
    expect(created.configOptions?.find((option) => option.id === 'model')?.currentValue).toBe(
      'large',
    );
  },
  TEST_TIMEOUT_MS,
);

test(
  'a burst of creates at the chat limit prepares a workspace only for the chats that fit, and refuses the rest',
  async () => {
    const workspaces: string[] = [];
    const workspacesHeld = Promise.withResolvers<void>();
    const h = await harness({
      maxThreads: 2,
      onThreadCreate: async (_agent, threadId) => {
        workspaces.push(threadId);
        await workspacesHeld.promise;
        return undefined;
      },
    });
    let refusedSoFar = 0;
    const creates = Array.from({ length: 5 }, () =>
      h.manager.createThread({ agent: AGENT_A }).catch((err: unknown) => {
        refusedSoFar += 1;
        throw err;
      }),
    );
    const settled = Promise.allSettled(creates);

    await waitWithinTestBudget(
      'every create to reach its workspace or be refused',
      () => workspaces.length + refusedSoFar === 5,
      WAIT,
    );
    workspacesHeld.resolve();
    const results = await settled;

    const created = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value.threadId] : [],
    );
    const refused = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    expect(created).toHaveLength(2);
    expect(refused).toEqual([
      expect.objectContaining({ code: 'capacity' }),
      expect.objectContaining({ code: 'capacity' }),
      expect.objectContaining({ code: 'capacity' }),
    ]);
    expect(workspaces.toSorted()).toEqual(created.toSorted());
    expect(
      h.manager
        .listThreads()
        .map((info) => info.threadId)
        .toSorted(),
    ).toEqual(created.toSorted());
  },
  TEST_TIMEOUT_MS,
);

test(
  'created arrives while the readiness probe of the host is still running',
  async () => {
    const probing = Promise.withResolvers<void>();
    const heldProbe = Promise.withResolvers<never>();
    const h = await harness({
      hostSnapshot: () => {
        probing.resolve();
        return heldProbe.promise;
      },
    });
    let answered = false;
    const created = h.manager.createThread({ agent: AGENT_A }).then((info) => {
      answered = true;
      return info;
    });

    await probing.promise;
    await waitWithinTestBudget('created to arrive', () => answered, WAIT);
    expect(h.manager.listThreads().map((info) => info.threadId)).toEqual([
      (await created).threadId,
    ]);
    heldProbe.reject(new Error('probe ended by the test'));
  },
  TEST_TIMEOUT_MS,
);

test(
  'the workspace of a new chat is prepared while its registry read is still running',
  async () => {
    const fetching = Promise.withResolvers<void>();
    const heldFetch = Promise.withResolvers<Response>();
    const workspaces: string[] = [];
    const h = await harness({
      registryFetch: () => {
        fetching.resolve();
        return heldFetch.promise;
      },
      onThreadCreate: (_agent, threadId) => {
        workspaces.push(threadId);
        return undefined;
      },
    });
    const created = h.manager.createThread({ agent: NO_NPX_AGENT });

    await fetching.promise;
    await waitWithinTestBudget('the workspace hook to run', () => workspaces.length === 1, WAIT);
    heldFetch.resolve(
      new Response(
        JSON.stringify({
          agents: [
            {
              id: NO_NPX_AGENT.id,
              name: 'No npx',
              version: '1.0.0',
              distribution: { npx: { package: 'no-npx-agent@1.0.0' } },
            },
          ],
        }),
      ),
    );
    expect((await created).threadId).toBe(workspaces[0]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create at the chat limit does not wait for the workspace of the early start it replaces',
  async () => {
    const earlyWorkspace = Promise.withResolvers<undefined>();
    const workspaces: string[] = [];
    const h = await harness({
      maxThreads: 1,
      onThreadCreate: (agent, threadId) => {
        workspaces.push(threadId);
        return agent.id === AGENT_A.id ? earlyWorkspace.promise : undefined;
      },
    });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget(
      'the early start to prepare its workspace',
      () => workspaces.length === 1,
      WAIT,
    );

    let answered = false;
    const created = h.manager.createThread({ agent: AGENT_B }).then((info) => {
      answered = true;
      return info;
    });

    await waitWithinTestBudget('created to arrive', () => answered, WAIT);
    expect((await created).agent.id).toBe(AGENT_B.id);
    earlyWorkspace.resolve(undefined);
    await waitWithinTestBudget(
      'the replaced early start to end before its launch',
      () => h.stoppedBeforeLaunch().length === 1,
      WAIT,
    );
    await waitWithinTestBudget('the chat agent to start', () => h.started().length === 1, WAIT);
    expect(h.started().map((agent) => agent.agent)).toEqual([AGENT_B.id]);
  },
  TEST_TIMEOUT_MS,
);

async function archivedChatWithSession(h: Awaited<ReturnType<typeof harness>>, agent = AGENT_B) {
  const chat = await h.manager.createThread({ agent });
  await waitWithinTestBudget(
    'the chat to be ready',
    () => h.manager.getInfo(chat.threadId)?.status === 'ready',
    WAIT,
  );
  h.manager.sendPrompt(chat.threadId, 'keep this chat');
  await h.firstMessage();
  await h.manager.closeThread(chat.threadId);
  return chat;
}

test(
  'a delete of a chat whose resume waits for a place at the chat limit is refused',
  async () => {
    const h = await harness({ maxThreads: 1, env: { RESUMABLE: '1' } });
    const chat = await archivedChatWithSession(h);
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget(
      'the unclaimed agent to open its session',
      () => h.readyAgents().length === 2,
      WAIT,
    );

    const resumed = h.manager.resumeThread(chat.threadId);
    await expect(h.manager.deleteThread(chat.threadId)).rejects.toThrow();

    await expect(resumed).resolves.toMatchObject({ threadId: chat.threadId, archived: false });
    expect(h.manager.listThreads().map((info) => info.threadId)).toEqual([chat.threadId]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create that fails at the chat limit gives its place back to the next create',
  async () => {
    const h = await harness({ maxThreads: 1 });

    await expect(
      h.manager.createThread({ agent: { source: 'custom', id: 'not-listed' } }),
    ).rejects.toMatchObject({ code: 'unknown-agent' });

    await expect(h.manager.createThread({ agent: AGENT_A })).resolves.toMatchObject({
      agent: expect.objectContaining({ id: AGENT_A.id }),
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  'a resume that fails at the chat limit gives its place back to the next create',
  async () => {
    const h = await harness({ maxThreads: 1, env: { RESUMABLE: '1' } });
    const chat = await archivedChatWithSession(h);
    h.forgetAgent(AGENT_B.id);

    await expect(h.manager.resumeThread(chat.threadId)).rejects.toMatchObject({
      code: 'unknown-agent',
    });

    await expect(h.manager.createThread({ agent: AGENT_A })).resolves.toMatchObject({
      agent: expect.objectContaining({ id: AGENT_A.id }),
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create and a resume each signal a chat the user opened, and an early start does not',
  async () => {
    let chatsOpened = 0;
    const h = await harness({
      env: { RESUMABLE: '1' },
      onChatOpened: () => {
        chatsOpened += 1;
      },
    });
    const chat = await archivedChatWithSession(h);
    expect(chatsOpened).toBe(1);

    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget(
      'the unclaimed agent to open its session',
      () => h.readyAgents().length === 2,
      WAIT,
    );
    expect(chatsOpened).toBe(1);

    await h.manager.resumeThread(chat.threadId);
    expect(chatsOpened).toBe(2);
  },
  TEST_TIMEOUT_MS,
);

test(
  'created arrives from an expired registry copy while its refresh is still running',
  async () => {
    const heldRefresh = Promise.withResolvers<void>();
    const refreshing = Promise.withResolvers<void>();
    let fetches = 0;
    const catalog = JSON.stringify({
      agents: [
        {
          id: NO_NPX_AGENT.id,
          name: 'No npx',
          version: '1.0.0',
          distribution: { npx: { package: 'no-npx-agent@1.0.0' } },
        },
      ],
    });
    const h = await harness({
      registryFetch: async () => {
        fetches += 1;
        if (fetches > 1) {
          refreshing.resolve();
          await heldRefresh.promise;
        }
        return new Response(catalog);
      },
    });
    await h.manager.createThread({ agent: NO_NPX_AGENT });
    await refreshing.promise;

    let answered = false;
    const created = h.manager.createThread({ agent: NO_NPX_AGENT }).then((info) => {
      answered = true;
      return info;
    });

    await waitWithinTestBudget('created to arrive', () => answered, WAIT);
    expect(fetches).toBe(2);
    heldRefresh.resolve();
    await expect(created).resolves.toMatchObject({
      agent: expect.objectContaining({ id: NO_NPX_AGENT.id }),
    });
    await h.registry.getCatalog();
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create that fails at the chat limit frees its place before its workspace cleanup ends',
  async () => {
    const cleanupStarted = Promise.withResolvers<void>();
    const heldCleanup = Promise.withResolvers<void>();
    const h = await harness({
      maxThreads: 1,
      onSessionEnd: () => {
        cleanupStarted.resolve();
        return heldCleanup.promise;
      },
    });

    const failed = h.manager.createThread({ agent: { source: 'custom', id: 'not-listed' } });
    const failure = failed.catch((err: unknown) => err);
    await cleanupStarted.promise;

    await expect(h.manager.createThread({ agent: AGENT_A })).resolves.toMatchObject({
      agent: expect.objectContaining({ id: AGENT_A.id }),
    });
    heldCleanup.resolve();
    await expect(failure).resolves.toMatchObject({ code: 'unknown-agent' });
  },
  TEST_TIMEOUT_MS,
);

test(
  'a resume refused at the chat limit leaves the chat free to delete',
  async () => {
    const h = await harness({ maxThreads: 1, env: { RESUMABLE: '1' } });
    const chat = await archivedChatWithSession(h);
    await h.manager.createThread({ agent: AGENT_A });

    await expect(h.manager.resumeThread(chat.threadId)).rejects.toMatchObject({
      code: 'capacity',
    });

    await expect(h.manager.deleteThread(chat.threadId)).resolves.toBeUndefined();
    expect(h.manager.getInfo(chat.threadId)).toBeUndefined();
  },
  TEST_TIMEOUT_MS,
);

const AGENTS_THAT_NEED_AN_INSTALL: readonly RegistryAgent[] = [
  {
    id: 'binary-agent',
    name: 'Binary agent',
    version: '1.0.0',
    distribution: {
      binary: {
        [registryPlatformKey() ?? 'darwin-aarch64']: {
          archive: 'https://agents.example.invalid/binary-agent.tar.gz',
          cmd: './binary-agent',
        },
      },
    },
  },
  {
    id: 'uvx-agent',
    name: 'uvx agent',
    version: '1.0.0',
    distribution: { uvx: { package: 'uvx-agent==1.0.0' } },
  },
  {
    id: 'unpinned-npx-agent',
    name: 'Unpinned npx agent',
    version: '1.0.0',
    distribution: { npx: { package: 'unpinned-npx-agent' } },
  },
];

test.each(AGENTS_THAT_NEED_AN_INSTALL)(
  'an intent for $id, which cannot start without an install, prepares no workspace and holds no place',
  async (needsInstall) => {
    const workspaces: string[] = [];
    let hostSnapshots = 0;
    const h = await harness({
      maxThreads: 1,
      registryAgents: [needsInstall],
      onThreadCreate: async (agent) => {
        workspaces.push(agent.id);
        return undefined;
      },
      hostSnapshot: () => {
        hostSnapshots += 1;
        return Promise.reject(new Error('this test reads no host snapshot'));
      },
    });
    await h.registry.getCatalog();
    const otherOwner = {};

    h.manager.startOnIntent({ agent: { source: 'registry', id: needsInstall.id } }, h.owner);
    h.manager.startOnIntent({ agent: AGENT_A }, otherOwner);
    const early = await unclaimedAgentReady(h);

    expect(workspaces).toEqual([AGENT_A.id]);
    expect(hostSnapshots).toBe(1);
    expect(h.opens()).toEqual([expect.objectContaining({ threadId: early.threadId })]);
    expect(h.stops()).toEqual([]);
    expect(h.gaveUp()).toEqual([]);
    expect(h.stoppedBeforeLaunch()).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

async function installChecksSettled(checks: readonly Promise<unknown>[]): Promise<void> {
  await Promise.allSettled(checks);
  await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
}

function recordInstallChecks(): Promise<unknown>[] {
  const checks: Promise<unknown>[] = [];
  const installed = AgentInstallStore.prototype.installed;
  vi.spyOn(AgentInstallStore.prototype, 'installed').mockImplementation(function (
    this: AgentInstallStore,
    ...args
  ) {
    const check = installed.apply(this, args);
    checks.push(check);
    return check;
  });
  return checks;
}

test(
  'an intent for a binary agent with a checksum that is not installed prepares no workspace and starts nothing',
  async () => {
    const id = 'missing-binary-agent';
    const workspaces: string[] = [];
    const checks = recordInstallChecks();
    const h = await harness({
      missingBinaryAgents: [id],
      onThreadCreate: async (agent) => {
        workspaces.push(agent.id);
        return undefined;
      },
    });
    await h.registry.getCatalog();

    h.manager.startOnIntent({ agent: { source: 'registry', id } }, h.owner);
    await installChecksSettled(checks);

    expect(checks).toHaveLength(1);
    expect(workspaces).toEqual([]);
    expect(h.started()).toEqual([]);
    expect(h.gaveUp()).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

test.each([
  [
    'withdrawn',
    (h: Awaited<ReturnType<typeof harness>>) => h.manager.withdrawIntent(h.owner, 'withdrawn'),
    0,
  ],
  [
    'replaced by an intent for another agent',
    (h: Awaited<ReturnType<typeof harness>>) =>
      h.manager.startOnIntent({ agent: AGENT_A }, h.owner),
    1,
  ],
])(
  'an intent for an installed binary agent that is %s while its install check runs starts no binary agent',
  async (_change, change, earlyAgentsHeld) => {
    const id = 'installed-binary-agent';
    const checks = recordInstallChecks();
    const h = await harness({ installedBinaryAgents: [id] });
    await h.registry.getCatalog();

    h.manager.startOnIntent({ agent: { source: 'registry', id } }, h.owner);
    change(h);
    await installChecksSettled(checks);
    await h.manager.destroy();

    expect(checks).toHaveLength(1);
    expect(h.stops().length + h.stoppedBeforeLaunch().length).toBe(earlyAgentsHeld);
    expect(h.started().filter(({ agent }) => agent === id)).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create for one agent does not start again the early start of another agent that failed',
  async () => {
    const h = await harness({ env: { AUTH_MODE: '1' } });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget('the early start to give up', () => h.stops().length === 1, WAIT);

    const other = await h.manager.createThread({ agent: AGENT_B });
    await waitWithinTestBudget(
      'the other chat to ask for sign-in',
      () => h.manager.getInfo(other.threadId)?.status === 'auth_required',
      WAIT,
    );
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const created = await h.manager.createThread({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget(
      'the chat to ask for sign-in',
      () => h.manager.getInfo(created.threadId)?.status === 'auth_required',
      WAIT,
    );

    expect(h.manager.earlyStartOf(created)).toBe('missed');
    expect(h.started().map(({ agent }) => agent)).toEqual(['agent-a', 'agent-b', 'agent-a']);
    expect(h.stops()).toHaveLength(1);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a repeated intent with another model switches the ready unclaimed agent before any create',
  async () => {
    const h = await harness({ env: { MODEL_OPTION: '1' } });
    h.manager.startOnIntent(
      { agent: AGENT_A, newChatSettings: { configOptions: { model: 'small' } } },
      h.owner,
    );
    const early = await unclaimedAgentReady(h);

    h.manager.startOnIntent(
      { agent: AGENT_A, newChatSettings: { configOptions: { model: 'large' } } },
      h.owner,
    );
    await waitWithinTestBudget(
      'the model switch of the unclaimed agent',
      () => h.agentCalls().length === 1,
      WAIT,
    );
    const created = await h.manager.createThread({
      agent: AGENT_A,
      prompt: 'with the large model',
      newChatSettings: { configOptions: { model: 'large' } },
    });

    expect(created.threadId).toBe(early.threadId);
    expect(created.configOptions?.find((option) => option.id === 'model')?.currentValue).toBe(
      'large',
    );
    await h.firstMessage();
    await waitWithinTestBudget('the prompt call', () => h.agentCalls().length === 2, WAIT);
    expect(h.agentCalls()).toEqual([
      { pid: early.pid, call: 'model:large' },
      { pid: early.pid, call: 'prompt' },
    ]);
    expect(h.started()).toHaveLength(1);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a repeated intent with another model during the early start sets that model before the agent is ready',
  async () => {
    const h = await harness({ env: { MODEL_OPTION: '1', HOLD_SESSION: '1' } });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget(
      'the early session request',
      () => h.sessionRequests().length === 1,
      WAIT,
    );

    h.manager.startOnIntent(
      { agent: AGENT_A, newChatSettings: { configOptions: { model: 'large' } } },
      h.owner,
    );
    h.open('session-open');
    const early = await unclaimedAgentReady(h);

    expect(h.agentCalls()).toEqual([{ pid: early.pid, call: 'model:large' }]);
    const created = await h.manager.createThread({
      agent: AGENT_A,
      newChatSettings: { configOptions: { model: 'large' } },
    });
    expect(created.threadId).toBe(early.threadId);
    expect(h.agentCalls()).toHaveLength(1);
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create long after the early start stopped reports no miss reason',
  async () => {
    const lifetimeMs = 2_000;
    const h = await harness({ lifetimeMs });
    h.manager.startOnIntent({ agent: AGENT_A }, h.owner);
    const early = await unclaimedAgentReady(h);
    h.manager.withdrawIntent(h.owner, 'withdrawn');
    await h.stopped();
    await h.ended(early);
    await new Promise((resolve) => setTimeout(resolve, lifetimeMs + 100));

    const created = await h.manager.createThread({ agent: AGENT_A }, h.owner);
    await waitWithinTestBudget('the open of the new chat', () => h.opens().length === 2, WAIT);

    expect(h.manager.earlyStartOf(created)).toBeUndefined();
    expect(h.opens()[1]).not.toHaveProperty('earlyStart');
    expect(h.opens()[1]).not.toHaveProperty('earlyStartMiss');
  },
  TEST_TIMEOUT_MS,
);

test(
  'a create that claims the early agent while it still opens gets the model of the latest intent',
  async () => {
    const heldWorkspace = Promise.withResolvers<void>();
    const preparing = Promise.withResolvers<void>();
    const h = await harness({
      env: { MODEL_OPTION: '1' },
      onThreadCreate: async () => {
        preparing.resolve();
        await heldWorkspace.promise;
        return undefined;
      },
    });
    h.manager.startOnIntent(
      { agent: AGENT_A, newChatSettings: { configOptions: { model: 'small' } } },
      h.owner,
    );
    await preparing.promise;

    const large = { configOptions: { model: 'large' } };
    h.manager.startOnIntent({ agent: AGENT_A, newChatSettings: large }, h.owner);
    const created = h.manager.createThread({
      agent: AGENT_A,
      prompt: 'with the large model',
      newChatSettings: large,
    });
    heldWorkspace.resolve();
    await h.firstMessage();
    await waitWithinTestBudget('the prompt call', () => h.agentCalls().length === 2, WAIT);

    expect(h.manager.earlyStartOf(await created)).toBe('claimed');
    expect(h.agentCalls()).toEqual([
      { pid: h.firstStarted().pid, call: 'model:large' },
      { pid: h.firstStarted().pid, call: 'prompt' },
    ]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'an intent for an exact-pinned npx agent in the catalog in memory still starts early',
  async () => {
    const workspaces: string[] = [];
    const h = await harness({
      registryAgents: [
        {
          id: NO_NPX_AGENT.id,
          name: 'No npx',
          version: '1.0.0',
          distribution: { npx: { package: 'no-npx-agent@1.0.0', env: { [PATH_KEY]: tmp() } } },
        },
      ],
      onThreadCreate: async (agent) => {
        workspaces.push(agent.id);
        return undefined;
      },
    });
    await h.registry.getCatalog();

    h.manager.startOnIntent({ agent: NO_NPX_AGENT }, h.owner);
    await waitWithinTestBudget('the early start to give up', () => h.gaveUp().length === 1, WAIT);

    expect(workspaces).toEqual([NO_NPX_AGENT.id]);
  },
  TEST_TIMEOUT_MS,
);
