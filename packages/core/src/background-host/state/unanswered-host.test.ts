import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { DESKTOP_PRODUCTS } from '../../constants/product.ts';
import {
  type BackgroundHostPaths,
  backgroundHostPaths,
  createUnansweredHostRecovery,
  endUnansweredHost,
  ensurePrivateRunDir,
  registerHostProcess,
  UNANSWERED_HOST_END_AFTER_MS,
  type UnansweredHostDeps,
} from '../index.ts';

const RECORDED_START = 1_760_000_000_000;
const END_AFTER_MS = UNANSWERED_HOST_END_AFTER_MS;

let home: string;
let paths: BackgroundHostPaths;
let held: ChildProcess[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-unanswered-'));
  chmodSync(home, 0o700);
  paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  held = [];
});

afterEach(() => {
  for (const child of held)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  rmSync(home, { recursive: true, force: true });
});

function startStandIn(ignoreTerm: boolean) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''} process.stdout.write('ready'); setInterval(() => {}, 1000);`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  held.push(child);
  const exited = new Promise<NodeJS.Signals | null>((done) =>
    child.once('exit', (_code, signal) => done(signal)),
  );
  const ready = new Promise<void>((done) => child.stdout?.once('data', () => done()));
  const pid = child.pid;
  if (pid === undefined) throw new Error('the stand-in host did not start');
  return { child, pid, exited, ready };
}

function register(pid: number, osStartedAt: number | null = RECORDED_START) {
  registerHostProcess(paths, {
    pid,
    kind: 'gateway-host',
    hostPid: pid,
    osStartedAt,
    startedAt: new Date().toISOString(),
  });
}

function deps(overrides: Partial<UnansweredHostDeps> = {}): UnansweredHostDeps {
  return {
    paths,
    readStart: () => RECORDED_START,
    maxGapMs: Number.POSITIVE_INFINITY,
    termGraceMs: 300,
    killWaitMs: 2_000,
    pollMs: 20,
    ...overrides,
  };
}

test('a registered host that ignores SIGTERM is killed only once it has not answered for the whole wait', async () => {
  const host = startStandIn(true);
  await host.ready;
  register(host.pid);
  let now = 0;
  const recovery = createUnansweredHostRecovery(deps({ now: () => now }));
  const silent = { pid: host.pid, category: 'control-unanswered' } as const;

  expect(await recovery.observe(silent)).toBeNull();
  now = END_AFTER_MS - 1;
  expect(await recovery.observe(silent)).toBeNull();
  expect(host.child.exitCode).toBeNull();

  now = END_AFTER_MS;
  expect(await recovery.observe(silent)).toEqual({ outcome: 'ended' });
  expect(await host.exited).toBe('SIGKILL');
});

test('a registered host that honours SIGTERM ends on it', async () => {
  const host = startStandIn(false);
  await host.ready;
  register(host.pid);
  expect(await endUnansweredHost(deps(), host.pid)).toEqual({ outcome: 'ended' });
  expect(await host.exited).toBe('SIGTERM');
});

test('a host that answers, even with a refusal, is never ended and resets the wait', async () => {
  const host = startStandIn(true);
  await host.ready;
  register(host.pid);
  const sent: NodeJS.Signals[] = [];
  let now = 0;
  const recovery = createUnansweredHostRecovery(
    deps({ now: () => now, signal: (_pid, signal) => sent.push(signal) }),
  );

  expect(await recovery.observe({ pid: host.pid, category: 'control-unanswered' })).toBeNull();
  now = END_AFTER_MS;
  expect(await recovery.observe({ pid: host.pid, category: 'control-failure' })).toBeNull();
  expect(await recovery.observe({ pid: host.pid, category: 'control-unanswered' })).toBeNull();
  now = 2 * END_AFTER_MS - 1;
  expect(await recovery.observe({ pid: host.pid, category: 'control-unanswered' })).toBeNull();

  recovery.clear();
  now = 3 * END_AFTER_MS;
  expect(await recovery.observe({ pid: host.pid, category: 'control-unanswered' })).toBeNull();
  expect(sent).toEqual([]);
  expect(host.child.exitCode).toBeNull();
});

test('silence is continuous only while observations keep coming, so a gap such as a system sleep restarts the wait', async () => {
  const host = startStandIn(true);
  await host.ready;
  register(host.pid);
  const sent: NodeJS.Signals[] = [];
  let now = 0;
  const recovery = createUnansweredHostRecovery(
    deps({ now: () => now, maxGapMs: 5_000, signal: (_pid, signal) => sent.push(signal) }),
  );
  const silent = { pid: host.pid, category: 'control-unanswered' } as const;

  expect(await recovery.observe(silent)).toBeNull();
  now = END_AFTER_MS;
  expect(await recovery.observe(silent)).toBeNull();
  for (now = END_AFTER_MS + 4_000; now < 2 * END_AFTER_MS; now += 4_000)
    expect(await recovery.observe(silent)).toBeNull();
  expect(sent).toEqual([]);
  now = 2 * END_AFTER_MS;
  expect(await recovery.observe(silent)).toMatchObject({ outcome: 'survived' });
  expect(sent).toEqual(['SIGTERM', 'SIGKILL']);
});

test.each([
  ['has no registry entry', () => undefined, () => RECORDED_START, 'unregistered'],
  [
    'was registered without a start time',
    (pid: number) => register(pid, null),
    () => RECORDED_START,
    'unregistered',
  ],
  [
    'now has another start time, so its pid was reused',
    (pid: number) => register(pid),
    () => RECORDED_START + 1_000,
    'replaced',
  ],
  [
    'has a start time the OS will not report',
    (pid: number) => register(pid),
    () => null,
    'start-unreadable',
  ],
  [
    'is missing beside a registry entry that cannot be read',
    () => writeFileSync(join(paths.runDir, 'process-1.json'), '{', { mode: 0o600 }),
    () => RECORDED_START,
    'registry-unreadable',
  ],
] as const)('a silent pid that %s is not signalled', async (_, setUp, readStart, outcome) => {
  const host = startStandIn(true);
  await host.ready;
  setUp(host.pid);
  const sent: NodeJS.Signals[] = [];
  expect(
    await endUnansweredHost(
      deps({ readStart, signal: (_pid, signal) => sent.push(signal) }),
      host.pid,
    ),
  ).toMatchObject({ outcome });
  expect(sent).toEqual([]);
  expect(host.child.exitCode).toBeNull();
});

test('a host whose start time changes after SIGTERM is not sent SIGKILL, because its pid may now be another process', async () => {
  const host = startStandIn(true);
  await host.ready;
  register(host.pid);
  const sent: NodeJS.Signals[] = [];
  let start = RECORDED_START;
  expect(
    await endUnansweredHost(
      deps({
        readStart: () => start,
        signal: (pid, signal) => {
          sent.push(signal);
          process.kill(pid, signal);
          start = RECORDED_START + 1;
        },
      }),
      host.pid,
    ),
  ).toEqual({ outcome: 'ended' });
  expect(sent).toEqual(['SIGTERM']);
  expect(host.child.exitCode).toBeNull();
});

test('a signal the OS refuses reports its error code', async () => {
  const host = startStandIn(true);
  await host.ready;
  register(host.pid);
  expect(
    await endUnansweredHost(
      deps({
        signal: () => {
          throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
        },
      }),
      host.pid,
    ),
  ).toEqual({ outcome: 'undelivered', cause: 'SIGTERM could not be delivered (EPERM)' });
});

test('a pid the registry rules out is not tried again, while a transient refusal is retried after another wait', async () => {
  const host = startStandIn(true);
  await host.ready;
  let now = 0;
  let start: number | null = null;
  const recovery = createUnansweredHostRecovery(
    deps({ now: () => now, readStart: () => start, signal: () => undefined }),
  );
  const silent = { pid: host.pid, category: 'control-unanswered' } as const;

  register(host.pid);
  expect(await recovery.observe(silent)).toBeNull();
  now = END_AFTER_MS;
  expect(await recovery.observe(silent)).toMatchObject({ outcome: 'start-unreadable' });
  expect(await recovery.observe(silent)).toBeNull();
  now = 2 * END_AFTER_MS;
  expect(recovery.refused(host.pid)).toBe(false);
  start = RECORDED_START + 1;
  expect(await recovery.observe(silent)).toMatchObject({ outcome: 'replaced' });
  expect(recovery.refused(host.pid)).toBe(true);
  now = 10 * END_AFTER_MS;
  expect(await recovery.observe(silent)).toBeNull();
});

test('a registry that cannot be read when the wait ends is read again after another wait', async () => {
  const host = startStandIn(true);
  await host.ready;
  const unreadable = join(paths.runDir, `process-${host.pid}.json`);
  writeFileSync(unreadable, '{', { mode: 0o600 });
  let now = 0;
  const recovery = createUnansweredHostRecovery(deps({ now: () => now }));
  const silent = { pid: host.pid, category: 'control-unanswered' } as const;

  expect(await recovery.observe(silent)).toBeNull();
  now = END_AFTER_MS;
  expect(await recovery.observe(silent)).toMatchObject({ outcome: 'registry-unreadable' });
  expect(recovery.refused(host.pid)).toBe(false);
  expect(host.child.exitCode).toBeNull();

  rmSync(unreadable);
  register(host.pid);
  expect(await recovery.observe(silent)).toBeNull();
  now = 2 * END_AFTER_MS;
  expect(await recovery.observe(silent)).toEqual({ outcome: 'ended' });
  expect(await host.exited).toBe('SIGKILL');
});
