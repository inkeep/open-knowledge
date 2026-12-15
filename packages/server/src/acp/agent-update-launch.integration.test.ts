import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadEvent, ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import * as tracedFs from '../fs-traced.ts';
import { localDocExtensions } from '../local-doc-extensions.ts';
import { getLogger } from '../logger.ts';
import { waitWithinTestBudget } from '../wait-within-test-budget.test-helper.ts';
import {
  ACP_FIXTURE_PACKAGE,
  ACP_FIXTURE_STARTS_ENV,
  withLocalAcquisitionRegistry,
} from './acquisition-contract.test-helper.ts';
import { agentUpdatesSettled } from './install-store.ts';
import { resetAcquisitionCache } from './launch.ts';
import { native, registryPackage } from './package-acquisition.test-helper.ts';
import { AcpRegistry, type RegistryAgent } from './registry.ts';
import { AcpThreadManager } from './thread-manager.ts';

import {
  missingClaudeRuntime,
  withWindowsClaudeCache,
} from './windows-claude-cache.test-helper.ts';

const log = getLogger('agent-update-launch-test');
const TEST_TIMEOUT_MS = 120_000;
const READY_WAIT = { timeout: 20_000 };
const HELD_TARBALL = { npmFetchTimeoutMs: TEST_TIMEOUT_MS };
const managers: AcpThreadManager[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(managers.splice(0).map((manager) => manager.destroy()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-agent-update-'));
  dirs.push(dir);
  return dir;
}

async function updatesSettled(): Promise<void> {
  let settled = false;
  void agentUpdatesSettled().then(() => {
    settled = true;
  });
  await waitWithinTestBudget('the background agent update to settle', () => settled, {
    timeoutMs: READY_WAIT.timeout,
  });
}

function chatHarness(
  home: string,
  options: { warmAgentLaunches?: boolean; localDir?: string; registry?: AcpRegistry } = {},
) {
  const startsFile = join(home, 'fixture-starts.log');
  const pinned = (version: string, env: Record<string, string> = {}): RegistryAgent => ({
    ...registryPackage(`${ACP_FIXTURE_PACKAGE}@${version}`, 'npx', {
      [ACP_FIXTURE_STARTS_ENV]: startsFile,
      ...env,
    }),
    version,
  });
  let agent = pinned('1.0.0');
  const localDir = options.localDir ?? tmp();
  const registry =
    options.registry ??
    new AcpRegistry({
      localDir,
      log,
      ttlMs: 0,
      fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
    });
  const manager = new AcpThreadManager({
    attachmentSources: 'project',
    docExtensions: localDocExtensions,
    contentDir: home,
    localDir,
    projectSkillSourceDir: null,
    globalDir: null,
    registry,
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
    log,
  });
  managers.push(manager);
  const open = async (owner?: object) => {
    const statuses: ThreadStatus[] = [];
    const info = await manager.createThread({ agent: { source: 'registry', id: agent.id } }, owner);
    await manager.subscribe(info.threadId, 0, (frame) => {
      const events =
        frame.op === 'event' ? [frame.event] : frame.op === 'events' ? frame.events : [];
      for (const event of events) if (event.kind === 'status') statuses.push(event.status);
    });
    return { threadId: info.threadId, statuses };
  };
  const openReady = async (owner?: object) => {
    const chat = await open(owner);
    await expect.poll(() => manager.getInfo(chat.threadId)?.status, READY_WAIT).toBe('ready');
    return chat;
  };
  return {
    manager,
    registry,
    localDir,
    open,
    openReady,
    pin: (version: string, env?: Record<string, string>) => {
      agent = pinned(version, env);
    },
    versionOf: (threadId: string) => manager.getInfo(threadId)?.agent.version,
    registryAgentId: () => agent.id,
    starts: () => readFileSync(startsFile, 'utf8').trim().split('\n'),
  };
}

describe('a restarted host that warms agent launches', () => {
  test(
    'installs a newer catalog release of an installed agent before its first chat opens',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const before = chatHarness(home);
        await before.manager.init();
        before.manager.sendPrompt((await before.openReady()).threadId, 'hello');
        await before.manager.destroy();
        resetAcquisitionCache();

        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const restarted = chatHarness(home, { warmAgentLaunches: true, localDir: before.localDir });
        restarted.pin('1.1.0');
        await restarted.manager.init();
        await expect
          .poll(
            () =>
              info.mock.calls.some(
                ([, message]) => message === '[acp-threads] agent launches warmed',
              ),
            READY_WAIT,
          )
          .toBe(true);
        await updatesSettled();

        const chat = await restarted.openReady();
        expect(restarted.versionOf(chat.threadId)).toBe('1.1.0');
      });
    },
    TEST_TIMEOUT_MS,
  );
});

function logged(info: { mock: { calls: unknown[][] } }, message: string): number {
  return info.mock.calls.filter(([, logged]) => logged === message).length;
}

describe('a catalog refresh that sees a new version of an agent in use', () => {
  test(
    'installs it in the background, and the next chat starts on it without installing',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home, { warmAgentLaunches: true });
        await chats.manager.init();
        await chats.openReady();
        expect(chats.starts()).toEqual(['1.0.0']);

        chats.pin('1.1.0');
        await chats.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(1);
        await agentUpdatesSettled();
        expect(logged(info, '[acp-launch] agent update installed in the background')).toBe(1);

        const after = await chats.openReady();
        expect(chats.versionOf(after.threadId)).toBe('1.1.0');
        expect(after.statuses).not.toContain('installing');
        expect(chats.starts()).toEqual(['1.0.0', '1.1.0']);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a chat opened while that update runs starts on the installed version',
    async () => {
      await withLocalAcquisitionRegistry(async (home, registry) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home, { warmAgentLaunches: true });
        await chats.manager.init();
        await chats.openReady();

        const releaseInstall = registry.holdTarball(ACP_FIXTURE_PACKAGE, '1.1.0');
        chats.pin('1.1.0');
        await chats.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(1);

        const during = await chats.openReady();
        expect(chats.versionOf(during.threadId)).toBe('1.0.0');
        expect(during.statuses).not.toContain('installing');

        releaseInstall();
        await updatesSettled();
        const after = await chats.openReady();
        expect(chats.versionOf(after.threadId)).toBe('1.1.0');
        expect(chats.starts()).toEqual(['1.0.0', '1.0.0', '1.1.0']);
        expect(logged(info, '[acp-launch] updating agent in the background')).toBe(1);
      }, HELD_TARBALL);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('a catalog refresh for an agent whose installed copy is gone', () => {
  test(
    'downloads nothing in the background',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home, { warmAgentLaunches: true });
        await chats.manager.init();
        await chats.openReady();
        rmSync(
          join(
            home,
            'npm-cache',
            '_npx',
            createHash('sha512').update(`${ACP_FIXTURE_PACKAGE}@1.0.0`).digest('hex').slice(0, 16),
          ),
          { recursive: true, force: true },
        );
        const warmed = logged(info, '[acp-threads] agent launches warmed');

        chats.pin('1.1.0');
        await chats.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-threads] agent launches warmed'), READY_WAIT)
          .toBe(warmed + 1);

        expect(logged(info, '[acp-launch] updating agent in the background')).toBe(0);
      });
    },
    TEST_TIMEOUT_MS,
  );
});

describe('two brains that share a running update', () => {
  test(
    'start the new version early once that update installs',
    async () => {
      await withLocalAcquisitionRegistry(async (home, registry) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const first = chatHarness(home, { warmAgentLaunches: true });
        const second = chatHarness(home, { warmAgentLaunches: true, registry: first.registry });
        await first.manager.init();
        await second.manager.init();
        await first.openReady();
        await second.openReady();
        const warmed = logged(info, '[acp-threads] agent launches warmed');

        const releaseInstall = registry.holdTarball(ACP_FIXTURE_PACKAGE, '1.1.0');
        first.pin('1.1.0');
        await first.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-threads] agent launches warmed'), READY_WAIT)
          .toBe(warmed + 2);
        expect(logged(info, '[acp-launch] updating agent in the background')).toBe(1);
        releaseInstall();
        await updatesSettled();

        for (const brain of [first, second]) {
          brain.manager.startOnIntent(
            { agent: { source: 'registry', id: brain.registryAgentId() } },
            {},
          );
        }
        await expect
          .poll(() => second.starts(), READY_WAIT)
          .toEqual(['1.0.0', '1.0.0', '1.1.0', '1.1.0']);
      }, HELD_TARBALL);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('a background update whose install record cannot be written', () => {
  test(
    'is tried again after the retry wait, and the next chat starts on the new version',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const info = vi.spyOn(log, 'info');
        const warn = vi.spyOn(log, 'warn');
        onTestFinished(() => {
          info.mockRestore();
          warn.mockRestore();
        });
        const chats = chatHarness(home, { warmAgentLaunches: true });
        await chats.manager.init();
        await chats.openReady();
        const exactRecord = join(openKnowledgeUserHomeDir(), 'acp-agents', 'npx-installed.json');
        rmSync(exactRecord);
        mkdirSync(join(exactRecord, 'blocked'), { recursive: true });

        const warmed = logged(info, '[acp-threads] agent launches warmed');
        chats.pin('1.1.0');
        await chats.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(1);
        await agentUpdatesSettled();
        await expect
          .poll(() => logged(info, '[acp-threads] agent launches warmed'), READY_WAIT)
          .toBe(warmed + 1);
        expect(
          logged(
            warn,
            '[acp-launch] background agent update installed but could not be recorded; chats keep starting on the recorded version',
          ),
        ).toBe(1);

        rmSync(exactRecord, { recursive: true });
        const now = Date.now.bind(Date);
        const later = vi.spyOn(Date, 'now').mockImplementation(() => now() + 11 * 60_000);
        onTestFinished(() => later.mockRestore());
        chats.manager.startOnIntent(
          { agent: { source: 'registry', id: chats.registryAgentId() } },
          {},
        );
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(2);
        await agentUpdatesSettled();

        const after = await chats.openReady();
        expect(chats.versionOf(after.threadId)).toBe('1.1.0');
        expect(after.statuses).not.toContain('installing');
      });
    },
    TEST_TIMEOUT_MS,
  );
});

describe('a recorded launch of an older pin', () => {
  test(
    'keeps the newer installed version as the fallback for the next catalog version',
    async () => {
      await withLocalAcquisitionRegistry(async (home, registry) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home, { warmAgentLaunches: true });
        await chats.manager.init();
        await chats.openReady();

        chats.pin('1.1.0');
        await chats.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(1);
        await agentUpdatesSettled();

        chats.pin('1.0.0');
        const older = await chats.openReady();
        expect(chats.versionOf(older.threadId)).toBe('1.0.0');

        registry.holdTarball(ACP_FIXTURE_PACKAGE, '2.0.0');
        chats.pin('2.0.0');
        const next = await chats.openReady();
        expect(chats.versionOf(next.threadId)).toBe('1.1.0');
      }, HELD_TARBALL);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('the fallback record after a pin install', () => {
  test(
    'a lower pin installed in the foreground keeps the higher installed release as the fallback',
    async () => {
      await withLocalAcquisitionRegistry(async (home, registry) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home, { warmAgentLaunches: true });
        await chats.manager.init();
        await chats.openReady();
        chats.pin('1.1.0');
        await chats.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(1);
        await agentUpdatesSettled();
        rmSync(join(openKnowledgeUserHomeDir(), 'acp-agents', 'npx-installed.json'));
        resetAcquisitionCache();

        chats.pin('1.0.0');
        const lower = await chats.openReady();
        expect(chats.versionOf(lower.threadId)).toBe('1.0.0');
        expect(lower.statuses).toContain('installing');

        registry.holdTarball(ACP_FIXTURE_PACKAGE, '2.0.0');
        chats.pin('2.0.0');
        const next = await chats.openReady();
        expect(chats.versionOf(next.threadId)).toBe('1.1.0');
      }, HELD_TARBALL);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a tightened release-date policy lowers the fallback to the release it allows',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home, { warmAgentLaunches: true });
        await chats.manager.init();
        await chats.openReady();
        chats.pin('1.1.0');
        await chats.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(1);
        await agentUpdatesSettled();
        expect(logged(info, '[acp-launch] agent update installed in the background')).toBe(1);

        writeFileSync(join(home, '.npmrc'), 'before=2018-02-15T00:00:00Z\n');
        resetAcquisitionCache();
        chats.pin('2.0.0');
        await chats.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(2);
        await agentUpdatesSettled();

        const next = await chats.openReady();
        expect(chats.versionOf(next.threadId)).toBe('1.0.0');
      });
    },
    TEST_TIMEOUT_MS,
  );
});

describe('an early agent of the old version', () => {
  test(
    'is not adopted by a chat sent after the new version installed',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home, { warmAgentLaunches: true });
        await chats.manager.init();
        await chats.openReady();

        const composer = {};
        chats.manager.startOnIntent(
          { agent: { source: 'registry', id: chats.registryAgentId() } },
          composer,
        );
        await expect.poll(() => chats.starts(), READY_WAIT).toEqual(['1.0.0', '1.0.0']);

        chats.pin('1.1.0');
        await chats.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(1);
        await updatesSettled();

        const sent = await chats.openReady(composer);
        expect(chats.versionOf(sent.threadId)).toBe('1.1.0');
        expect(chats.starts()).toEqual(['1.0.0', '1.0.0', '1.1.0']);
      });
    },
    TEST_TIMEOUT_MS,
  );
});

describe('a focus on an agent in use', () => {
  test(
    'reads the catalog and installs a new version in the background',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home, { warmAgentLaunches: true });
        await chats.manager.init();
        const first = await chats.openReady();
        const agent = chats.manager.getInfo(first.threadId)?.agent;
        if (agent === undefined) throw new Error('expected the first chat');

        chats.pin('1.1.0');
        const composer = {};
        chats.manager.startOnIntent({ agent: { source: 'registry', id: agent.id } }, composer);
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(1);
        await agentUpdatesSettled();
        expect(logged(info, '[acp-launch] agent update installed in the background')).toBe(1);
        chats.manager.withdrawIntent(composer, 'withdrawn');

        const after = await chats.openReady();
        expect(chats.versionOf(after.threadId)).toBe('1.1.0');
        expect(after.statuses).not.toContain('installing');
      });
    },
    TEST_TIMEOUT_MS,
  );
});

describe('a focus on an agent whose update was held back', () => {
  test(
    'installs the same catalog version once the hold no longer applies',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home, { warmAgentLaunches: true });
        await chats.manager.init();
        await chats.openReady();

        writeFileSync(join(home, '.npmrc'), 'before=2018-04-01T00:00:00Z\n');
        const warmed = logged(info, '[acp-threads] agent launches warmed');
        chats.pin('2.0.0');
        await chats.registry.getCatalog();
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(1);
        await agentUpdatesSettled();
        await expect
          .poll(() => logged(info, '[acp-threads] agent launches warmed'), READY_WAIT)
          .toBe(warmed + 1);

        writeFileSync(join(home, '.npmrc'), '');
        const now = Date.now.bind(Date);
        const anHourLater = vi.spyOn(Date, 'now').mockImplementation(() => now() + 61 * 60_000);
        onTestFinished(() => anHourLater.mockRestore());
        chats.manager.startOnIntent(
          { agent: { source: 'registry', id: chats.registryAgentId() } },
          {},
        );
        await expect
          .poll(() => logged(info, '[acp-launch] updating agent in the background'), READY_WAIT)
          .toBe(2);
        await agentUpdatesSettled();

        const after = await chats.openReady();
        expect(chats.versionOf(after.threadId)).toBe('2.0.0');
        expect(after.statuses).not.toContain('installing');
      });
    },
    TEST_TIMEOUT_MS,
  );
});

describe('the open timeline', () => {
  test(
    'logs a failed open, a retry and a failed resume as what they are',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home);
        const timelines = () =>
          info.mock.calls.flatMap(([fields, message]) =>
            message === '[acp-threads] agent open timeline'
              ? [fields as unknown as { openKind: string; status: string }]
              : [],
          );

        chats.pin('1.5.0');
        const opened = await chats.open();
        await expect
          .poll(() => chats.manager.getInfo(opened.threadId)?.status, READY_WAIT)
          .toBe('error');
        await expect.poll(() => timelines().length, READY_WAIT).toBe(1);

        chats.pin('1.0.0');
        await chats.manager.retryThread(opened.threadId);
        await expect.poll(() => timelines().length, READY_WAIT).toBe(2);

        chats.manager.sendPrompt(opened.threadId, 'keep this chat');
        await expect
          .poll(() => chats.manager.getInfo(opened.threadId)?.status, READY_WAIT)
          .toBe('ready');
        await chats.manager.closeThread(opened.threadId);
        await expect(chats.manager.resumeThread(opened.threadId)).rejects.toMatchObject({
          code: 'resume-unsupported',
        });

        expect(timelines().map(({ openKind, status }) => [openKind, status])).toEqual([
          ['new', 'error'],
          ['retry', 'ready'],
          ['resume', 'exited'],
        ]);
      });
    },
    TEST_TIMEOUT_MS,
  );
});

describe('the first chat after a new agent version', () => {
  test(
    'starts on the installed version while the new one installs, and the next chat uses it',
    async () => {
      await withLocalAcquisitionRegistry(async (home, registry) => {
        const chats = chatHarness(home);
        await chats.openReady();
        expect(chats.starts()).toEqual(['1.0.0']);

        resetAcquisitionCache();
        chats.pin('1.1.0');
        const releaseInstall = registry.holdTarball(ACP_FIXTURE_PACKAGE, '1.1.0');
        const during = await chats.openReady();
        expect(chats.starts()).toEqual(['1.0.0', '1.0.0']);
        expect(chats.versionOf(during.threadId)).toBe('1.0.0');
        expect(during.statuses).not.toContain('installing');

        releaseInstall();
        await updatesSettled();
        const after = await chats.openReady();
        expect(chats.starts()).toEqual(['1.0.0', '1.0.0', '1.1.0']);
        expect(chats.versionOf(after.threadId)).toBe('1.1.0');
        expect(after.statuses).not.toContain('installing');
      }, HELD_TARBALL);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'under a release-date policy, later chats settle on the newest allowed release',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const info = vi.spyOn(log, 'info');
        onTestFinished(() => info.mockRestore());
        const chats = chatHarness(home);
        await chats.openReady();

        writeFileSync(join(home, '.npmrc'), 'before=2018-04-01T00:00:00Z\n');
        resetAcquisitionCache();
        chats.pin('2.0.0');
        await chats.openReady();
        await updatesSettled();

        const allowed = await chats.openReady();
        const stillAllowed = await chats.openReady();
        await updatesSettled();

        expect(chats.starts()).toEqual(['1.0.0', '1.0.0', '1.1.0', '1.1.0']);
        expect(chats.versionOf(allowed.threadId)).toBe('1.1.0');
        expect(chats.versionOf(stillAllowed.threadId)).toBe('1.1.0');
        expect(allowed.statuses).not.toContain('installing');
        expect(
          info.mock.calls.filter(
            ([, message]) => message === '[acp-launch] updating agent in the background',
          ),
        ).toHaveLength(1);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'the next chat repairs a damaged npx entry that stopped the background update',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const chats = chatHarness(home);
        await chats.openReady();

        const spec = `${ACP_FIXTURE_PACKAGE}@1.1.0`;
        const seeded = await native('npx', ['--yes', `--package=${spec}`, '--call=exit 0']);
        expect(seeded.code, seeded.stderr).toBe(0);
        const entry = join(
          home,
          'npm-cache',
          '_npx',
          createHash('sha512').update(spec).digest('hex').slice(0, 16),
        );
        rmSync(join(entry, 'package.json'));
        rmSync(join(home, 'npm-cache', '_cacache'), { recursive: true, force: true });

        resetAcquisitionCache();
        chats.pin('1.1.0');
        await chats.openReady();
        await updatesSettled();
        const repaired = await chats.openReady();

        expect(repaired.statuses).toContain('installing');
        expect(chats.starts()).toEqual(['1.0.0', '1.0.0', '1.1.0']);
        expect(chats.versionOf(repaired.threadId)).toBe('1.1.0');
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a machine installed before the last-installed record gains it from its next chat',
    async () => {
      await withLocalAcquisitionRegistry(async (home, registry) => {
        const chats = chatHarness(home);
        await chats.openReady();
        rmSync(join(openKnowledgeUserHomeDir(), 'acp-agents', 'npx-last-installed.json'));

        resetAcquisitionCache();
        await chats.openReady();

        resetAcquisitionCache();
        chats.pin('1.1.0');
        const releaseInstall = registry.holdTarball(ACP_FIXTURE_PACKAGE, '1.1.0');
        const during = await chats.openReady();
        releaseInstall();

        expect(chats.starts()).toEqual(['1.0.0', '1.0.0', '1.0.0']);
        expect(during.statuses).not.toContain('installing');
      }, HELD_TARBALL);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a new version that cannot be installed leaves chats starting on the installed one',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const chats = chatHarness(home);
        await chats.openReady();

        resetAcquisitionCache();
        chats.pin('1.3.0');
        const during = await chats.openReady();
        await updatesSettled();
        const next = await chats.openReady();

        expect(chats.starts()).toEqual(['1.0.0', '1.0.0', '1.0.0']);
        expect(chats.versionOf(during.threadId)).toBe('1.0.0');
        expect(chats.versionOf(next.threadId)).toBe('1.0.0');
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'installs the new version before starting when the installed copy is gone',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const chats = chatHarness(home);
        await chats.openReady();

        resetAcquisitionCache();
        rmSync(join(home, 'npm-cache', '_npx'), { recursive: true, force: true });
        rmSync(join(home, 'npm-cache', '_cacache'), { recursive: true, force: true });
        chats.pin('1.1.0');
        const recovered = await chats.openReady();

        expect(chats.starts()).toEqual(['1.0.0', '1.1.0']);
        expect(chats.versionOf(recovered.threadId)).toBe('1.1.0');
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'stops starting on the installed version once the new one fails its integrity check',
    async () => {
      await withLocalAcquisitionRegistry(async (home, registry) => {
        const chats = chatHarness(home);
        await chats.openReady();

        resetAcquisitionCache();
        chats.pin('1.1.0');
        registry.corruptTarball(ACP_FIXTURE_PACKAGE, '1.1.0');
        await chats.openReady();
        await updatesSettled();

        const refused = await chats.open();
        await expect
          .poll(() => chats.manager.getInfo(refused.threadId)?.status, READY_WAIT)
          .toBe('error');
        expect(chats.starts()).toEqual(['1.0.0', '1.0.0']);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'never starts a copy newer than a pin that moved back',
    async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const chats = chatHarness(home);
        await chats.openReady();

        resetAcquisitionCache();
        chats.pin('0.9.0');
        const movedBack = await chats.openReady();

        expect(chats.starts()).toEqual(['1.0.0', '0.9.0']);
        expect(chats.versionOf(movedBack.threadId)).toBe('0.9.0');
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'does not reuse a copy installed under different npm settings',
    async () => {
      await withLocalAcquisitionRegistry(async (home, registry) => {
        const chats = chatHarness(home);
        await chats.openReady();

        resetAcquisitionCache();
        chats.pin('1.1.0', { npm_config_maxsockets: '7' });
        const releaseInstall = registry.holdTarball(ACP_FIXTURE_PACKAGE, '1.1.0');
        const blocked = await chats.open();
        await expect
          .poll(() => chats.manager.getInfo(blocked.threadId)?.status, READY_WAIT)
          .toBe('installing');
        expect(chats.starts()).toEqual(['1.0.0']);

        releaseInstall();
        await expect
          .poll(() => chats.manager.getInfo(blocked.threadId)?.status, READY_WAIT)
          .toBe('ready');
        expect(chats.starts()).toEqual(['1.0.0', '1.1.0']);
      }, HELD_TARBALL);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('Windows Claude cache recovery', () => {
  const omission = {
    kind: 'status',
    status: 'error',
    failure: { reason: 'session-setup', explanation: 'windows-runtime-omitted' },
  };

  test.each([
    { scenario: 'startup with an incomplete install', incomplete: true, prompt: false },
    { scenario: 'prompt after chat repair', incomplete: true, prompt: true },
    { scenario: 'startup with a healthy install', incomplete: false, prompt: false },
  ])(
    'Claude terminal sign-in at $scenario',
    async ({ incomplete, prompt }) => {
      await withWindowsClaudeCache(async (f) => {
        f.omit(incomplete);
        f.requireSignIn(prompt ? 'session/prompt' : 'session/new');
        if (incomplete && !prompt) f.managed();
        const chat = await f.open();
        if (prompt) {
          expect(await f.settled(chat.threadId)).toBe('error');
          expect(await chat.failure()).toMatchObject(omission);
          f.omit(false);
          expect((await f.manager.retryThread(chat.threadId)).status).toBe('ready');
          f.manager.sendPrompt(chat.threadId, 'hello');
        }

        const authEvent = (events: ThreadEvent[]) =>
          events.find(
            (event): event is Extract<ThreadEvent, { kind: 'status' }> =>
              event.kind === 'status' && event.status === 'auth_required',
          );
        await expect.poll(() => authEvent(chat.events), READY_WAIT).toBeDefined();
        const notice = authEvent(chat.events);
        expect(notice?.failure?.reason).toBe('auth-required');
        const launch = f.manager.terminalAuthLaunch(chat.threadId, 'claude-ai-login');
        expect(launch.args).toEqual([
          '-y',
          `@agentclientprotocol/claude-agent-acp@${f.current}`,
          '--cli',
          'auth',
          'login',
        ]);
        expect(launch.env.SIGN_IN_MODE).toBe('fixture-terminal-only');
        expect(JSON.stringify(notice)).not.toContain('fixture-terminal-only');
        expect(JSON.stringify(notice)).not.toContain('--cli');
        expect(JSON.stringify(notice)).not.toContain('"executable"');
        await f.manager.closeThread(chat.threadId);
        const history: ThreadEvent[] = [];
        await f.manager.subscribe(chat.threadId, 0, (frame) => {
          if (frame.op === 'events') history.push(...frame.events);
        });
        expect(authEvent(history)).toEqual(notice);
        expect(notice?.failure?.authMethods).toEqual([
          {
            id: 'claude-ai-login',
            name: 'Claude Subscription',
            kind: 'terminal',
            terminalLaunchAvailable: true,
            ...(incomplete ? { incompleteClaudeRuntime: true } : {}),
          },
          { id: 'browser', name: 'Browser' },
        ]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'new chats reuse a confirmed pair until npm policy or the managed executable changes',
    async () => {
      await withWindowsClaudeCache(async (f) => {
        f.omit(true);
        const first = await f.open();
        expect(await f.settled(first.threadId)).toBe('error');
        f.omit(false);
        expect((await f.manager.retryThread(first.threadId)).status).toBe('ready');
        const start = f.requests().length;
        const installs = f.pairedInstalls();
        const next = await f.open();
        expect(await f.settled(next.threadId)).toBe('ready');
        const sessions = f
          .requests()
          .slice(start)
          .filter((row) => row.method === 'session/new');
        expect
          .soft(sessions.map((row) => row.runtime))
          .toEqual([expect.stringContaining(f.pairedEntry)]);
        expect.soft(f.pairedInstalls()).toBe(installs);

        const installsBeforePolicyChange = f.pairedInstalls();
        f.omit(true);
        const omitted = await f.open();
        expect(await f.settled(omitted.threadId)).toBe('error');
        expect(await omitted.failure()).toMatchObject(omission);
        f.omit(false);
        const managed = f.managed();
        const managedChat = await f.open();
        expect(await f.settled(managedChat.threadId)).toBe('ready');
        expect(f.requests().at(-1)?.runtime).toBe(managed);
        expect(f.requests().at(-1)?.adapterPath).not.toContain(f.pairedEntry);
        expect(f.pairedInstalls()).toBe(installsBeforePolicyChange);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a recovered conversation resumes the original ACP session from the paired entry',
    async () => {
      await withWindowsClaudeCache(async (f) => {
        f.omit(true);
        const chat = await f.open();
        expect(await f.settled(chat.threadId)).toBe('error');
        f.omit(false);
        await f.manager.retryThread(chat.threadId);
        const id = f
          .requests()
          .find(
            (row) => row.method === 'session/new' && row.runtime?.startsWith(f.pairedEntry),
          )?.sessionId;
        expect(id).toBeTruthy();
        f.manager.sendPrompt(chat.threadId, 'retain me');
        await expect.poll(() => f.requests().at(-1)?.method, READY_WAIT).toBe('session/prompt');
        await f.manager.closeThread(chat.threadId);
        resetAcquisitionCache();
        await expect(f.manager.resumeThread(chat.threadId)).resolves.toMatchObject({
          threadId: chat.threadId,
          status: 'ready',
        });
        expect(f.requests().at(-1)).toMatchObject({
          method: 'session/resume',
          sessionId: id,
          runtime: expect.stringContaining(f.pairedEntry),
        });
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'consecutive foreground opens and Retry keep reporting omission until the new version starts',
    async () => {
      await withWindowsClaudeCache(async (f) => {
        f.setPin(f.older);
        expect(await f.settled((await f.open()).threadId)).toBe('ready');
        f.setPin(f.current);
        f.omit(true);
        const during = await f.open();
        expect(await f.settled(during.threadId)).toBe('ready');
        expect(f.manager.getInfo(during.threadId)?.agent.version).toBe(f.older);
        await agentUpdatesSettled();
        const first = await f.open();
        expect(await f.settled(first.threadId)).toBe('error');
        expect(await first.failure()).toMatchObject(omission);
        const next = await f.open();
        const nextStatus = await f.settled(next.threadId);
        expect
          .soft(nextStatus, 'second foreground open under the same omission policy')
          .toBe('error');
        if (nextStatus === 'error') expect(await next.failure()).toMatchObject(omission);
        await agentUpdatesSettled();
        await expect(f.manager.retryThread(first.threadId)).rejects.toMatchObject({
          code: 'spawn-failed',
        });
        expect(await first.failure(2)).toMatchObject(omission);
        expect(f.installed()).toEqual([f.older]);
        f.omit(false);
        const recovered = await f.open();
        expect(await f.settled(recovered.threadId)).toBe('ready');
        expect(f.manager.getInfo(recovered.threadId)?.agent.version).toBe(f.current);
        await expect.poll(f.installed, READY_WAIT).toEqual([f.current]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a conversation resumes on the installed version while the update waits for a new chat',
    async () => {
      await withWindowsClaudeCache(async (f) => {
        f.setPin(f.older);
        const chat = await f.open();
        expect(await f.settled(chat.threadId)).toBe('ready');
        const id = f.requests().find((row) => row.method === 'session/new')?.sessionId;
        expect(id).toBeTruthy();
        f.manager.sendPrompt(chat.threadId, 'retain me');
        await expect.poll(() => f.requests().at(-1)?.method, READY_WAIT).toBe('session/prompt');
        await f.manager.closeThread(chat.threadId);
        f.setPin(f.current);
        f.omit(true);
        expect(await f.settled((await f.open()).threadId)).toBe('ready');
        await agentUpdatesSettled();
        const foreground = await f.open();
        expect(await f.settled(foreground.threadId)).toBe('error');
        expect(await foreground.failure()).toMatchObject(omission);
        await expect(f.manager.resumeThread(chat.threadId)).resolves.toMatchObject({
          threadId: chat.threadId,
          status: 'ready',
        });
        expect(f.requests().at(-1)).toMatchObject({ method: 'session/resume', sessionId: id });
        expect(f.manager.getInfo(chat.threadId)?.agent.version).toBe(f.older);
        expect(f.installed()).toEqual([f.older]);
        const next = await f.open();
        expect(await f.settled(next.threadId)).toBe('error');
        expect(await next.failure()).toMatchObject(omission);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'an older fallback finishing after publication leaves the newer version installed',
    async () => {
      await withWindowsClaudeCache(async (f) => {
        f.setPin(f.older);
        f.omit(true);
        f.managed();
        expect(await f.settled((await f.open()).threadId)).toBe('ready');
        await expect.poll(f.installed, READY_WAIT).toEqual([f.older]);
        f.omit(false);
        f.setPin(f.current);
        const release = f.holdSessions();
        const fallback = await f.open('use the fallback');
        try {
          await expect
            .poll(
              () => f.requests().filter((row) => row.method === 'session/new').length,
              READY_WAIT,
            )
            .toBe(2);
          expect(f.manager.getInfo(fallback.threadId)?.agent.version).toBe(f.older);
          await agentUpdatesSettled();
          expect(f.installed()).toEqual([f.current]);
        } finally {
          release();
        }
        await expect.poll(() => f.requests().at(-1)?.method, READY_WAIT).toBe('session/prompt');
        await f.confirmed();
        expect(f.installed()).toEqual([f.current]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'the opening prompt reaches the agent while the installed version is still being published',
    async () => {
      await withWindowsClaudeCache(async (f) => {
        f.omit(true);
        f.managed();
        let held = false;
        const released = Promise.withResolvers<void>();
        const rename = tracedFs.tracedRename;
        const slow = vi
          .spyOn(tracedFs, 'tracedRename')
          .mockImplementation(async (from, to, publish) => {
            if (to === join(f.records, 'npx-installed.json')) {
              held = true;
              await released.promise;
            }
            await rename(from, to, publish);
          });
        try {
          const chat = await f.open('opening question');
          await expect
            .poll(() => held || f.manager.getInfo(chat.threadId)?.status, READY_WAIT)
            .toBe(true);
          await expect
            .poll(
              () =>
                f
                  .requests()
                  .filter((row) => row.method === 'session/prompt')
                  .map((row) => row.text),
              READY_WAIT,
            )
            .toEqual([expect.stringMatching(/opening question$/)]);
        } finally {
          released.resolve();
          await f.confirmed();
          slow.mockRestore();
        }
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a failed native install names the Windows runtime and preserves the original session detail',
    async () => {
      await withWindowsClaudeCache(async (f, registry) => {
        f.omit(true);
        const first = await f.open();
        expect(await f.settled(first.threadId)).toBe('error');
        registry.corruptTarball('@anthropic-ai/claude-agent-sdk-win32-x64', '0.3.330');
        f.omit(false);
        await expect(f.manager.retryThread(first.threadId)).rejects.toMatchObject({
          code: 'spawn-failed',
        });
        const failed = await first.failure(2);
        expect(f.pairedInstalls()).toBe(1);
        expect
          .soft([failed.detail, failed.failure?.agentMessage].join(' '))
          .toMatch(/windows.{0,20}runtime|claude-agent-sdk-win32-x64/i);
        expect(failed.failure?.machineDetail).toContain(missingClaudeRuntime);
        expect(failed.failure?.machineDetail).toMatch(/EINTEGRITY/);
        expect(failed.failure).toMatchObject({
          reason: 'connect',
          installReason: 'checksum-mismatch',
        });
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a damaged paired entry is cleared and retried once within the same chat',
    async () => {
      await withWindowsClaudeCache(async (f) => {
        f.omit(true);
        const chat = await f.open();
        expect(await f.settled(chat.threadId)).toBe('error');
        f.omit(false);
        const damaged = await f.damagePair();
        await expect(f.manager.retryThread(chat.threadId)).resolves.toMatchObject({
          threadId: chat.threadId,
          status: 'ready',
        });
        expect(existsSync(damaged)).toBe(false);
        expect(f.pairedInstalls()).toBe(2);
        expect(f.requests().at(-1)?.runtime).toContain(f.pairedEntry);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'an unrelated ACP failure keeps its detail and skips the native install',
    async () => {
      await withWindowsClaudeCache(async (f) => {
        f.omit(true);
        f.failAgent('project access refused');
        const chat = await f.open();
        expect(await f.settled(chat.threadId)).toBe('error');
        const failed = await chat.failure();
        expect(failed).toMatchObject({
          failure: {
            reason: 'session-setup',
            machineDetail: expect.stringContaining('project access refused'),
          },
        });
        expect(failed).not.toHaveProperty('failure.explanation');
        expect(f.pairedInstalls()).toBe(0);
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a recovery failure outside the installer still ends the launch with its detail',
    async () => {
      await withWindowsClaudeCache(async (f) => {
        f.omit(true);
        const first = await f.open();
        expect(await f.settled(first.threadId)).toBe('error');
        f.omit(false);
        const sessionsOpened = () =>
          f.requests().filter((row) => row.method === 'session/new').length;
        expect(sessionsOpened()).toBe(1);
        const mkdir = tracedFs.tracedMkdirSync;
        const refused = vi
          .spyOn(tracedFs, 'tracedMkdirSync')
          .mockImplementation((path, options) => {
            if (
              sessionsOpened() === 2 &&
              f.manager.listThreads().some((chat) => chat.status === 'installing')
            ) {
              throw Object.assign(new Error(`EACCES: permission denied, mkdir '${path}'`), {
                code: 'EACCES',
              });
            }
            return mkdir(path, options);
          });
        try {
          const chat = await f.open();
          const failed = await chat.failure();
          expect(failed.failure).toMatchObject({
            reason: 'session-setup',
            machineDetail: expect.stringContaining('EACCES: permission denied'),
          });
          expect(failed.failure?.machineDetail).toContain(missingClaudeRuntime);
          expect(failed.failure).not.toHaveProperty('explanation');
          expect(failed.failure).not.toHaveProperty('installReason');
          expect(await f.settled(chat.threadId)).toBe('error');
        } finally {
          refused.mockRestore();
        }
      });
    },
    TEST_TIMEOUT_MS,
  );
});
