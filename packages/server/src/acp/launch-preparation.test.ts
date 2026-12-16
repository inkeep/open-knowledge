import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { getLogger } from '../logger.ts';
import { type LaunchConsent, LaunchPreparation } from './launch-preparation.ts';
import { OpenTimeline } from './open-timeline.ts';
import { installNodeFixture, writeExecutable } from './package-acquisition.test-helper.ts';
import { AcpRegistry, createBrainAcpRegistry, type RegistryAgent } from './registry.ts';
import { AcpThreadManager } from './thread-manager.ts';

const log = getLogger('launch-preparation-test');
const AGENT = { source: 'registry', id: 'fixture-agent' } as const;
const PATH_KEY = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';

function projectWithNpxAgent({ ttlMs = Number.POSITIVE_INFINITY } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ok-launch-preparation-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  installNodeFixture(bin);
  const runLog = join(home, 'npx-runs.jsonl');
  writeExecutable(
    join(bin, 'npx'),
    `require('node:fs').appendFileSync(${JSON.stringify(runLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
  );
  const agent: RegistryAgent = {
    id: AGENT.id,
    name: 'Fixture agent',
    version: '1.0.0',
    distribution: { npx: { package: 'fixture-agent', env: { [PATH_KEY]: bin } } },
  };
  let catalog: RegistryAgent[] = [agent];
  const launches = new LaunchPreparation({
    registry: new AcpRegistry({
      localDir: home,
      log,
      ttlMs,
      fetchImpl: async () => new Response(JSON.stringify({ agents: catalog })),
    }),
    localDir: home,
    projectSkillSourceDir: null,
    resolveLoginShellPath: async () => null,
    log,
  });
  const npxRuns = (): string[] =>
    existsSync(runLog) ? readFileSync(runLog, 'utf8').split('\n').filter(Boolean) : [];
  const interpreterChecks = (): number =>
    npxRuns().filter((line) => line === JSON.stringify(['--version'])).length;
  const prepareLaunch = (
    consent?: () => LaunchConsent,
    { rechecked }: { readonly rechecked?: Set<string> } = {},
  ) =>
    launches.prepare(AGENT).launch({
      openTimeline: new OpenTimeline(() => performance.now()),
      logContext: { agentId: AGENT.id },
      acquisition: {},
      recheckedInterpreters: rechecked,
      stillWanted: () => true,
      consent,
    });
  return {
    home,
    launches,
    interpreterChecks,
    npxRuns,
    prepareLaunch,
    publish: (agents: RegistryAgent[]) => {
      catalog = agents;
    },
    agent,
  };
}

test('a second preparation of one agent in one project reuses the interpreter check of the first', async () => {
  const { interpreterChecks, prepareLaunch } = projectWithNpxAgent();

  const first = await prepareLaunch();
  expect(first).toMatchObject({ kind: 'npx', cmd: 'npx' });
  expect(interpreterChecks()).toBe(1);

  const second = await prepareLaunch();
  expect(second).toMatchObject({ kind: 'npx', cmd: 'npx' });
  expect(interpreterChecks()).toBe(1);
});

function withOtherNpxAgent(project: ReturnType<typeof projectWithNpxAgent>) {
  const { launches, publish, agent, home } = project;
  const otherBin = join(home, 'other-bin');
  mkdirSync(otherBin);
  installNodeFixture(otherBin);
  const otherRunLog = join(home, 'other-npx-runs.jsonl');
  writeExecutable(
    join(otherBin, 'npx'),
    `require('node:fs').appendFileSync(${JSON.stringify(otherRunLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
  );
  const other: RegistryAgent = {
    id: 'other-agent',
    name: 'Other agent',
    version: '1.0.0',
    distribution: { npx: { package: 'other-agent', env: { [PATH_KEY]: otherBin } } },
  };
  publish([agent, other]);
  return {
    otherChecks: (): number =>
      existsSync(otherRunLog)
        ? readFileSync(otherRunLog, 'utf8')
            .split('\n')
            .filter((line) => line === JSON.stringify(['--version'])).length
        : 0,
    prepareOther: ({ rechecked }: { readonly rechecked?: Set<string> } = {}) =>
      launches.prepare({ source: 'registry', id: other.id }).launch({
        openTimeline: new OpenTimeline(() => performance.now()),
        logContext: { agentId: other.id },
        acquisition: {},
        recheckedInterpreters: rechecked,
        stillWanted: () => true,
      }),
  };
}

test('a retry checks the interpreter of its own launch again and keeps the check of another agent', async () => {
  const project = projectWithNpxAgent();
  const { interpreterChecks, prepareLaunch } = project;
  const { otherChecks, prepareOther } = withOtherNpxAgent(project);
  await prepareLaunch();
  await prepareOther();
  expect([interpreterChecks(), otherChecks()]).toEqual([1, 1]);

  expect(await prepareLaunch(undefined, { rechecked: new Set() })).toMatchObject({
    kind: 'npx',
    cmd: 'npx',
  });
  await prepareOther();
  await prepareLaunch();

  expect([interpreterChecks(), otherChecks()]).toEqual([2, 1]);
});

test('a retry checks each interpreter it meets once, also one that another chat checked before the retry', async () => {
  const project = projectWithNpxAgent();
  const { interpreterChecks, prepareLaunch } = project;
  const { otherChecks, prepareOther } = withOtherNpxAgent(project);
  await prepareLaunch();
  await prepareOther();
  expect([interpreterChecks(), otherChecks()]).toEqual([1, 1]);
  const retry = new Set<string>();

  await prepareLaunch(undefined, { rechecked: retry });
  await prepareLaunch(undefined, { rechecked: retry });
  expect([interpreterChecks(), otherChecks()]).toEqual([2, 1]);

  await prepareOther({ rechecked: retry });
  await prepareOther({ rechecked: retry });
  expect([interpreterChecks(), otherChecks()]).toEqual([2, 2]);
});

test('a preparation with no chat and a later one for a chat share one interpreter check', async () => {
  const { interpreterChecks, prepareLaunch } = projectWithNpxAgent();
  await prepareLaunch();
  expect(interpreterChecks()).toBe(1);

  const runtimeOffers: string[] = [];
  const forChat = await prepareLaunch(() => ({
    provideRuntime: async (runtimeKind) => {
      runtimeOffers.push(runtimeKind);
      return null;
    },
  }));

  expect(forChat).toMatchObject({ kind: 'npx', cmd: 'npx' });
  expect(interpreterChecks()).toBe(1);
  expect(runtimeOffers).toEqual([]);
});

test('a start attempt reads the registry entry again, so it sees a pin that moved after the chat was admitted', async () => {
  const { launches, publish, agent } = projectWithNpxAgent({ ttlMs: 0 });
  const prepared = launches.prepare(AGENT);
  expect((await prepared.agent()).info.version).toBe('1.0.0');

  publish([{ ...agent, version: '0.9.0' }]);

  expect((await prepared.registryEntry()).version).toBe('0.9.0');
  expect((await prepared.agent()).info.version).toBe('1.0.0');
});

test('a start attempt refuses an agent that left the registry after the chat was admitted', async () => {
  const { launches, publish } = projectWithNpxAgent({ ttlMs: 0 });
  const prepared = launches.prepare(AGENT);
  await prepared.agent();

  publish([]);

  await expect(prepared.registryEntry()).rejects.toMatchObject({
    code: 'unknown-agent',
    message: 'agent vanished',
  });
});

test('offline with no catalog copy saved on this machine, a launch fails as registry unavailable and runs nothing', async () => {
  const { home, agent, npxRuns } = projectWithNpxAgent();
  const lockDir = join(home, 'brain', '.openknowledge', 'local');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'acp-registry-cache.json'), JSON.stringify({ agents: [agent] }));
  const launches = new LaunchPreparation({
    registry: createBrainAcpRegistry({
      lockDir,
      homeDir: home,
      log,
      fetchImpl: async () => {
        throw new Error('offline');
      },
    }),
    localDir: lockDir,
    projectSkillSourceDir: null,
    resolveLoginShellPath: async () => null,
    log,
  });

  const outcome = await launches
    .prepare(AGENT)
    .launch({
      openTimeline: new OpenTimeline(() => performance.now()),
      logContext: { agentId: AGENT.id },
      acquisition: {},
      stillWanted: () => true,
    })
    .then(
      (launch) => ({ resolvedLaunch: launch?.kind }),
      (err: unknown) => err,
    );

  expect(outcome).toMatchObject({
    code: 'install-failed',
    message: 'agent registry unavailable: offline',
  });
  expect(npxRuns()).toEqual([]);
});

function chatManagerWithCatalog(catalogAtRead: (read: number) => RegistryAgent[]) {
  const home = mkdtempSync(join(tmpdir(), 'ok-launch-preparation-chat-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  let catalogReads = 0;
  const manager = new AcpThreadManager({
    attachmentSources: 'project',
    contentDir: home,
    localDir: home,
    projectSkillSourceDir: null,
    globalDir: null,
    registry: new AcpRegistry({
      localDir: home,
      log,
      ttlMs: 0,
      fetchImpl: async () => {
        catalogReads += 1;
        return new Response(JSON.stringify({ agents: catalogAtRead(catalogReads) }));
      },
    }),
    sessionManager: {
      getSession: async () => {
        throw new Error('no agent starts in this test');
      },
      closeAllForAgent: async () => {},
    } as unknown as AgentSessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    resolveLoginShellPath: async () => null,
    log,
  });
  onTestFinished(() => manager.destroy());
  return { manager, catalogReads: () => catalogReads };
}

test('a chat launches the package of the registry entry it reads at its start, not of the entry it was admitted with', async () => {
  const { agent, npxRuns } = projectWithNpxAgent();
  const rolledBack: RegistryAgent = {
    ...agent,
    version: '0.9.0',
    distribution: { npx: { ...agent.distribution.npx, package: 'fixture-agent-rolled-back' } },
  };
  const { manager } = chatManagerWithCatalog((read) => (read === 1 ? [agent] : [rolledBack]));

  const created = await manager.createThread({ agent: AGENT });
  expect(created.agent.version).toBe('1.0.0');

  const launched = (): string[] => npxRuns().filter((line) => line.includes('"-y"'));
  await expect.poll(launched, { timeout: 15_000 }).not.toHaveLength(0);
  expect(new Set(launched())).toEqual(
    new Set([JSON.stringify(['-y', 'fixture-agent-rolled-back'])]),
  );
});

test('a chat whose agent leaves the registry between its admission and its launch fails as agent vanished', async () => {
  const { agent } = projectWithNpxAgent();
  const { manager, catalogReads } = chatManagerWithCatalog((read) => (read === 1 ? [agent] : []));

  const created = await manager.createThread({ agent: AGENT });
  expect(created.agent.version).toBe('1.0.0');

  const failures: string[] = [];
  await manager.subscribe(created.threadId, 0, (frame) => {
    const events = frame.op === 'events' ? frame.events : frame.op === 'event' ? [frame.event] : [];
    for (const event of events) {
      if (event.kind === 'status' && event.status === 'error') failures.push(event.detail ?? '');
    }
  });
  await expect.poll(() => failures, { timeout: 15_000 }).toHaveLength(1);
  expect(failures[0]).toContain('agent vanished');
  expect(catalogReads()).toBe(2);
});
