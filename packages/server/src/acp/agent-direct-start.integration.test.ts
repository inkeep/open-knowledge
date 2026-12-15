import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { localDocExtensions } from '../local-doc-extensions.ts';
import { getLogger } from '../logger.ts';
import {
  ACP_FIXTURE_ENV_LOG_ENV,
  ACP_FIXTURE_INIT_GATE_ENV,
  ACP_FIXTURE_NPX_ONLY_VERSION,
  ACP_FIXTURE_PACKAGE,
  ACP_FIXTURE_REFUSE_INIT_ENV,
  ACP_FIXTURE_REFUSE_SESSION_ENV,
  ACP_FIXTURE_STARTS_ENV,
  ARGV_PROBE_PACKAGE,
  ARGV_PROBE_VERSION,
  withLocalAcquisitionRegistry,
} from './acquisition-contract.test-helper.ts';
import { resetAcquisitionCache } from './launch.ts';
import { npxEntries } from './npx-cache-entry.test-helper.ts';
import { npmCli, registryPackage, writeExecutable } from './package-acquisition.test-helper.ts';
import { AcpRegistry, type RegistryAgent } from './registry.ts';
import { AcpThreadManager, type AgentBrainCli } from './thread-manager.ts';

const log = getLogger('agent-direct-start-test');
const TEST_TIMEOUT_MS = 120_000;
const READY_WAIT = { timeout: 20_000 };
const managers: AcpThreadManager[] = [];
const dirs: string[] = [];

type OpenTimelineFields = {
  threadId?: string;
  agentStartRoute?: string;
  installedCommandFellBack?: true;
  steps: Record<string, number>;
};

type StartRecord = {
  refused?: true;
  npmCommand: string | null;
  loglevel: string | null;
  yes: string | null;
  firstPathEntry: string;
  args: string[];
};

afterEach(async () => {
  await Promise.allSettled(managers.splice(0).map((manager) => manager.destroy()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type HarnessOptions = {
  readonly warmAgentLaunches?: boolean;
  readonly localDir?: string;
  readonly path?: string;
  readonly otherCatalogAgents?: readonly RegistryAgent[];
  readonly agentCli?: AgentBrainCli;
};

function recordingNpmRuntime(home: string): {
  path: string;
  runs: () => string[][];
  refuseCacheLookups: (refuse: boolean) => void;
} {
  const dir = join(home, 'recording-npm-bin');
  const runLog = join(home, 'recording-npm-runs.jsonl');
  const refuseCacheLookup = join(home, 'recording-npm-refuse-cache-lookup');
  mkdirSync(dir, { recursive: true });
  for (const name of ['npx', 'npm'] as const) {
    writeExecutable(
      join(dir, name),
      `const fs = require('node:fs');
const args = process.argv.slice(2);
const refused = ${JSON.stringify(name)} === 'npm' && args.join(' ') === 'config get cache' && fs.existsSync(${JSON.stringify(refuseCacheLookup)});
fs.appendFileSync(${JSON.stringify(runLog)}, JSON.stringify([${JSON.stringify(name)}, ...args, ...(refused ? ['(refused)'] : [])]) + '\\n');
if (refused) {
  process.stderr.write('npm error the test refuses to report its cache\\n');
  process.exit(1);
}
const run = require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(npmCli(name))}, ...args], { stdio: 'inherit' });
process.exit(run.status ?? 1);`,
    );
  }
  return {
    path: `${dir}${delimiter}${process.env.PATH ?? ''}`,
    runs: () =>
      existsSync(runLog)
        ? readFileSync(runLog, 'utf8')
            .trim()
            .split('\n')
            .filter((line) => line !== '')
            .map((line) => JSON.parse(line) as string[])
        : [],
    refuseCacheLookups: (refuse) =>
      refuse ? writeFileSync(refuseCacheLookup, '') : rmSync(refuseCacheLookup, { force: true }),
  };
}

function chatHarness(home: string, version: string, options: HarnessOptions = {}) {
  const startsFile = join(home, 'fixture-starts.log');
  const envLog = join(home, 'fixture-env.log');
  const initGate = join(home, 'fixture-init-open');
  const refuseSession = join(home, 'fixture-refuse-session');
  const refuseInit = join(home, 'fixture-refuse-init');
  writeFileSync(initGate, '');
  const agent: RegistryAgent = {
    ...registryPackage(`${ACP_FIXTURE_PACKAGE}@${version}`, 'npx', {
      [ACP_FIXTURE_STARTS_ENV]: startsFile,
      [ACP_FIXTURE_ENV_LOG_ENV]: envLog,
      [ACP_FIXTURE_INIT_GATE_ENV]: initGate,
      [ACP_FIXTURE_REFUSE_SESSION_ENV]: refuseSession,
      [ACP_FIXTURE_REFUSE_INIT_ENV]: refuseInit,
      ...(options.path === undefined ? {} : { PATH: options.path }),
    }),
    version,
  };
  const localDir = options.localDir ?? mkdtempSync(join(tmpdir(), 'ok-agent-direct-start-'));
  if (options.localDir === undefined) dirs.push(localDir);
  const manager = new AcpThreadManager({
    attachmentSources: 'project',
    docExtensions: localDocExtensions,
    contentDir: home,
    localDir,
    projectSkillSourceDir: null,
    globalDir: null,
    registry: new AcpRegistry({
      localDir,
      log,
      ttlMs: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify({ agents: [agent, ...(options.otherCatalogAgents ?? [])] })),
    }),
    sessionManager: {
      getSession: async () => {
        throw new Error('the fixture agent never uses client fs');
      },
      closeAllForAgent: async () => {},
    } as unknown as AgentSessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    resolveLoginShellPath: async () => null,
    warmAgentLaunches: options.warmAgentLaunches === true,
    ...(options.agentCli === undefined ? {} : { agentCli: options.agentCli }),
    log,
  });
  managers.push(manager);
  const starts = (): StartRecord[] =>
    existsSync(envLog)
      ? readFileSync(envLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as StartRecord)
      : [];
  const info = vi.spyOn(log, 'info');
  onTestFinished(() => info.mockRestore());
  const timelines = (): OpenTimelineFields[] =>
    info.mock.calls.flatMap(([fields, message]) =>
      message === '[acp-threads] agent open timeline'
        ? [fields as unknown as OpenTimelineFields]
        : [],
    );
  const settle = async (threadId: string, status: string) => {
    await expect.poll(() => manager.getInfo(threadId)?.status, READY_WAIT).toBe(status);
  };
  return {
    manager,
    localDir,
    settle,
    open: async () => {
      const info = await manager.createThread({ agent: { source: 'registry', id: agent.id } });
      return info.threadId;
    },
    openReady: async () => {
      const info = await manager.createThread({ agent: { source: 'registry', id: agent.id } });
      await settle(info.threadId, 'ready');
      return info.threadId;
    },
    holdInitialize: () => rmSync(initGate),
    releaseInitialize: () => writeFileSync(initGate, ''),
    refuseSessions: (refuse: boolean) =>
      refuse ? writeFileSync(refuseSession, '') : rmSync(refuseSession, { force: true }),
    refuseInitialize: (refuse: boolean) =>
      refuse ? writeFileSync(refuseInit, '') : rmSync(refuseInit, { force: true }),
    starts,
    timelines,
    warmed: () =>
      info.mock.calls.some(([, message]) => message === '[acp-threads] agent launches warmed'),
    routes: () => starts().map((start) => (start.refused === true ? 'refused' : start.npmCommand)),
  };
}

describe.skipIf(process.platform === 'win32')('an installed npx agent', () => {
  test(
    "starts from its installed command with npx's log level, yes setting and command directory on PATH",
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const chats = chatHarness(home, '1.0.0');
        await chats.openReady();
        await chats.openReady();

        const [entry] = npxEntries(home);
        const direct = {
          npmCommand: null,
          loglevel: 'error',
          yes: '',
          firstPathEntry: join(String(entry), 'node_modules', '.bin'),
          args: ['--version'],
        };
        expect(chats.starts()).toEqual([direct, direct]);
        expect(chats.timelines()).toEqual([
          expect.objectContaining({
            agentStartRoute: 'installed-command',
            steps: expect.objectContaining({ npmCache: expect.any(Number) }),
          }),
          expect.objectContaining({
            agentStartRoute: 'installed-command',
            steps: expect.objectContaining({ npmCache: expect.any(Number) }),
          }),
        ]);
        expect(chats.timelines().some((timeline) => 'installedCommandFellBack' in timeline)).toBe(
          false,
        );
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a restarted host warms the agent it used before, so the first chat neither probes npx nor asks npm for its cache',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const npm = recordingNpmRuntime(home);
        const before = chatHarness(home, '1.0.0', { path: npm.path });
        await before.manager.init();
        before.manager.sendPrompt(await before.openReady(), 'hello');
        await before.manager.destroy();
        resetAcquisitionCache();
        const installedEntries = npxEntries(home).length;
        const runsBeforeRestart = npm.runs().length;

        const restarted = chatHarness(home, '1.0.0', {
          path: npm.path,
          localDir: before.localDir,
          warmAgentLaunches: true,
          otherCatalogAgents: [
            {
              ...registryPackage(`${ARGV_PROBE_PACKAGE}@${ARGV_PROBE_VERSION}`, 'npx', {
                PATH: `${npm.path}${delimiter}${join(home, 'never-used-bin')}`,
              }),
              id: 'never-used',
              name: 'Never used',
            },
          ],
        });
        await restarted.manager.init();
        await expect.poll(() => restarted.warmed(), READY_WAIT).toBe(true);
        const warmRuns = npm.runs().slice(runsBeforeRestart);
        const threadId = await restarted.openReady();
        const chatRuns = npm.runs().slice(runsBeforeRestart + warmRuns.length);

        expect(warmRuns.filter((run) => run.join(' ') === 'npx --version')).toHaveLength(1);
        expect(warmRuns).toContainEqual(['npm', 'config', 'get', 'cache']);
        expect(chatRuns).not.toContainEqual(['npx', '--version']);
        expect(chatRuns).not.toContainEqual(['npm', 'config', 'get', 'cache']);
        expect(npxEntries(home)).toHaveLength(installedEntries);
        expect(
          restarted.timelines().find((timeline) => timeline.threadId === threadId)?.agentStartRoute,
        ).toBe('installed-command');
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a restarted host whose npm cache lookup fails while warming still starts the first chat from its installed command',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const npm = recordingNpmRuntime(home);
        const before = chatHarness(home, '1.0.0', { path: npm.path });
        await before.manager.init();
        before.manager.sendPrompt(await before.openReady(), 'hello');
        await before.manager.destroy();
        resetAcquisitionCache();
        const runsBeforeRestart = npm.runs().length;

        npm.refuseCacheLookups(true);
        const restarted = chatHarness(home, '1.0.0', {
          path: npm.path,
          localDir: before.localDir,
          warmAgentLaunches: true,
        });
        await restarted.manager.init();
        await expect.poll(() => restarted.warmed(), READY_WAIT).toBe(true);
        const warmRuns = npm.runs().slice(runsBeforeRestart);
        expect(warmRuns).toContainEqual(['npm', 'config', 'get', 'cache', '(refused)']);

        npm.refuseCacheLookups(false);
        const threadId = await restarted.openReady();
        const chatRuns = npm.runs().slice(runsBeforeRestart + warmRuns.length);

        expect(chatRuns).toContainEqual(['npm', 'config', 'get', 'cache']);
        expect(
          restarted.timelines().find((timeline) => timeline.threadId === threadId)?.agentStartRoute,
        ).toBe('installed-command');
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'starts from its installed command when the user npmrc moves the npm cache',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const movedCache = join(home, 'moved-npm-cache');
        delete process.env.npm_config_cache;
        writeFileSync(join(home, '.npmrc'), `cache=${movedCache}\n`);
        const chats = chatHarness(home, '1.0.0');
        await chats.openReady();
        await chats.openReady();

        expect(chats.routes()).toEqual([null, null]);
        expect(chats.starts()[0]?.firstPathEntry.startsWith(join(movedCache, '_npx'))).toBe(true);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'prepares the host of a chat once when its command exits before answering and it starts again through npx',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        let sandboxMints = 0;
        const chats = chatHarness(home, ACP_FIXTURE_NPX_ONLY_VERSION, {
          agentCli: {
            binDir: join(home, 'agent-cli-bin'),
            pin: {},
            sandboxAccess: {
              wholeHosts: [],
              scopedHosts: async () => [],
              threadEnv: async () => {
                sandboxMints += 1;
                return {};
              },
            },
          },
        });

        await chats.openReady();

        expect(chats.routes()).toEqual(['refused', 'exec']);
        expect(sandboxMints).toBe(1);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'goes back to npx when its command exits before answering, until a retry',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const chats = chatHarness(home, ACP_FIXTURE_NPX_ONLY_VERSION);
        await chats.openReady();
        await chats.openReady();
        expect(chats.routes()).toEqual(['refused', 'exec', 'exec']);
        expect(
          chats.timelines().map(({ agentStartRoute, installedCommandFellBack }) => ({
            agentStartRoute,
            installedCommandFellBack,
          })),
        ).toEqual([
          { agentStartRoute: 'npx', installedCommandFellBack: true },
          { agentStartRoute: 'npx', installedCommandFellBack: undefined },
        ]);
        expect(chats.starts()[1]).toMatchObject({ loglevel: 'error', yes: '' });

        chats.refuseSessions(true);
        const failed = await chats.open();
        await chats.settle(failed, 'error');
        chats.refuseSessions(false);
        await chats.manager.retryThread(failed);
        await chats.settle(failed, 'ready');

        expect(chats.routes()).toEqual(['refused', 'exec', 'exec', 'exec', 'refused', 'exec']);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'keeps starting from its installed command after a chat is closed during its start',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const chats = chatHarness(home, '1.0.0');
        await chats.openReady();

        chats.holdInitialize();
        const closed = await chats.open();
        await expect.poll(() => chats.starts().length, READY_WAIT).toBe(2);
        await chats.manager.closeThread(closed);
        chats.releaseInitialize();
        await chats.openReady();

        expect(chats.routes()).toEqual([null, null, null]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'stays on its installed command when that command answers initialize with an error',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const chats = chatHarness(home, '1.0.0');
        chats.refuseInitialize(true);
        const failed = await chats.open();
        await chats.settle(failed, 'error');
        expect(chats.routes()).toEqual([null]);
        await expect.poll(() => chats.timelines().length, READY_WAIT).toBe(1);
        expect(chats.timelines().map((timeline) => timeline.installedCommandFellBack)).toEqual([
          undefined,
        ]);

        chats.refuseInitialize(false);
        await chats.openReady();

        expect(chats.routes()).toEqual([null, null]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'starts from its installed command after a retry once a cache lookup that threw can run',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const warn = vi.spyOn(log, 'warn');
        onTestFinished(() => warn.mockRestore());
        const chats = chatHarness(home, '1.0.0');
        await chats.openReady();
        const npxCwd = join(openKnowledgeUserHomeDir(), 'acp-npx-cwd');
        rmSync(npxCwd, { recursive: true });
        writeFileSync(npxCwd, '');
        resetAcquisitionCache();

        const failed = await chats.open();
        await chats.settle(failed, 'error');
        expect(warn.mock.calls.map(([, message]) => message)).toContain(
          '[acp-launch] could not find the npm cache; starting the agent through npx',
        );

        rmSync(npxCwd);
        await chats.manager.retryThread(failed);
        await chats.settle(failed, 'ready');

        expect(chats.routes()).toEqual([null, null]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'asks npm for its cache once while the answer keeps failing',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const shim = join(home, 'npm-shim');
        mkdirSync(shim);
        const configCalls = join(home, 'npm-config-calls.log');
        const node = process.execPath;
        writeFileSync(
          join(shim, 'npm'),
          `#!/bin/sh\nif [ "$1" = config ]; then printf 'config\\n' >> '${configCalls}'; echo 'npm error the shim refuses config' >&2; exit 1; fi\nexec '${node}' '${npmCli('npm')}' "$@"\n`,
          { mode: 0o755 },
        );
        writeFileSync(join(shim, 'npx'), `#!/bin/sh\nexec '${node}' '${npmCli('npx')}' "$@"\n`, {
          mode: 0o755,
        });
        process.env.PATH = `${shim}${delimiter}${process.env.PATH ?? ''}`;
        const lookups = () =>
          existsSync(configCalls) ? readFileSync(configCalls, 'utf8').trim().split('\n').length : 0;
        const chats = chatHarness(home, '1.0.0');

        await chats.openReady();
        const firstChatLookups = lookups();
        await chats.openReady();

        expect(chats.routes()).toEqual(['exec', 'exec']);
        expect(firstChatLookups).toBeGreaterThan(0);
        expect(lookups()).toBe(firstChatLookups);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'uses npx when the installed copy is not the pinned version',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const chats = chatHarness(home, '1.0.0');
        await chats.openReady();
        const [entry] = npxEntries(home);
        const manifest = join(String(entry), 'node_modules', ACP_FIXTURE_PACKAGE, 'package.json');
        writeFileSync(
          manifest,
          JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), version: '9.9.9' }),
        );

        resetAcquisitionCache();
        await chats.openReady();

        expect(chats.starts().at(-1)?.npmCommand).toBe('exec');
      });
    },
    TEST_TIMEOUT_MS,
  );
});
