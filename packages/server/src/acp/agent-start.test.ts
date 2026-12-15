import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, onTestFinished, test } from 'vitest';
import { getLogger } from '../logger.ts';
import { AgentSession, HandshakeTimeoutError } from './agent-session.ts';
import {
  type AcquisitionPolicy,
  AgentStart,
  type AgentStartRequest,
  type StagedBrainSkill,
  type StartingChat,
  type StartTicket,
} from './agent-start.ts';
import { AgentInstallStore } from './install-store.ts';
import { AgentLaunchError, type NpxCacheEntry, type ResolvedLaunch } from './launch.ts';
import type { PreparationTicket, PreparedLaunch } from './launch-preparation.ts';
import { OpenTimeline } from './open-timeline.ts';
import type { RegistryAgent } from './registry.ts';
import type { TerminalAuthBase } from './terminal-auth.ts';
import { AcpTerminalSet } from './terminals.ts';

const log = getLogger('agent-start-test');

const AGENT: RegistryAgent = {
  id: 'fixture-agent',
  name: 'Fixture agent',
  version: '1.0.0',
  distribution: { npx: { package: 'fixture-agent@1.0.0' } },
};

const INSTALLED_COMMAND = '/installed/bin/fixture-agent';

const ANSWERS = `
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method !== 'initialize') return;
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: message.id,
    result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } },
  }) + '\\n');
});
`;

const NEVER_ANSWERS = 'process.stdin.resume();';

function exitsWith(stderr: string): string {
  return `process.stderr.write(${JSON.stringify(stderr)}, () => process.exit(1));`;
}

function staleEntryStderr(entry: string): string {
  return `npm error code ENOENT\nnpm error syscall open\nnpm error path ${join(entry, 'package.json')}\nnpm error enoent ENOENT: no such file or directory\n`;
}

const REFUSED_INSTALL_STDERR =
  'npm error npx canceled due to missing packages and no YES option: ["fixture-agent@1.0.0"]\n';

interface Chat extends StartingChat<StartTicket> {
  info: ThreadInfo;
  unclaimed: boolean;
  closed: boolean;
  launchTicket: StartTicket | null;
  terminalAuthBase: TerminalAuthBase | null;
  projectSkill: StagedBrainSkill | null;
}

function npxLaunch({ installed = true }: { readonly installed?: boolean } = {}): ResolvedLaunch {
  const launch: ResolvedLaunch = {
    kind: 'npx',
    cmd: 'npx',
    args: ['--yes', 'fixture-agent@1.0.0'],
    env: {},
    pathFromOverlay: false,
  };
  return installed
    ? { ...launch, directStart: { bin: INSTALLED_COMMAND, binDir: '/installed/bin', args: [] } }
    : launch;
}

type Resolution = (preparation: PreparationTicket) => Promise<ResolvedLaunch | null>;

function startHost({
  resolutions = [],
  programs,
}: {
  readonly resolutions?: readonly Resolution[];
  readonly programs: (cmd: string, attempt: number) => string;
}) {
  const home = mkdtempSync(join(tmpdir(), 'ok-agent-start-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const installs = new AgentInstallStore({ dir: join(home, 'installs') });
  const started: string[] = [];
  const preparations: PreparationTicket[] = [];
  const sessions: AgentSession[] = [];
  onTestFinished(async () => {
    await Promise.all(
      sessions.map((session) =>
        session.stop({ graceMs: 1_000, terminalCleanup: 'awaited', onTerminalCleanupFailure() {} }),
      ),
    );
  });
  const pending = [...resolutions];
  const prepared: PreparedLaunch = {
    agent: async () => ({
      info: { id: AGENT.id, name: AGENT.name, source: 'registry', version: AGENT.version },
      custom: null,
      manifest: AGENT,
    }),
    registryEntry: async () => AGENT,
    cloudMcp: () => null,
    launch: async (preparation) => {
      preparations.push(preparation);
      const next = pending.shift();
      return next === undefined ? npxLaunch() : next(preparation);
    },
  };
  const agentStart = new AgentStart<Chat, StartTicket>({
    installs,
    log,
    capabilities: () => ({}),
    initializeRequest: { protocolVersion: 1, clientCapabilities: {} },
    chats: {
      prepareHost: () => ({
        projectSkill: Promise.resolve(null),
        forSpawn: async () =>
          [null, { cloudMcp: null, agentCli: undefined, sandboxEnv: {} }, null] as const,
      }),
      bindLaunch: (chat, launch, _access, loginShellPath) => ({
        launch,
        terminals: new AcpTerminalSet({
          defaultCwd: chat.cwd,
          emit: () => {},
          log,
          loginShellPath,
          cli: null,
        }),
      }),
      sessionInputs: () => ({ harnessMcp: null, meta: Promise.resolve({}) }),
      spawn: (_chat, launch, terminals) => {
        started.push(launch.cmd);
        const child = spawn(process.execPath, ['-e', programs(launch.cmd, started.length)], {
          stdio: 'pipe',
        });
        const session = new AgentSession(child, terminals, {
          diagnosticLine() {},
          stderrChunk() {},
          spawnError() {},
          exited() {},
        });
        sessions.push(session);
        session.connect({
          requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
          files: null,
          sessionUpdate() {},
          activity() {},
          connectionClosed() {},
        });
        return session;
      },
      transition() {},
      emitInfo() {},
      requestBinaryConsent: async () => 'declined',
      provideRuntime: async () => null,
      discardFailedLaunch: async () => {
        await sessions.at(-1)?.stop({
          graceMs: 1_000,
          terminalCleanup: 'awaited',
          onTerminalCleanupFailure() {},
        });
      },
      abandonTimedOutLaunch: (chat) => {
        chat.launchTicket = null;
      },
    },
  });

  const chatFor = (threadId: string): { chat: Chat; ticket: StartTicket } => {
    const ticket: StartTicket = {
      openTimeline: new OpenTimeline(() => performance.now()),
      prepared,
      replyBy: null,
    };
    const chat: Chat = {
      info: {
        threadId,
        agent: { id: AGENT.id, name: AGENT.name, source: 'registry', version: AGENT.version },
        title: '',
        status: 'spawning',
        createdAt: 0,
        lastActivityAt: 0,
        lastSeq: 0,
      },
      unclaimed: false,
      agentRef: { source: 'registry', id: AGENT.id },
      cwd: home,
      closed: false,
      launchTicket: ticket,
      terminalAuthBase: null,
      projectSkill: null,
    };
    return { chat, ticket };
  };

  const start = (
    threadId: string,
    {
      acquisition = 'reuse',
      recheckInterpreter = false,
      initializeDeadline = null,
    }: {
      readonly acquisition?: AcquisitionPolicy;
      readonly recheckInterpreter?: boolean;
      readonly initializeDeadline?: AgentStartRequest['initializeDeadline'];
    } = {},
  ) => {
    const { chat, ticket } = chatFor(threadId);
    return {
      chat,
      started: agentStart.start(chat, ticket, {
        consentBudgetMs: 1_000,
        acquisition,
        initializeDeadline,
        recheckInterpreter,
      }),
    };
  };

  const npxEntry = (): NpxCacheEntry => {
    const entry = join(home, 'npm-cache', '_npx', '0123456789abcdef');
    mkdirSync(entry, { recursive: true });
    return entry as NpxCacheEntry;
  };

  return { home, installs, started, preparations, start, npxEntry };
}

const skipOnWindows = process.platform === 'win32';

describe.skipIf(skipOnWindows)('AgentStart.start', () => {
  test('returns the initialized agent started through its installed command', async () => {
    const host = startHost({ programs: () => ANSWERS });

    const { chat, started } = host.start('chat-1');
    const agent = await started;

    expect(agent?.init.agentCapabilities?.promptCapabilities).toEqual({ image: true });
    expect(chat.info.promptCapabilities).toEqual({ image: true });
    expect(host.started).toEqual([INSTALLED_COMMAND]);
  });

  test('starts through npx when the installed command exits before it answers, and later starts of that command skip it until a retry', async () => {
    const host = startHost({
      programs: (cmd) => (cmd === INSTALLED_COMMAND ? exitsWith('broken install\n') : ANSWERS),
    });

    expect(await host.start('chat-1').started).not.toBeNull();
    expect(host.started).toEqual([INSTALLED_COMMAND, 'npx']);

    expect(await host.start('chat-2').started).not.toBeNull();
    expect(host.started).toEqual([INSTALLED_COMMAND, 'npx', 'npx']);

    expect(await host.start('chat-2', { acquisition: 'reacquire' }).started).not.toBeNull();
    expect(host.started).toEqual([INSTALLED_COMMAND, 'npx', 'npx', INSTALLED_COMMAND, 'npx']);
  });

  test('clears a stale npx cache entry named at initialize and starts once more with a fresh install', async () => {
    let entry = '';
    const host = startHost({
      resolutions: [async () => npxLaunch({ installed: false })],
      programs: (_cmd, attempt) => (attempt === 1 ? exitsWith(staleEntryStderr(entry)) : ANSWERS),
    });
    entry = host.npxEntry();
    host.installs.learn(AGENT, { state: 'current' });

    expect(await host.start('chat-1').started).not.toBeNull();

    expect(host.started).toEqual(['npx', INSTALLED_COMMAND]);
    expect(existsSync(entry)).toBe(false);
    expect(host.installs.known(AGENT)).toEqual({ state: 'unknown' });
    expect(host.preparations.map((p) => p.acquisition.reacquire)).toEqual([false, true]);
  });

  test('starts once more with a fresh install when npx refuses to install a missing package', async () => {
    const host = startHost({
      resolutions: [async () => npxLaunch({ installed: false })],
      programs: (_cmd, attempt) => (attempt === 1 ? exitsWith(REFUSED_INSTALL_STDERR) : ANSWERS),
    });
    host.installs.learn(AGENT, { state: 'current' });

    expect(await host.start('chat-1').started).not.toBeNull();

    expect(host.started).toEqual(['npx', INSTALLED_COMMAND]);
    expect(host.installs.known(AGENT)).toEqual({ state: 'unknown' });
    expect(host.preparations.map((p) => p.acquisition.reacquire)).toEqual([false, true]);
  });

  test('recovers from npx refusing an install only once', async () => {
    const host = startHost({
      resolutions: [
        async () => npxLaunch({ installed: false }),
        async () => npxLaunch({ installed: false }),
      ],
      programs: () => exitsWith(REFUSED_INSTALL_STDERR),
    });

    await expect(host.start('chat-1').started).rejects.toThrow();
    expect(host.started).toEqual(['npx', 'npx']);
  });

  test('clears a stale npx cache entry the launch resolution names and resolves again with a fresh install', async () => {
    let entry = '' as NpxCacheEntry;
    const host = startHost({
      resolutions: [
        async () => {
          throw new AgentLaunchError('install-failed', 'npx cache entry is stale', {
            installReason: 'download-failed',
            npxCacheEntry: entry,
          });
        },
      ],
      programs: () => ANSWERS,
    });
    entry = host.npxEntry();

    expect(await host.start('chat-1').started).not.toBeNull();

    expect(existsSync(entry)).toBe(false);
    expect(host.preparations.map((p) => p.acquisition.reacquire)).toEqual([false, true]);
  });

  test('resolves again as a claimed chat when its early start is claimed while it found nothing installed', async () => {
    let chat: Chat | undefined;
    const host = startHost({
      resolutions: [
        async () => {
          if (chat !== undefined) chat.unclaimed = false;
          return null;
        },
      ],
      programs: () => ANSWERS,
    });
    const run = host.start('chat-1');
    chat = run.chat;
    chat.unclaimed = true;

    expect(await run.started).not.toBeNull();

    expect(host.preparations.map((p) => p.acquisition.installedOnly === true)).toEqual([
      true,
      false,
    ]);
  });

  test('ends a launch that another start replaced, before it starts a process', async () => {
    let chat: Chat | undefined;
    const host = startHost({
      resolutions: [
        async () => {
          if (chat !== undefined) chat.launchTicket = null;
          return npxLaunch();
        },
      ],
      programs: () => ANSWERS,
    });
    const run = host.start('chat-1');
    chat = run.chat;

    expect(await run.started).toBeNull();
    expect(host.started).toEqual([]);
  });

  test('shares one record of rechecked interpreters across the attempts of a retry, and gives other starts none', async () => {
    const host = startHost({
      programs: (cmd) => (cmd === INSTALLED_COMMAND ? exitsWith('broken install\n') : ANSWERS),
    });

    await host.start('chat-1', { acquisition: 'reacquire', recheckInterpreter: true }).started;
    await host.start('chat-2').started;

    const [first, relaunch, other] = host.preparations.map((p) => p.recheckedInterpreters);
    expect(first).toBeInstanceOf(Set);
    expect(relaunch).toBe(first);
    expect(other).toBeUndefined();
  });

  test('fails initialize at the deadline it is given', async () => {
    const host = startHost({ programs: () => NEVER_ANSWERS });

    const { started } = host.start('chat-1', {
      initializeDeadline: { remainingMs: () => 50, onTimeout: () => new HandshakeTimeoutError(50) },
    });

    await expect(started).rejects.toThrow(/^initialize failed: /);
  });
});
