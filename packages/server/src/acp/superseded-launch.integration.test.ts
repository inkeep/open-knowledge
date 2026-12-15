import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServerStdio } from '@agentclientprotocol/sdk';
import { ACP_LAUNCH_FAILURE_LOG } from '@inkeep/openknowledge-core';
import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { localDocExtensions } from '../local-doc-extensions.ts';
import { getLogger } from '../logger.ts';
import { waitWithinTestBudget } from '../wait-within-test-budget.test-helper.ts';
import { processEnded } from './npx-cache-entry.test-helper.ts';
import { AcpRegistry, type RegistryAgent } from './registry.ts';
import { AcpThreadManager, type PiAcpBridgeProbe } from './thread-manager.ts';

const log = getLogger('superseded-launch-test');
const CODEX = 'codex-acp';
const PI = 'pi-acp';
const WAIT = { timeoutMs: 15_000 };
const QUIET_MS = 1_500;
const HOSTED_CLOUD_MCP: McpServerStdio = {
  name: 'open-knowledge-cloud-hosted',
  command: process.execPath,
  args: ['--version'],
  env: [],
};
const CLOUD_DIVERGENCE_NOTE = 'scripted note: this chat uses the hosted Cloud MCP server';
const CLOUD_CHECK_HOLD_MS = 250;

const sessionManager = {
  getSession: async () => {
    throw new Error('the scripted agent never uses client fs');
  },
  closeAllForAgent: async () => {},
} as unknown as AgentSessionManager;

const SCRIPTED_AGENT = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const STATE = process.env.AGENT_STATE;
const startsPath = STATE + '/starts.jsonl';
appendFileSync(startsPath, JSON.stringify({ pid: process.pid }) + '\\n');
const startedPids = () =>
  readFileSync(startsPath, 'utf8').split('\\n').filter((l) => l !== '').map((l) => JSON.parse(l).pid);
const startIndex = startedPids().indexOf(process.pid) + 1;
const caps = (process.env.FAKE_CAPS ?? '').split(',').filter(Boolean);
const known = new Set(['sess-' + process.pid]);
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const when = (ready, fn) => {
  if (ready()) return fn();
  const timer = setInterval(() => {
    if (ready()) {
      clearInterval(timer);
      fn();
    }
  }, 20);
};
const opened = (name) => () => existsSync(STATE + '/' + name);
const always = () => true;
setInterval(() => {
  if (existsSync(STATE + '/shutdown')) process.exit(0);
}, 50);
process.stdin.on('end', () => process.exit(0));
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
    const fail = (code, message) => write({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    if (msg.method === 'initialize') {
      const agentCapabilities = {};
      if (caps.includes('resume')) agentCapabilities.sessionCapabilities = { resume: {} };
      const initResult = { protocolVersion: 1, agentCapabilities };
      if (process.env.AUTH_MODE === '1') initResult.authMethods = [{ id: 'login', name: 'Log in' }];
      when(
        process.env.HOLD_FIRST_INIT === '1' && startIndex === 1 ? opened('init-open') : always,
        () => reply(initResult),
      );
    } else if (msg.method === 'authenticate') {
      appendFileSync(STATE + '/authed', process.pid + '\\n');
      reply({});
    } else if (msg.method === 'session/new' && process.env.AUTH_MODE === '1' && !existsSync(STATE + '/authed')) {
      fail(-32000, 'Authentication required');
    } else if (msg.method === 'session/new') {
      appendFileSync(STATE + '/session-requests.log', process.pid + '\\n');
      when(
        process.env.HOLD_FIRST_SESSION === '1' && startIndex === 1 ? opened('first-session-open') : always,
        () => reply({ sessionId: 'sess-' + process.pid }),
      );
    } else if (msg.method === 'session/resume') {
      known.add(msg.params.sessionId);
      reply({});
    } else if (msg.method === 'session/prompt') {
      const text = msg.params.prompt
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\\n');
      appendFileSync(
        STATE + '/prompts.jsonl',
        JSON.stringify({ pid: process.pid, sessionId: msg.params.sessionId, text }) + '\\n',
      );
      if (known.has(msg.params.sessionId)) {
        write({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'served by ' + process.pid },
            },
          },
        });
        reply({ stopReason: 'end_turn' });
      } else {
        fail(-32002, 'unknown session ' + msg.params.sessionId + ' (agent pid ' + process.pid + ')');
      }
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`;

type StartedAgent = { pid: number };
type Received = { pid: number; sessionId: string; text: string };
type Settled = { ok: true; info: ThreadInfo } | { ok: false; error: string };

let dirs: string[] = [];
let managers: AcpThreadManager[] = [];
let agentStates: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(managers.map((manager) => manager.destroy()));
  for (const state of agentStates) writeFileSync(join(state, 'shutdown'), '');
  await waitWithinTestBudget(
    'every scripted agent to exit',
    () => agentStates.every((state) => startedIn(state).every(({ pid }) => processEnded(pid))),
    { timeoutMs: 10_000 },
  ).catch(() => {});
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  managers = [];
  agentStates = [];
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'superseded-launch-'));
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

function startedIn(state: string): StartedAgent[] {
  return linesOf(join(state, 'starts.jsonl')).map((line) => JSON.parse(line) as StartedAgent);
}

function settle(change: Promise<ThreadInfo>): Promise<Settled> {
  return change.then(
    (info) => ({ ok: true as const, info }),
    (err: unknown) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
}

async function anchorOrQuiet(what: string, anchor: () => boolean): Promise<void> {
  const startedAt = Date.now();
  try {
    await waitWithinTestBudget(what, anchor, { timeoutMs: QUIET_MS });
  } catch (err) {
    const quietHeld =
      err instanceof Error &&
      err.message.startsWith(`timed out waiting for ${what} after `) &&
      Date.now() - startedAt >= QUIET_MS;
    if (!quietHeld) throw err;
  }
}

function suppressedFailureReports(warn: ReturnType<typeof vi.spyOn>, threadId: string): number {
  return warn.mock.calls.filter((call: unknown[]) => {
    const [fields] = call;
    const report = fields as { threadId?: string; status?: string; suppressed?: boolean };
    return report.threadId === threadId && report.status === 'error' && report.suppressed === true;
  }).length;
}

function quietPeriod(): Promise<void> {
  return anchorOrQuiet('a superseded launch to act', () => false);
}

function scriptedHarness(
  env: Record<string, string> = {},
  entry: { id?: string; command?: string } = {},
  opts: { holdCloudMcp?: boolean; sandboxAccess?: boolean } = {},
) {
  const contentDir = tmp();
  const localDir = tmp();
  const state = tmp();
  agentStates.push(state);
  const agentPath = join(localDir, 'scripted-agent.mjs');
  writeFileSync(agentPath, SCRIPTED_AGENT);
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([
      {
        id: entry.id ?? CODEX,
        name: 'Scripted agent',
        command: entry.command ?? 'node',
        args: [agentPath],
        env: { AGENT_STATE: state, ...env },
      },
    ]),
  );
  const held: Array<PromiseWithResolvers<string | null>> = [];
  let holding = false;
  let closeGate: PromiseWithResolvers<void> | null = null;
  let closeReached = false;
  const heldCloudMcp: Array<PromiseWithResolvers<McpServerStdio | null>> = [];
  let sandboxRequests = 0;
  const manager = new AcpThreadManager({
    attachmentSources: 'project',
    docExtensions: localDocExtensions,
    contentDir,
    localDir,
    testAgentsFile: join(localDir, 'acp-agents.json'),
    globalDir: null,
    registry: new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () => {
        throw new Error('offline test');
      }) as typeof fetch,
    }),
    sessionManager: {
      ...sessionManager,
      closeAllForAgent: async () => {
        closeReached = true;
        await closeGate?.promise;
      },
    } as unknown as AgentSessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    log,
    cloudDivergenceNote: CLOUD_DIVERGENCE_NOTE,
    projectSkillSourceDir: null,
    resolveLoginShellPath: async () => {
      if (!holding) return null;
      const call = Promise.withResolvers<string | null>();
      held.push(call);
      return call.promise;
    },
    ...(opts.holdCloudMcp
      ? {
          resolveCloudMcp: () => {
            const call = Promise.withResolvers<McpServerStdio | null>();
            heldCloudMcp.push(call);
            return call.promise;
          },
        }
      : {}),
    ...(opts.sandboxAccess
      ? {
          agentCli: {
            binDir: tmp(),
            pin: {},
            sandboxAccess: {
              wholeHosts: [],
              scopedHosts: async () => [],
              threadEnv: async () => {
                sandboxRequests += 1;
                return {};
              },
            },
          },
        }
      : {}),
  });
  managers.push(manager);
  const started = (): StartedAgent[] => startedIn(state);
  return {
    manager,
    hold: (on: boolean) => {
      holding = on;
    },
    heldCount: () => held.length,
    release: (call: number) => held[call]?.resolve(null),
    heldCloudMcpCount: () => heldCloudMcp.length,
    releaseCloudMcp: (call: number) => heldCloudMcp[call]?.resolve(null),
    answerCloudMcp: (call: number, server: McpServerStdio) => heldCloudMcp[call]?.resolve(server),
    sandboxRequests: () => sandboxRequests,
    holdClose: () => {
      closeGate = Promise.withResolvers<void>();
    },
    closeHeld: () => closeReached,
    releaseClose: () => closeGate?.resolve(),
    started,
    liveAgents: (): StartedAgent[] => started().filter(({ pid }) => !processEnded(pid)),
    received: (): Received[] =>
      linesOf(join(state, 'prompts.jsonl')).map((line) => JSON.parse(line) as Received),
    sessionRequests: () => linesOf(join(state, 'session-requests.log')),
    open: (gate: string) => writeFileSync(join(state, gate), ''),
    launchFailures: (): string[] => {
      const path = join(localDir, ACP_LAUNCH_FAILURE_LOG);
      if (!existsSync(path)) return [];
      return readFileSync(path, 'utf8')
        .split('=== acp launch failure ')
        .slice(1)
        .map((entry) => {
          const [header = '', detail = ''] = entry.split('\n');
          return `${/reason=(\S+)/.exec(header)?.[1] ?? 'unknown'}: ${detail}`;
        });
    },
  };
}

const PI_BRAIN = {
  project: 'ready',
  cwd: '/tmp/pi-project',
  canonicalCwd: '/tmp/pi-project',
  bridgePath: '/tmp/pi-project/.pi/extensions/open-knowledge.ts',
  trustPath: '/tmp/pi-home/.pi/agent/trust.json',
  otherExtensions: [],
} as const;
const PI_BRIDGE_LOADABLE: PiAcpBridgeProbe = {
  ...PI_BRAIN,
  bridge: 'own-current',
  trust: 'trusted',
  bridgeLoadable: true,
};
const PI_BRIDGE_ABSENT: PiAcpBridgeProbe = {
  ...PI_BRAIN,
  bridge: 'absent',
  trust: 'untrusted',
  bridgeLoadable: false,
};
const PI_BRIDGE_FOREIGN: PiAcpBridgeProbe = {
  ...PI_BRAIN,
  bridge: 'foreign',
  trust: 'untrusted',
  bridgeLoadable: false,
};

function piHarness(env: Record<string, string> = {}) {
  const localDir = tmp();
  const state = tmp();
  const binDir = tmp();
  agentStates.push(state);
  const agentPath = join(localDir, 'scripted-agent.mjs');
  writeFileSync(agentPath, SCRIPTED_AGENT);
  const node = JSON.stringify(process.execPath);
  writeFileSync(join(binDir, 'node'), `#!/bin/sh\nexec ${node} "$@"\n`, { mode: 0o755 });
  writeFileSync(
    join(binDir, 'npx'),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\nexec ${node} ${JSON.stringify(agentPath)}\n`,
    { mode: 0o755 },
  );
  const agent: RegistryAgent = {
    id: PI,
    name: 'Scripted Pi',
    version: '1.0.0',
    distribution: {
      npx: { package: '@fake/pi', env: { PATH: binDir, AGENT_STATE: state, ...env } },
    },
  };
  const held: Array<PromiseWithResolvers<PiAcpBridgeProbe>> = [];
  let holding = false;
  const manager = new AcpThreadManager({
    attachmentSources: 'project',
    docExtensions: localDocExtensions,
    contentDir: tmp(),
    localDir,
    globalDir: null,
    registry: new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () => new Response(JSON.stringify({ agents: [agent] }))) as typeof fetch,
    }),
    sessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    log,
    projectSkillSourceDir: null,
    resolveLoginShellPath: async () => null,
    probePiAcpBridge: () => {
      if (!holding) return PI_BRIDGE_LOADABLE;
      const call = Promise.withResolvers<PiAcpBridgeProbe>();
      held.push(call);
      return call.promise;
    },
    ensurePiAcpBridge: () => ({
      ok: true,
      bridgePath: PI_BRAIN.bridgePath,
      bridge: 'written',
      trust: 'added',
    }),
  });
  managers.push(manager);
  return {
    manager,
    holdProbes: (on: boolean) => {
      holding = on;
    },
    heldProbes: () => held.length,
    releaseProbe: (call: number, answer: PiAcpBridgeProbe) => held[call]?.resolve(answer),
  };
}

async function observe(manager: AcpThreadManager, threadId: string) {
  const seen = new Map<number, ThreadEvent>();
  await manager.subscribe(threadId, 0, (frame) => {
    if (frame.op === 'event') seen.set(frame.seq, frame.event);
    else if (frame.op === 'events') {
      frame.events.forEach((event, index) => {
        seen.set(frame.fromSeq + index, event);
      });
    }
  });
  const events = (afterSeq = -1): Array<{ seq: number; event: ThreadEvent }> =>
    [...seen.entries()]
      .filter(([seq]) => seq > afterSeq)
      .sort(([a], [b]) => a - b)
      .map(([seq, event]) => ({ seq, event }));
  const statuses = (afterSeq = -1): string[] =>
    events(afterSeq).flatMap(({ event }) =>
      event.kind === 'status'
        ? [event.detail === undefined ? event.status : `${event.status}: ${event.detail}`]
        : [],
    );
  return { events, statuses };
}

type View = Awaited<ReturnType<typeof observe>>;

function userMessagesIn(view: View): string[] {
  return view
    .events()
    .flatMap(({ event }) => (event.kind === 'user_message' ? [event.content] : []));
}

function firstMessagesHeldIn(view: View): string[] {
  return view
    .events()
    .flatMap(({ event }) =>
      event.kind === 'user_message' && event.beforeReady === true ? [event.content] : [],
    );
}

function piBridgeEventsIn(view: View): string[] {
  return view
    .events()
    .flatMap(({ event }) =>
      event.kind === 'pi_bridge_consent_request' || event.kind === 'pi_bridge_status'
        ? [event.kind]
        : [],
    );
}

function errorsIn(statuses: string[]): string[] {
  return statuses.filter((status) => status.startsWith('error'));
}

async function promptTurn(
  manager: AcpThreadManager,
  threadId: string,
  view: View,
  text: string,
): Promise<{ refused: string | null; stopReason: string | null; servedBy: number | null }> {
  const from = manager.getInfo(threadId)?.lastSeq ?? -1;
  try {
    manager.sendPrompt(threadId, text);
  } catch (err) {
    return {
      refused: err instanceof Error ? err.message : String(err),
      stopReason: null,
      servedBy: null,
    };
  }
  await waitWithinTestBudget(
    `the turn for "${text}" to end or fail`,
    () =>
      view
        .events(from)
        .some(
          ({ event }) =>
            event.kind === 'turn_ended' || (event.kind === 'status' && event.status === 'error'),
        ),
    WAIT,
  );
  const after = view.events(from).map(({ event }) => event);
  const ended = after.find((event) => event.kind === 'turn_ended');
  const served = /served by (\d+)/.exec(JSON.stringify(after));
  return {
    refused: null,
    stopReason: ended?.kind === 'turn_ended' ? ended.stopReason : null,
    servedBy: served === null ? null : Number(served[1]),
  };
}

async function closeAndAwaitAgentsGone(
  harness: ReturnType<typeof scriptedHarness>,
  threadId: string,
): Promise<StartedAgent[]> {
  await harness.manager.closeThread(threadId);
  await waitWithinTestBudget(
    'every agent the thread started to exit after close',
    () => harness.liveAgents().length === 0,
    { timeoutMs: 5_000 },
  ).catch(() => {});
  return harness.liveAgents();
}

describe('a launch preparing its agent', () => {
  test('asks whether a Cloud chat needs the hosted MCP server while its agent command is still being checked', async () => {
    const harness = scriptedHarness({}, {}, { holdCloudMcp: true });
    harness.hold(true);
    const info = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });

    await waitWithinTestBudget(
      'the Cloud MCP check to start while the agent command check waits on the login shell PATH',
      () => harness.heldCount() === 1 && harness.heldCloudMcpCount() === 1,
      WAIT,
    );
    expect(harness.started()).toEqual([]);

    harness.hold(false);
    harness.release(0);
    harness.releaseCloudMcp(0);
    await waitWithinTestBudget(
      'the launch to be ready',
      () => harness.manager.getInfo(info.threadId)?.status === 'ready',
      WAIT,
    );
    expect(harness.heldCloudMcpCount()).toBe(1);
  }, 45_000);

  test('logs how long the Cloud MCP check took apart from how long the launch then waited on it', async () => {
    const harness = scriptedHarness({}, {}, { holdCloudMcp: true });
    const info = vi.spyOn(log, 'info');
    onTestFinished(() => info.mockRestore());
    harness.hold(true);
    const thread = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });
    await waitWithinTestBudget(
      'the Cloud MCP check to start while the agent command check waits on the login shell PATH',
      () => harness.heldCount() === 1 && harness.heldCloudMcpCount() === 1,
      WAIT,
    );

    await new Promise((resolve) => setTimeout(resolve, CLOUD_CHECK_HOLD_MS));
    harness.releaseCloudMcp(0);
    harness.hold(false);
    harness.release(0);
    await waitWithinTestBudget(
      'the launch to be ready',
      () => harness.manager.getInfo(thread.threadId)?.status === 'ready',
      WAIT,
    );

    const prepared = info.mock.calls.flatMap(([fields, message]) => {
      const record = fields as unknown as {
        threadId?: string;
        msCloudMcp?: number;
        msCloudMcpWait?: number;
      };
      return message === '[acp-threads] agent launch prepared' &&
        record.threadId === thread.threadId
        ? [record]
        : [];
    });
    expect(prepared).toHaveLength(1);
    expect(prepared[0]?.msCloudMcp).toBeGreaterThanOrEqual(CLOUD_CHECK_HOLD_MS - 20);
    expect(prepared[0]?.msCloudMcpWait).toBeLessThan(CLOUD_CHECK_HOLD_MS - 20);
  }, 45_000);

  test('asks for the CLI sandbox sign-in while the login shell PATH lookup is still out', async () => {
    const harness = scriptedHarness({}, { command: process.execPath }, { sandboxAccess: true });
    harness.hold(true);
    const info = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });

    await waitWithinTestBudget(
      'the CLI sandbox sign-in to be requested while the login shell PATH lookup is held',
      () => harness.heldCount() === 1 && harness.sandboxRequests() === 1,
      WAIT,
    );
    expect(harness.started()).toEqual([]);

    harness.hold(false);
    harness.release(0);
    await waitWithinTestBudget(
      'the launch to be ready',
      () => harness.manager.getInfo(info.threadId)?.status === 'ready',
      WAIT,
    );
    expect(harness.sandboxRequests()).toBe(1);
  }, 45_000);

  test('that switches to the hosted Cloud MCP server never asks for the CLI sandbox sign-in', async () => {
    const harness = scriptedHarness(
      {},
      { command: process.execPath },
      { holdCloudMcp: true, sandboxAccess: true },
    );
    const info = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });
    const view = await observe(harness.manager, info.threadId);
    await waitWithinTestBudget(
      'the launch to ask whether it needs the hosted Cloud MCP server',
      () => harness.heldCloudMcpCount() === 1,
      WAIT,
    );

    harness.answerCloudMcp(0, HOSTED_CLOUD_MCP);
    await waitWithinTestBudget(
      'the launch to be ready',
      () => harness.manager.getInfo(info.threadId)?.status === 'ready',
      WAIT,
    );
    expect(await promptTurn(harness.manager, info.threadId, view, 'hello')).toMatchObject({
      stopReason: 'end_turn',
    });

    expect.soft(harness.received().at(-1)?.text).toContain(CLOUD_DIVERGENCE_NOTE);
    expect(harness.sandboxRequests()).toBe(0);
  }, 45_000);

  test('whose agent command is missing asks for no CLI sandbox sign-in', async () => {
    const harness = scriptedHarness(
      {},
      { command: join(tmp(), 'missing-agent-command') },
      { sandboxAccess: true },
    );
    const info = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });

    await waitWithinTestBudget(
      'the launch to fail on its missing agent command',
      () => harness.manager.getInfo(info.threadId)?.status === 'error',
      WAIT,
    );

    expect(harness.started()).toEqual([]);
    expect(harness.sandboxRequests()).toBe(0);
  }, 45_000);
});

describe("a launch's first message", () => {
  test('shows the words the launch names for its title while the transcript and the agent keep the whole launch prompt', async () => {
    const harness = scriptedHarness();
    const typed = 'can we do some research about dragons here';
    const launchPrompt = `You're an agent working inside OpenKnowledge, with its MCP tools available to you. Let's work on @dragons.md using OpenKnowledge.\n\n> ${typed}`;
    const info = await harness.manager.createThread({
      agent: { source: 'custom', id: CODEX },
      prompt: launchPrompt,
      titleHint: typed,
    });
    const view = await observe(harness.manager, info.threadId);
    await waitWithinTestBudget(
      'the launch prompt to reach the agent and the transcript',
      () => harness.received().length === 1 && userMessagesIn(view).length === 1,
      WAIT,
    );

    expect(
      view
        .events()
        .flatMap(({ event }) =>
          event.kind === 'user_message' ? [{ content: event.content, shownAs: event.shownAs }] : [],
        ),
    ).toEqual([{ content: launchPrompt, shownAs: typed }]);
    expect(harness.received()[0]?.text).toContain(launchPrompt);
  }, 45_000);
});

describe('a close during a thread launch', () => {
  test('a first launch closed before it spawns starts no agent once its login shell lookup returns', async () => {
    const harness = scriptedHarness();
    harness.hold(true);
    const info = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });
    await waitWithinTestBudget(
      'the first launch to wait before spawning',
      () => harness.heldCount() === 1,
      WAIT,
    );

    await harness.manager.closeThread(info.threadId);
    harness.hold(false);
    harness.release(0);
    await anchorOrQuiet('the closed launch to spawn', () => harness.started().length > 0);

    expect(harness.started()).toEqual([]);
  }, 45_000);

  test('a first launch closed while its preparation is out asks for no CLI sandbox sign-in and starts no agent', async () => {
    const harness = scriptedHarness(
      {},
      { command: process.execPath },
      { holdCloudMcp: true, sandboxAccess: true },
    );
    harness.hold(true);
    const info = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });
    await waitWithinTestBudget(
      'the login shell PATH lookup and the Cloud MCP check to be out together',
      () => harness.heldCount() === 1 && harness.heldCloudMcpCount() === 1,
      WAIT,
    );

    await harness.manager.closeThread(info.threadId);
    harness.releaseCloudMcp(0);
    harness.hold(false);
    harness.release(0);
    await anchorOrQuiet(
      'the closed launch to ask for the CLI sandbox sign-in or start an agent',
      () => harness.sandboxRequests() > 0 || harness.started().length > 0,
    );

    expect.soft(harness.sandboxRequests()).toBe(0);
    expect(harness.started()).toEqual([]);
  }, 45_000);

  test('a resume closed while it resolves the Cloud MCP server starts no agent once released', async () => {
    const harness = scriptedHarness(
      { FAKE_CAPS: 'resume' },
      { command: process.execPath },
      { holdCloudMcp: true },
    );
    await harness.manager.init();
    const info = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });
    const view = await observe(harness.manager, info.threadId);
    await waitWithinTestBudget(
      'the first launch to resolve the Cloud MCP server',
      () => harness.heldCloudMcpCount() === 1,
      WAIT,
    );
    harness.releaseCloudMcp(0);
    await waitWithinTestBudget(
      'the first launch to be ready',
      () => harness.manager.getInfo(info.threadId)?.status === 'ready',
      WAIT,
    );
    expect(await promptTurn(harness.manager, info.threadId, view, 'first turn')).toMatchObject({
      stopReason: 'end_turn',
    });
    await harness.manager.closeThread(info.threadId);
    const first = harness.started();
    harness.hold(true);
    const resumed = settle(harness.manager.resumeThread(info.threadId));
    await waitWithinTestBudget(
      'the resume to prepare its agent while it resolves the Cloud MCP server',
      () => harness.heldCount() === 1 && harness.heldCloudMcpCount() === 2,
      WAIT,
    );

    await harness.manager.closeThread(info.threadId);
    harness.releaseCloudMcp(1);
    harness.hold(false);
    harness.release(0);
    expect.soft(await resumed).toMatchObject({ ok: false });
    await anchorOrQuiet(
      'the closed resume to start an agent',
      () => harness.started().length > first.length,
    );

    expect.soft(harness.manager.getInfo(info.threadId)?.archived).toBe(true);
    expect(harness.started()).toEqual(first);
  }, 45_000);

  test('a first launch closed during initialize reports no failure', async () => {
    const warn = vi.spyOn(log, 'warn');
    const harness = scriptedHarness({ HOLD_FIRST_INIT: '1' });
    const info = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });
    const view = await observe(harness.manager, info.threadId);
    await waitWithinTestBudget(
      'the first agent to start and wait on initialize',
      () => harness.started().length === 1,
      WAIT,
    );

    await harness.manager.closeThread(info.threadId);
    harness.open('init-open');
    await waitWithinTestBudget(
      'the closed launch to settle its failure as suppressed',
      () => suppressedFailureReports(warn, info.threadId) === 1,
      WAIT,
    );
    await quietPeriod();

    expect.soft(errorsIn(view.statuses())).toEqual([]);
    expect(harness.launchFailures()).toEqual([]);
  }, 45_000);

  test('a first launch closed while its session opens reports no failure', async () => {
    const warn = vi.spyOn(log, 'warn');
    const harness = scriptedHarness({ HOLD_FIRST_SESSION: '1' });
    const info = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });
    const view = await observe(harness.manager, info.threadId);
    await waitWithinTestBudget(
      'the first agent to request its session and wait for it',
      () => harness.sessionRequests().length === 1,
      WAIT,
    );

    await harness.manager.closeThread(info.threadId);
    harness.open('first-session-open');
    await waitWithinTestBudget(
      'the closed launch to settle its failure as suppressed',
      () => suppressedFailureReports(warn, info.threadId) === 1,
      WAIT,
    );
    await quietPeriod();

    expect.soft(errorsIn(view.statuses())).toEqual([]);
    expect(harness.launchFailures()).toEqual([]);
  }, 45_000);
});

describe('a retry superseding a thread first launch', () => {
  test.skipIf(process.platform === 'win32')(
    'a retry requested at the failed first launch failure report reports no failure after its own spawning status and serves the thread from one agent',
    async () => {
      const binDir = tmp();
      const agentNode = join(binDir, 'agent-node');
      symlinkSync(process.execPath, agentNode);
      const harness = scriptedHarness({}, { id: 'retried-agent', command: agentNode });
      harness.hold(true);
      const info = await harness.manager.createThread({
        agent: { source: 'custom', id: 'retried-agent' },
      });
      const retry: { outcome?: Promise<Settled>; afterSeq?: number } = {};
      await harness.manager.subscribe(info.threadId, 0, (frame) => {
        if (retry.outcome !== undefined || frame.op !== 'info' || frame.info.status !== 'error') {
          return;
        }
        symlinkSync(process.execPath, agentNode);
        retry.afterSeq = frame.info.lastSeq;
        retry.outcome = settle(harness.manager.retryThread(info.threadId));
      });
      const view = await observe(harness.manager, info.threadId);
      await waitWithinTestBudget(
        'the first launch to wait before spawning',
        () => harness.heldCount() === 1,
        WAIT,
      );
      unlinkSync(agentNode);
      harness.release(0);
      await waitWithinTestBudget(
        'the retry to wait before spawning',
        () => harness.heldCount() === 2,
        WAIT,
      );
      await quietPeriod();

      const takeover = view
        .events(retry.afterSeq)
        .find(({ event }) => event.kind === 'status' && event.status === 'spawning');
      expect(takeover).toBeDefined();
      expect.soft(errorsIn(view.statuses(takeover?.seq))).toEqual([]);
      harness.hold(false);
      harness.release(1);
      expect.soft(await retry.outcome).toMatchObject({ ok: true, info: { status: 'ready' } });
      const live = harness.liveAgents();
      expect.soft(live).toHaveLength(1);
      expect
        .soft(await promptTurn(harness.manager, info.threadId, view, 'hello'))
        .toEqual({ refused: null, stopReason: 'end_turn', servedBy: live[0]?.pid });
      expect(await closeAndAwaitAgentsGone(harness, info.threadId)).toEqual([]);
    },
    45_000,
  );

  test.skipIf(process.platform === 'win32')(
    'a retry requested at the failed first launch failure report sends no initial prompt',
    async () => {
      const binDir = tmp();
      const agentNode = join(binDir, 'agent-node');
      symlinkSync(process.execPath, agentNode);
      const harness = scriptedHarness({}, { id: 'retried-agent', command: agentNode });
      harness.hold(true);
      const info = await harness.manager.createThread({
        agent: { source: 'custom', id: 'retried-agent' },
        prompt: 'hello first',
      });
      const retry: { outcome?: Promise<Settled> } = {};
      await harness.manager.subscribe(info.threadId, 0, (frame) => {
        if (retry.outcome !== undefined || frame.op !== 'info' || frame.info.status !== 'error') {
          return;
        }
        symlinkSync(process.execPath, agentNode);
        retry.outcome = settle(harness.manager.retryThread(info.threadId));
      });
      const view = await observe(harness.manager, info.threadId);
      await waitWithinTestBudget(
        'the first launch to wait before spawning',
        () => harness.heldCount() === 1,
        WAIT,
      );
      unlinkSync(agentNode);
      harness.release(0);
      await waitWithinTestBudget(
        'the retry to wait before spawning',
        () => harness.heldCount() === 2,
        WAIT,
      );
      await quietPeriod();
      harness.hold(false);
      harness.release(1);

      expect(retry.outcome).toBeDefined();
      expect.soft(await retry.outcome).toMatchObject({ ok: true, info: { status: 'ready' } });
      await quietPeriod();

      expect.soft(firstMessagesHeldIn(view)).toEqual(['hello first']);
      expect.soft(userMessagesIn(view)).toEqual(['hello first']);
      expect.soft(view.events().some(({ event }) => event.kind === 'turn_started')).toBe(false);
      expect.soft(harness.received()).toEqual([]);
      const live = harness.liveAgents();
      expect(await promptTurn(harness.manager, info.threadId, view, 'hello')).toEqual({
        refused: null,
        stopReason: 'end_turn',
        servedBy: live[0]?.pid,
      });
    },
    45_000,
  );
});

describe.skipIf(process.platform === 'win32')(
  'a Pi bridge step of a launch that is no longer current',
  () => {
    test('a sign-in the retry superseded asks for no Pi bridge consent once its bridge probe returns', async () => {
      const harness = piHarness({ AUTH_MODE: '1' });
      const info = await harness.manager.createThread({ agent: { source: 'registry', id: PI } });
      const view = await observe(harness.manager, info.threadId);
      await waitWithinTestBudget(
        'the first launch to park on sign-in',
        () => harness.manager.getInfo(info.threadId)?.status === 'auth_required',
        WAIT,
      );
      harness.holdProbes(true);
      const signIn = settle(harness.manager.authenticateThread(info.threadId, 'login'));
      await waitWithinTestBudget(
        'the sign-in to probe the Pi bridge',
        () => harness.heldProbes() === 1,
        WAIT,
      );
      harness.holdProbes(false);
      expect(await settle(harness.manager.retryThread(info.threadId))).toMatchObject({
        ok: true,
        info: { status: 'ready' },
      });

      harness.releaseProbe(0, PI_BRIDGE_ABSENT);
      expect
        .soft(await signIn)
        .toEqual({ ok: false, error: 'the thread was restarted during the sign-in' });
      await anchorOrQuiet(
        'the superseded sign-in to touch the Pi bridge',
        () => piBridgeEventsIn(view).length > 0,
      );
      expect(piBridgeEventsIn(view)).toEqual([]);
    }, 45_000);

    test('a resume closed while its bridge probe is pending reports no Pi bridge status on the archived thread', async () => {
      const harness = piHarness();
      await harness.manager.init();
      const info = await harness.manager.createThread({ agent: { source: 'registry', id: PI } });
      const view = await observe(harness.manager, info.threadId);
      await waitWithinTestBudget(
        'the first launch to be ready',
        () => harness.manager.getInfo(info.threadId)?.status === 'ready',
        WAIT,
      );
      expect(await promptTurn(harness.manager, info.threadId, view, 'first turn')).toMatchObject({
        stopReason: 'end_turn',
      });
      await harness.manager.closeThread(info.threadId);
      harness.holdProbes(true);
      const resumed = settle(harness.manager.resumeThread(info.threadId));
      await waitWithinTestBudget(
        'the resume to probe the Pi bridge',
        () => harness.heldProbes() === 1,
        WAIT,
      );
      await harness.manager.closeThread(info.threadId);
      expect(harness.manager.getInfo(info.threadId)?.archived).toBe(true);

      harness.releaseProbe(0, PI_BRIDGE_FOREIGN);
      expect.soft(await resumed).toEqual({ ok: false, error: 'thread closed during resume' });
      await anchorOrQuiet(
        'the closed resume to touch the Pi bridge',
        () => piBridgeEventsIn(view).length > 0,
      );
      expect(piBridgeEventsIn(view)).toEqual([]);
    }, 45_000);
  },
);

describe('a first launch that stays current', () => {
  test.skipIf(process.platform === 'win32')(
    'a retry after the first launch has failed sends no initial prompt',
    async () => {
      const binDir = tmp();
      const agentNode = join(binDir, 'agent-node');
      symlinkSync(process.execPath, agentNode);
      const harness = scriptedHarness({}, { id: 'retried-agent', command: agentNode });
      harness.hold(true);
      const info = await harness.manager.createThread({
        agent: { source: 'custom', id: 'retried-agent' },
        prompt: 'hello first',
      });
      const view = await observe(harness.manager, info.threadId);
      await waitWithinTestBudget(
        'the first launch to wait before spawning',
        () => harness.heldCount() === 1,
        WAIT,
      );
      unlinkSync(agentNode);
      harness.hold(false);
      harness.release(0);
      await waitWithinTestBudget(
        'the first launch to fail',
        () => errorsIn(view.statuses()).length > 0,
        WAIT,
      );
      await quietPeriod();

      symlinkSync(process.execPath, agentNode);
      expect
        .soft(await settle(harness.manager.retryThread(info.threadId)))
        .toMatchObject({ ok: true, info: { status: 'ready' } });
      await quietPeriod();

      expect.soft(firstMessagesHeldIn(view)).toEqual(['hello first']);
      expect.soft(userMessagesIn(view)).toEqual(['hello first']);
      expect.soft(view.events().some(({ event }) => event.kind === 'turn_started')).toBe(false);
      expect.soft(harness.received()).toEqual([]);
      const live = harness.liveAgents();
      expect(await promptTurn(harness.manager, info.threadId, view, 'hello')).toEqual({
        refused: null,
        stopReason: 'end_turn',
        servedBy: live[0]?.pid,
      });
    },
    45_000,
  );
});

describe('a launch requested while the thread is closing', () => {
  test.skipIf(process.platform === 'win32')(
    'a retry requested while the thread is closing is refused and starts no agent',
    async () => {
      const binDir = tmp();
      const agentNode = join(binDir, 'agent-node');
      symlinkSync(process.execPath, agentNode);
      const harness = scriptedHarness({}, { id: 'retried-agent', command: agentNode });
      harness.hold(true);
      const info = await harness.manager.createThread({
        agent: { source: 'custom', id: 'retried-agent' },
      });
      const view = await observe(harness.manager, info.threadId);
      await waitWithinTestBudget(
        'the first launch to wait before spawning',
        () => harness.heldCount() === 1,
        WAIT,
      );
      unlinkSync(agentNode);
      harness.hold(false);
      harness.release(0);
      await waitWithinTestBudget(
        'the first launch to fail',
        () => errorsIn(view.statuses()).length > 0,
        WAIT,
      );
      await quietPeriod();

      harness.holdClose();
      const closing = harness.manager.closeThread(info.threadId);
      await waitWithinTestBudget('the close to clean up sessions', () => harness.closeHeld(), WAIT);
      symlinkSync(process.execPath, agentNode);
      const retried = await settle(harness.manager.retryThread(info.threadId));
      harness.releaseClose();
      await closing;
      await anchorOrQuiet(
        'an agent to start for the closed thread',
        () => harness.started().length > 0,
      );

      expect.soft(retried).toEqual({ ok: false, error: 'the thread is closing' });
      expect.soft(harness.manager.getInfo(info.threadId)?.archived).toBe(true);
      expect(harness.started()).toEqual([]);
    },
    45_000,
  );

  test.skipIf(process.platform === 'win32')(
    'a retry requested just before a close begins is refused when its agent lookup returns and starts no agent',
    async () => {
      const binDir = tmp();
      const agentNode = join(binDir, 'agent-node');
      symlinkSync(process.execPath, agentNode);
      const harness = scriptedHarness({}, { id: 'retried-agent', command: agentNode });
      harness.hold(true);
      const info = await harness.manager.createThread({
        agent: { source: 'custom', id: 'retried-agent' },
      });
      const view = await observe(harness.manager, info.threadId);
      await waitWithinTestBudget(
        'the first launch to wait before spawning',
        () => harness.heldCount() === 1,
        WAIT,
      );
      unlinkSync(agentNode);
      harness.hold(false);
      harness.release(0);
      await waitWithinTestBudget(
        'the first launch to fail',
        () => errorsIn(view.statuses()).length > 0,
        WAIT,
      );
      await quietPeriod();
      symlinkSync(process.execPath, agentNode);

      harness.holdClose();
      const retried = settle(harness.manager.retryThread(info.threadId));
      const closing = harness.manager.closeThread(info.threadId);
      await waitWithinTestBudget('the close to clean up sessions', () => harness.closeHeld(), WAIT);
      expect.soft(await retried).toEqual({ ok: false, error: 'the thread is closing' });
      harness.releaseClose();
      await closing;
      await anchorOrQuiet(
        'an agent to start for the closed thread',
        () => harness.started().length > 0,
      );

      expect.soft(harness.manager.getInfo(info.threadId)?.archived).toBe(true);
      expect(harness.started()).toEqual([]);
    },
    45_000,
  );

  test('a sign-in requested while the thread is closing is refused as closing, as a retry is', async () => {
    const harness = scriptedHarness({ AUTH_MODE: '1' });
    const info = await harness.manager.createThread({ agent: { source: 'custom', id: CODEX } });
    await waitWithinTestBudget(
      'the first launch to park on a sign-in',
      () => harness.manager.getInfo(info.threadId)?.status === 'auth_required',
      WAIT,
    );

    harness.holdClose();
    const closing = harness.manager.closeThread(info.threadId);
    await waitWithinTestBudget('the close to clean up sessions', () => harness.closeHeld(), WAIT);
    const signIn = await settle(harness.manager.authenticateThread(info.threadId, 'login'));
    const retried = await settle(harness.manager.retryThread(info.threadId));
    harness.releaseClose();
    await closing;

    expect.soft(signIn).toEqual({ ok: false, error: 'the thread is closing' });
    expect(retried).toEqual({ ok: false, error: 'the thread is closing' });
  }, 45_000);

  test('a resume requested while the thread is closing is refused and starts no agent', async () => {
    const harness = scriptedHarness({ FAKE_CAPS: 'resume' });
    await harness.manager.init();
    const info = await harness.manager.createThread({
      agent: { source: 'custom', id: CODEX },
      prompt: 'hello first',
    });
    const view = await observe(harness.manager, info.threadId);
    await waitWithinTestBudget(
      'the initial prompt turn to end',
      () => view.events().some(({ event }) => event.kind === 'turn_ended'),
      WAIT,
    );
    const first = harness.started();
    const resume: { outcome?: Promise<Settled> } = {};
    await harness.manager.subscribe(info.threadId, 0, (frame) => {
      if (resume.outcome !== undefined || frame.op !== 'info' || frame.info.archived !== true) {
        return;
      }
      resume.outcome = settle(harness.manager.resumeThread(info.threadId));
    });

    await harness.manager.closeThread(info.threadId);
    await anchorOrQuiet(
      'an agent to start for the closing thread',
      () => harness.started().length > first.length,
    );

    expect(resume.outcome).toBeDefined();
    expect.soft(await resume.outcome).toEqual({ ok: false, error: 'the thread is closing' });
    expect.soft(harness.manager.getInfo(info.threadId)?.archived).toBe(true);
    expect(harness.started()).toEqual(first);
  }, 45_000);
});
