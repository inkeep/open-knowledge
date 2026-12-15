import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  ensurePrivateRunDir,
  readRegisteredProcesses,
  registeredStartMs,
  registerHostProcess,
} from '@inkeep/openknowledge-core/server';
import { isProcessAlive } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { endRegisteredProcesses, liveRegisteredProcesses } from './end-registered.ts';
import {
  createHostProcessRegistry,
  readRegisteredProcessStart,
  recordLeftRegistered,
} from './host-registry.ts';

let home: string;
let held: ChildProcess[];

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-registry-')));
  held = [];
});

afterEach(() => {
  for (const child of held)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  rmSync(home, { recursive: true, force: true });
});

const paths = () => backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);

async function startIdle(ignoreTerm = false): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''} process.stdout.write('ready'); const owner = process.ppid; setInterval(() => { if (process.ppid !== owner) process.exit(); try { process.kill(owner, 0); } catch { process.exit(); } }, 500);`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  held.push(child);
  await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));
  return child;
}

const exited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once('exit', () => resolve()));

test('registers under the Cloud channel run dir with the OS start time', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  createHostProcessRegistry(paths(), () => undefined).add(pid, 'project-server', {
    alias: 'docs',
    root: null,
  });
  const [entry] = readRegisteredProcesses(paths());
  expect(paths().runDir).toBe(join(home, '.openknowledge-cloud', 'run'));
  expect(entry).toMatchObject({
    pid,
    kind: 'project-server',
    project: 'docs',
    projectRoot: null,
    hostPid: process.pid,
  });
  expect(entry?.osStartedAt).toBe(readRegisteredProcessStart(pid));
});

test('a Linux start derived from boot time is recorded to the whole second, as ps lstart recorded it', () => {
  expect(
    registeredStartMs({ startedAtMs: 1_760_000_000_730, clock: 'boot-derived', startTicks: 73 }),
  ).toBe(1_760_000_000_000);
  expect(registeredStartMs({ startedAtMs: 1_760_000_000_730, clock: 'creation' })).toBe(
    1_760_000_000_730,
  );
  expect(registeredStartMs(null)).toBeNull();
});

test('ends a registered process the caller never spawned, then forgets it', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  createHostProcessRegistry(paths(), () => undefined).add(pid, 'folder-sync');
  const result = await endRegisteredProcesses(paths(), {}, new Set());
  await exited(child);
  expect(result.ended.map((entry) => entry.pid)).toEqual([pid]);
  expect(result.left).toEqual([]);
  expect(isProcessAlive(pid)).toBe(false);
  expect(readRegisteredProcesses(paths())).toEqual([]);
});

test.skipIf(process.platform === 'win32')(
  'kills a registered process that ignores SIGTERM',
  async () => {
    const child = await startIdle(true);
    const pid = child.pid ?? -1;
    createHostProcessRegistry(paths(), () => undefined).add(pid, 'project-server', {
      alias: 'docs',
      root: null,
    });
    const result = await endRegisteredProcesses(paths(), { termGraceMs: 300 }, new Set());
    await exited(child);
    expect(child.signalCode).toBe('SIGKILL');
    expect(result.ended.map((entry) => entry.pid)).toEqual([pid]);
  },
);

test('never signals a live pid whose start time differs from the registered one', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  const actual = readRegisteredProcessStart(pid);
  registerHostProcess(paths(), {
    pid,
    kind: 'project-server',
    hostPid: 1234,
    osStartedAt: (actual ?? 0) - 60_000,
    startedAt: new Date().toISOString(),
  });
  const sent: number[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    { signal: (target) => sent.push(target) },
    new Set(),
  );
  expect(sent).toEqual([]);
  expect(result.ended).toEqual([]);
  expect(isProcessAlive(pid)).toBe(true);
  expect(readRegisteredProcesses(paths())).toEqual([]);
});

test('reports, without signalling, a live process with no recorded start time', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  registerHostProcess(paths(), {
    pid,
    kind: 'folder-sync',
    hostPid: 1234,
    osStartedAt: null,
    startedAt: new Date().toISOString(),
  });
  const sent: number[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    { signal: (target) => sent.push(target) },
    new Set(),
  );
  expect(sent).toEqual([]);
  expect(result.ended).toEqual([]);
  expect(result.left).toEqual([
    {
      entry: expect.objectContaining({ pid }),
      reason: 'the OS process-start query failed or is unavailable, so it was not signalled',
      endManually: true,
    },
  ]);
  expect(liveRegisteredProcesses(paths(), {}, new Set()).unverified).toHaveLength(1);
});

test('drops entries whose process has exited', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  createHostProcessRegistry(paths(), () => undefined).add(pid, 'folder-sync');
  child.kill('SIGKILL');
  await exited(child);
  expect(liveRegisteredProcesses(paths(), {}, new Set())).toEqual({ verified: [], unverified: [] });
  expect(readRegisteredProcesses(paths())).toEqual([]);
});

function brainMidRebase(): string {
  const brainRoot = join(home, 'notes');
  mkdirSync(join(brainRoot, '.git', 'rebase-merge'), { recursive: true });
  writeFileSync(join(brainRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return brainRoot;
}

function registerServer(pid: number, fields: Record<string, unknown>) {
  registerHostProcess(paths(), {
    pid,
    kind: 'project-server',
    project: 'notes',
    hostPid: 1234,
    osStartedAt: readRegisteredProcessStart(pid),
    startedAt: new Date().toISOString(),
    ...fields,
  });
}

const fast = { termGraceMs: 100, killWaitMs: 100 };

test('never signals a registered brain server while a git operation is in progress in its folder', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  registerServer(pid, { projectRoot: brainMidRebase() });
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    { ...fast, signal: (_target, signal) => sent.push(signal) },
    new Set(),
  );
  expect(sent).toEqual([]);
  expect(result.ended).toEqual([]);
  expect(readRegisteredProcesses(paths()).map((entry) => entry.pid)).toEqual([pid]);
  expect(result.left).toEqual([
    {
      entry: expect.objectContaining({ pid }),
      reason: 'a git operation is in progress in its folder',
      endManually: false,
      wait: 'git',
    },
  ]);
});

test('never signals a registered brain server whose folder was not recorded', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  registerServer(pid, {});
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    { ...fast, signal: (_target, signal) => sent.push(signal) },
    new Set(),
  );
  expect(sent).toEqual([]);
  expect(result.ended).toEqual([]);
  expect(readRegisteredProcesses(paths()).map((entry) => entry.pid)).toEqual([pid]);
  expect(result.left).toEqual([
    {
      entry: expect.objectContaining({ pid }),
      reason: 'its brain folder was not recorded, so it was not signalled',
      endManually: true,
    },
  ]);
});

const recordedStart = 1_760_000_000_000;
const servingLock = '/projects/notes/.openknowledge/local';
const supervisedReason = (hostPid: number) =>
  `its background process (pid ${hostPid}) still runs it, so it was not signalled`;

function registerSupervisor(pid: number) {
  registerHostProcess(paths(), {
    pid,
    kind: 'gateway-host',
    hostPid: pid,
    osStartedAt: recordedStart,
    startedAt: new Date().toISOString(),
  });
}

function registerServing(pid: number, hostPid: number) {
  registerServer(pid, {
    hostPid,
    projectRoot: null,
    lockDir: servingLock,
    osStartedAt: recordedStart,
  });
}

async function sweepRecorded(
  servingPid: number,
  readStart: (pid: number) => number | null = () => recordedStart,
) {
  const retired: string[] = [];
  const sent: [number, NodeJS.Signals][] = [];
  const result = await endRegisteredProcesses(
    paths(),
    {
      ...fast,
      retireWaitMs: 100,
      readStart,
      lockPid: (lockDir) => (lockDir === servingLock ? servingPid : null),
      retire: async (lockDir) => {
        retired.push(lockDir);
        return { kind: 'retired', clean: true, phaseErrors: [] };
      },
      signal: (target, signal) => sent.push([target, signal]),
    },
    new Set(),
    undefined,
    (entry) => entry.kind === 'project-server',
  );
  return { result, retired, sent };
}

test('neither asks to retire nor signals a brain server whose registered background process still runs it', async () => {
  const supervisor = await startIdle();
  const supervisorPid = supervisor.pid ?? -1;
  registerSupervisor(supervisorPid);
  const serving = await startIdle();
  const starting = await startIdle();
  const servingPid = serving.pid ?? -1;
  const startingPid = starting.pid ?? -1;
  registerServing(servingPid, supervisorPid);
  registerServer(startingPid, {
    hostPid: supervisorPid,
    project: 'docs',
    projectRoot: null,
    osStartedAt: recordedStart,
  });
  const { result, retired, sent } = await sweepRecorded(servingPid);
  expect(retired).toEqual([]);
  expect(sent).toEqual([]);
  expect(result.ended).toEqual([]);
  const reason = supervisedReason(supervisorPid);
  expect(result.left).toEqual(
    expect.arrayContaining([
      { entry: expect.objectContaining({ pid: servingPid }), reason, endManually: false },
      { entry: expect.objectContaining({ pid: startingPid }), reason, endManually: false },
    ]),
  );
  expect(result.left).toHaveLength(2);
  expect(
    readRegisteredProcesses(paths())
      .map((entry) => entry.pid)
      .sort((a, b) => a - b),
  ).toEqual([supervisorPid, servingPid, startingPid].sort((a, b) => a - b));
});

test('holds a brain server whose registered background process still runs but cannot have its start time read', async () => {
  const supervisor = await startIdle();
  const supervisorPid = supervisor.pid ?? -1;
  registerSupervisor(supervisorPid);
  const serving = await startIdle();
  const servingPid = serving.pid ?? -1;
  registerServing(servingPid, supervisorPid);
  const { result, retired, sent } = await sweepRecorded(servingPid, (pid) =>
    pid === supervisorPid ? null : recordedStart,
  );
  expect(retired).toEqual([]);
  expect(sent).toEqual([]);
  expect(result.ended).toEqual([]);
  expect(result.left).toEqual([
    {
      entry: expect.objectContaining({ pid: servingPid }),
      reason: supervisedReason(supervisorPid),
      endManually: false,
    },
  ]);
});

test('still asks a brain server to retire once the background process registered as running it has exited', async () => {
  const supervisor = await startIdle();
  const supervisorPid = supervisor.pid ?? -1;
  registerSupervisor(supervisorPid);
  const serving = await startIdle();
  const servingPid = serving.pid ?? -1;
  registerServing(servingPid, supervisorPid);
  supervisor.kill('SIGKILL');
  await exited(supervisor);
  const { retired } = await sweepRecorded(servingPid);
  expect(retired).toEqual([servingLock]);
});

test('still asks a brain server to retire while only an unrelated background process runs', async () => {
  const unrelated = await startIdle();
  const unrelatedPid = unrelated.pid ?? -1;
  registerSupervisor(unrelatedPid);
  const owner = await startIdle();
  const ownerPid = owner.pid ?? -1;
  registerSupervisor(ownerPid);
  const serving = await startIdle();
  const servingPid = serving.pid ?? -1;
  registerServing(servingPid, ownerPid);
  owner.kill('SIGKILL');
  await exited(owner);
  const { retired } = await sweepRecorded(servingPid);
  expect(readRegisteredProcesses(paths()).map((entry) => entry.pid)).toContain(unrelatedPid);
  expect(retired).toEqual([servingLock]);
});

test('leaves an entry the caller holds unsignalled and reports the reason it gave', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  createHostProcessRegistry(paths(), () => undefined).add(pid, 'folder-sync');
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    { ...fast, signal: (_target, signal) => sent.push(signal) },
    new Set(),
    (entry) =>
      entry.pid === pid
        ? { reason: 'this background process did not stop it', endManually: false }
        : null,
  );
  expect(sent).toEqual([]);
  expect(result.ended).toEqual([]);
  expect(isProcessAlive(pid)).toBe(true);
  expect(result.left).toEqual([
    {
      entry: expect.objectContaining({ pid }),
      reason: 'this background process did not stop it',
      endManually: false,
    },
  ]);
});

test('a registered process whose start time can no longer be read is kept and never reported ended', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  createHostProcessRegistry(paths(), () => undefined).add(pid, 'folder-sync');
  let reads = 0;
  const readStart = (target: number) => (reads++ === 0 ? readRegisteredProcessStart(target) : null);
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    { ...fast, readStart, signal: (_target, signal) => sent.push(signal) },
    new Set(),
  );
  expect(sent).toEqual([]);
  expect(result.ended).toEqual([]);
  expect(isProcessAlive(pid)).toBe(true);
  expect(readRegisteredProcesses(paths()).map((entry) => entry.pid)).toEqual([pid]);
  expect(result.left).toEqual([
    {
      entry: expect.objectContaining({ pid }),
      reason: 'the OS process-start query failed or is unavailable, so it was not signalled',
      endManually: true,
    },
  ]);
});

test('registration logs why a process has no start time', () => {
  const logged: string[] = [];
  createHostProcessRegistry(
    paths(),
    (message) => logged.push(message),
    (_pid, options) => {
      options?.onNativeFailure?.({ kind: 'unavailable', reason: 'the addon was not found' });
      return null;
    },
  ).add(4242, 'folder-sync');
  expect(readRegisteredProcesses(paths())).toMatchObject([{ pid: 4242, osStartedAt: null }]);
  expect(logged).toEqual([
    'folder-sync pid 4242 was registered without a start time, so it cannot be ended as a leftover: the OS process-start query failed or is unavailable (the addon was not found)',
  ]);
});

const TERM_IGNORING_GRANDCHILD = `process.on('SIGTERM', () => {}); const owner = Number(process.env.OK_TEST_OWNER); setInterval(() => { try { process.kill(owner, 0); } catch { process.exit(); } }, 500); process.stdout.write(String(process.pid));`;

async function startUnreapedChild(ignoreTerm = false): Promise<number> {
  const child = ignoreTerm
    ? `spawn(process.execPath, ['-e', ${JSON.stringify(TERM_IGNORING_GRANDCHILD)}], { stdio: ['ignore', 'inherit', 'ignore'] })`
    : "spawn('sleep', ['30'], { stdio: 'ignore' })";
  const announce = ignoreTerm ? '' : "require('node:fs').writeSync(1, String(child.pid));";
  const parent = spawn(
    process.execPath,
    [
      '-e',
      `const { spawn, execFileSync } = require('node:child_process'); const child = ${child}; ${announce} execFileSync('sleep', ['30']);`,
    ],
    {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, OK_TEST_OWNER: String(process.pid) },
    },
  );
  held.push(parent);
  return Number(
    await new Promise<string>((resolve) =>
      parent.stdout?.once('data', (chunk) => resolve(String(chunk))),
    ),
  );
}

test.skipIf(process.platform === 'win32')(
  'a registered process that exits on the signal counts as ended while its parent has not reaped it',
  async () => {
    const pid = await startUnreapedChild();
    createHostProcessRegistry(paths(), () => undefined).add(pid, 'folder-sync');
    const result = await endRegisteredProcesses(paths(), fast, new Set());
    expect(result.left).toEqual([]);
    expect(result.ended.map((entry) => entry.pid)).toEqual([pid]);
    expect(readRegisteredProcesses(paths())).toEqual([]);
  },
);

test.skipIf(process.platform === 'win32')(
  'a leftover that exits on the retire request counts as ended while its parent has not reaped it',
  async () => {
    const pid = await startUnreapedChild();
    registerServer(pid, { projectRoot: null, lockDir: '/projects/notes/.openknowledge/local' });
    const sent: NodeJS.Signals[] = [];
    const result = await endRegisteredProcesses(
      paths(),
      {
        ...fast,
        retireWaitMs: 300,
        lockPid: () => pid,
        retire: async () => {
          process.kill(pid, 'SIGKILL');
          return { kind: 'retired', clean: true, phaseErrors: [] };
        },
        signal: (_target, signal) => sent.push(signal),
      },
      new Set(),
    );
    expect(sent).toEqual([]);
    expect(result.left).toEqual([]);
    expect(result.ended.map((entry) => entry.pid)).toEqual([pid]);
  },
);

test('reports a registered process that is still the same process after SIGKILL as having survived the signal', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  createHostProcessRegistry(paths(), () => undefined).add(pid, 'folder-sync');
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    { ...fast, signal: (_target, signal) => sent.push(signal) },
    new Set(),
  );
  expect(sent).toEqual(['SIGTERM', 'SIGKILL']);
  expect(result.ended).toEqual([]);
  expect(result.left).toEqual([
    {
      entry: expect.objectContaining({ pid }),
      reason: 'it was still running after it was signalled',
      endManually: true,
    },
  ]);
  expect(readRegisteredProcesses(paths()).map((entry) => entry.pid)).toEqual([pid]);
});

test('reports a signal the OS refused with its error code', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  createHostProcessRegistry(paths(), () => undefined).add(pid, 'folder-sync');
  const result = await endRegisteredProcesses(
    paths(),
    {
      ...fast,
      signal: () => {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      },
    },
    new Set(),
  );
  expect(isProcessAlive(pid)).toBe(true);
  expect(result.left).toEqual([
    {
      entry: expect.objectContaining({ pid }),
      reason: 'the SIGTERM signal could not be delivered (EPERM)',
      endManually: true,
    },
  ]);
  expect(readRegisteredProcesses(paths()).map((entry) => entry.pid)).toEqual([pid]);
});

test('says a process was signalled when its start time cannot be re-read afterwards', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  createHostProcessRegistry(paths(), () => undefined).add(pid, 'folder-sync');
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    {
      ...fast,
      readStart: (target) => (sent.length < 1 ? readRegisteredProcessStart(target) : null),
      signal: (_target, signal) => sent.push(signal),
    },
    new Set(),
  );
  expect(sent).toEqual(['SIGTERM']);
  expect(result.left).toEqual([
    {
      entry: expect.objectContaining({ pid }),
      reason:
        'it was signalled, but the OS process-start query failed or is unavailable, so whether it ended is unknown',
      endManually: true,
    },
  ]);
});

test('marks every process it leaves as held, and a record it cannot write does not stop the rest', () => {
  const left = [4241, 4242].map((pid) => ({
    entry: {
      pid,
      kind: 'folder-sync' as const,
      hostPid: 1234,
      osStartedAt: 1,
      startedAt: new Date().toISOString(),
    },
    reason: 'this background process did not stop it',
    endManually: true,
  }));
  ensurePrivateRunDir(paths());
  mkdirSync(join(paths().runDir, 'process-4241.json', 'occupied'), { recursive: true });
  const logged: string[] = [];
  recordLeftRegistered(paths(), left, 999, (message) => logged.push(message));
  expect(logged).toEqual([
    'folder-sync pid 4241 was not ended: this background process did not stop it',
    expect.stringMatching(/^folder-sync pid 4241 was not recorded as held: \S/),
    'folder-sync pid 4242 was not ended: this background process did not stop it',
  ]);
  expect(readRegisteredProcesses(paths())).toEqual([
    expect.objectContaining({
      pid: 4242,
      held: { by: 999, reason: 'this background process did not stop it', endManually: true },
    }),
  ]);
});

function registerFake(pid: number) {
  registerHostProcess(paths(), {
    pid,
    kind: 'folder-sync',
    hostPid: 1234,
    osStartedAt: 42,
    startedAt: new Date().toISOString(),
  });
}

test('a leftover that ignores SIGTERM gets SIGTERM and its whole grace before SIGKILL, even when the start-time query is slow', async () => {
  for (const pid of [900_001, 900_002]) registerFake(pid);
  const dead = new Set<number>();
  const slowStart = () => {
    const until = Date.now() + 150;
    while (Date.now() < until) {}
    return 42;
  };
  const sent: { pid: number; signal: NodeJS.Signals; at: number }[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    {
      termGraceMs: 1_000,
      killWaitMs: 300,
      pollMs: 10,
      readStart: slowStart,
      isAlive: (pid) => !dead.has(pid),
      signal: (pid, signal) => {
        sent.push({ pid, signal, at: Date.now() });
        if (signal === 'SIGKILL') dead.add(pid);
      },
    },
    new Set(),
  );
  for (const pid of [900_001, 900_002]) {
    const mine = sent.filter((entry) => entry.pid === pid);
    expect(mine.map((entry) => entry.signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect((mine[1]?.at ?? 0) - (mine[0]?.at ?? 0)).toBeGreaterThanOrEqual(1_000);
  }
  expect(result.ended.map((entry) => entry.pid).sort()).toEqual([900_001, 900_002]);
});

test('warns about and skips a registry file it cannot parse', () => {
  ensurePrivateRunDir(paths());
  writeFileSync(join(paths().runDir, 'process-77.json'), '{not json', { mode: 0o600 });
  const warned: string[] = [];
  expect(readRegisteredProcesses(paths(), (message) => warned.push(message))).toEqual([]);
  expect(warned).toHaveLength(1);
  expect(warned[0]).toContain('process-77.json');
});

test.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)(
  'keeps sweeping when a registry entry cannot be removed',
  () => {
    for (const pid of [900_003, 900_004]) registerFake(pid);
    const warned: string[] = [];
    try {
      expect(
        liveRegisteredProcesses(
          paths(),
          {
            isAlive: () => {
              chmodSync(paths().runDir, 0o500);
              return false;
            },
            warn: (message) => warned.push(message),
          },
          new Set(),
        ),
      ).toEqual({ verified: [], unverified: [] });
    } finally {
      chmodSync(paths().runDir, 0o700);
    }
    expect(warned).toEqual([
      expect.stringMatching(/^the registry entry for pid 900003 could not be removed: \S/),
      expect.stringMatching(/^the registry entry for pid 900004 could not be removed: \S/),
    ]);
  },
);

test('asks a leftover brain server whose lock still names it to retire, and does not signal it once it has', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  registerServer(pid, { projectRoot: null, lockDir: '/projects/notes/.openknowledge/local' });
  const retired: string[] = [];
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    {
      ...fast,
      lockPid: () => pid,
      retire: async (lockDir) => {
        retired.push(lockDir);
        child.kill('SIGKILL');
        await exited(child);
        return { kind: 'retired', clean: true, phaseErrors: [] };
      },
      signal: (_target, signal) => sent.push(signal),
    },
    new Set(),
  );
  expect(retired).toEqual(['/projects/notes/.openknowledge/local']);
  expect(sent).toEqual([]);
  expect(result.ended.map((entry) => entry.pid)).toEqual([pid]);
  expect(result.left).toEqual([]);
});

test('skips the retire request when the lock names another pid, and signals the leftover instead', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  registerServer(pid, { projectRoot: null, lockDir: '/projects/notes/.openknowledge/local' });
  const retired: string[] = [];
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    {
      ...fast,
      lockPid: () => pid + 1,
      retire: async (lockDir) => {
        retired.push(lockDir);
        return { kind: 'retired', clean: true, phaseErrors: [] };
      },
      signal: (target, signal) => {
        sent.push(signal);
        process.kill(target, signal);
      },
    },
    new Set(),
  );
  await exited(child);
  expect(retired).toEqual([]);
  expect(sent[0]).toBe('SIGTERM');
  expect(result.ended.map((entry) => entry.pid)).toEqual([pid]);
});

function registerRetirable(pid: number) {
  registerHostProcess(paths(), {
    pid,
    kind: 'project-server',
    project: 'notes',
    projectRoot: null,
    lockDir: `/projects/${pid}`,
    hostPid: 1234,
    osStartedAt: 42,
    startedAt: new Date().toISOString(),
  });
}

const retirableDeps = (dead: Set<number>, sent: NodeJS.Signals[]) => ({
  termGraceMs: 200,
  killWaitMs: 200,
  pollMs: 10,
  readStart: () => 42,
  lockPid: (lockDir: string) => Number(lockDir.split('/').pop()),
  isAlive: (pid: number) => !dead.has(pid),
  signal: (pid: number, signal: NodeJS.Signals) => {
    sent.push(signal);
    if (signal === 'SIGKILL') dead.add(pid);
  },
});

test('a leftover that accepts retire and exits later inside the retire window ends with no signal', async () => {
  registerRetirable(900_005);
  const dead = new Set<number>();
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    {
      ...retirableDeps(dead, sent),
      retireWaitMs: 2_000,
      retire: async () => {
        setTimeout(() => dead.add(900_005), 600);
        return { kind: 'retired', clean: true, phaseErrors: [] };
      },
    },
    new Set(),
  );
  expect(sent).toEqual([]);
  expect(result.ended.map((entry) => entry.pid)).toEqual([900_005]);
  expect(result.left).toEqual([]);
});

test('a leftover whose retire times out or overruns is held and reported, never signalled', async () => {
  for (const pid of [900_003, 900_004]) registerRetirable(pid);
  const dead = new Set<number>();
  const sent: NodeJS.Signals[] = [];
  const timeouts: number[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    {
      ...retirableDeps(dead, sent),
      retireWaitMs: 300,
      retire: async (_lockDir, timeoutMs) => {
        timeouts.push(timeoutMs);
        await new Promise((resolve) => setTimeout(resolve, timeoutMs + 200));
        return { kind: 'timeout' };
      },
    },
    new Set(),
  );
  expect(timeouts).toEqual([300, 300]);
  expect(sent).toEqual([]);
  expect(result.ended).toEqual([]);
  expect(result.left.map((left) => left.wait)).toEqual(['retire', 'retire']);
  expect(result.left.map((left) => [left.entry.pid, left.reason, left.endManually])).toEqual([
    [900_003, 'it did not finish retiring within 1 s, so it was not signalled', false],
    [900_004, 'it did not finish retiring within 1 s, so it was not signalled', false],
  ]);
});

test('a slow start-time query does not use up the retire window', async () => {
  registerRetirable(900_006);
  const dead = new Set<number>();
  const sent: NodeJS.Signals[] = [];
  const timeouts: number[] = [];
  await endRegisteredProcesses(
    paths(),
    {
      ...retirableDeps(dead, sent),
      readStart: () => {
        const until = Date.now() + 200;
        while (Date.now() < until) {}
        return 42;
      },
      retireWaitMs: 300,
      retire: async (_lockDir, timeoutMs) => {
        timeouts.push(timeoutMs);
        dead.add(900_006);
        return { kind: 'retired', clean: true, phaseErrors: [] };
      },
    },
    new Set(),
  );
  expect(timeouts).toEqual([300]);
  expect(sent).toEqual([]);
});

test('says why it skipped the retire request for a leftover brain server', async () => {
  registerRetirable(900_007);
  registerRetirable(900_008);
  const dead = new Set<number>();
  const sent: NodeJS.Signals[] = [];
  const warned: string[] = [];
  await endRegisteredProcesses(
    paths(),
    {
      ...retirableDeps(dead, sent),
      lockPid: (lockDir) => (lockDir.endsWith('900007') ? null : 123),
      retire: async () => ({ kind: 'retired', clean: true, phaseErrors: [] }),
      warn: (message) => warned.push(message),
    },
    new Set(),
  );
  expect(warned).toEqual([
    'project-server pid 900007 was not asked to retire: its server lock in /projects/900007 is missing or unreadable, so it will be signalled',
    'project-server pid 900008 was not asked to retire: its server lock in /projects/900008 names pid 123, so it will be signalled',
  ]);
  expect(sent).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL', 'SIGKILL']);
});

test('a brain server registered with its lock folder is asked to retire through its real server lock', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  const lockDir = join(home, 'notes', '.openknowledge', 'local');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'server.lock'), JSON.stringify({ pid, hostname: hostname() }));
  createHostProcessRegistry(paths(), () => undefined).add(pid, 'project-server', {
    alias: 'notes',
    root: null,
    lockDir,
  });
  const retired: string[] = [];
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    {
      ...fast,
      retire: async (dir) => {
        retired.push(dir);
        child.kill('SIGKILL');
        await exited(child);
        return { kind: 'retired', clean: true, phaseErrors: [] };
      },
      signal: (_target, signal) => sent.push(signal),
    },
    new Set(),
  );
  expect(retired).toEqual([lockDir]);
  expect(sent).toEqual([]);
  expect(result.ended.map((entry) => entry.pid)).toEqual([pid]);
});

test.skipIf(process.platform === 'win32')(
  'a leftover that ignores SIGTERM and exits on SIGKILL counts as ended while its parent has not reaped it',
  async () => {
    const pid = await startUnreapedChild(true);
    createHostProcessRegistry(paths(), () => undefined).add(pid, 'folder-sync');
    const sent: NodeJS.Signals[] = [];
    const result = await endRegisteredProcesses(
      paths(),
      {
        ...fast,
        signal: (target, signal) => {
          sent.push(signal);
          process.kill(target, signal);
        },
      },
      new Set(),
    );
    expect(sent).toEqual(['SIGTERM', 'SIGKILL']);
    expect(result.left).toEqual([]);
    expect(result.ended.map((entry) => entry.pid)).toEqual([pid]);
  },
);

test.each([
  {
    outcome: { kind: 'refused', reason: 'rejected', message: 'no' } as const,
    reason: 'it refused the retire request (no), so it was not signalled',
    endManually: true,
    wait: undefined,
  },
  {
    outcome: { kind: 'not-running' } as const,
    reason:
      'its server lock was gone when it was asked to retire, but it was still running, so it was not signalled',
    endManually: true,
    wait: undefined,
  },
  {
    outcome: { kind: 'retired', clean: true, phaseErrors: [] } as const,
    reason: 'it accepted the retire request but was still running, so it was not signalled',
    endManually: false,
    wait: 'retire',
  },
])(
  'a $outcome.kind retire leaves the leftover held, unsignalled, with its own guidance',
  async ({ outcome, reason, endManually, wait }) => {
    registerRetirable(900_011);
    const dead = new Set<number>();
    const sent: NodeJS.Signals[] = [];
    const result = await endRegisteredProcesses(
      paths(),
      { ...retirableDeps(dead, sent), retireWaitMs: 200, retire: async () => outcome },
      new Set(),
    );
    expect(sent).toEqual([]);
    expect(result.ended).toEqual([]);
    expect(result.left).toEqual([
      expect.objectContaining({ reason, endManually, ...(wait === undefined ? {} : { wait }) }),
    ]);
    if (wait === undefined) expect(result.left[0]).not.toHaveProperty('wait');
  },
);

test('the default retire runs against the real server lock and holds a server that cannot be retired safely', async () => {
  const child = await startIdle();
  const pid = child.pid ?? -1;
  const lockDir = join(home, 'docs', '.openknowledge', 'local');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    join(lockDir, 'server.lock'),
    JSON.stringify({ pid, hostname: hostname(), port: 9 }),
  );
  createHostProcessRegistry(paths(), () => undefined).add(pid, 'project-server', {
    alias: 'docs',
    root: null,
    lockDir,
  });
  const sent: NodeJS.Signals[] = [];
  const result = await endRegisteredProcesses(
    paths(),
    { ...fast, retireWaitMs: 1_000, signal: (_target, signal) => sent.push(signal) },
    new Set(),
  );
  expect(sent).toEqual([]);
  expect(result.left).toEqual([
    expect.objectContaining({
      reason:
        'it refused the retire request (The running brain server cannot be stopped safely.), so it was not signalled',
      endManually: true,
    }),
  ]);
});

test('a held entry whose wait kind this build does not know keeps the entry and reads the kind as absent', () => {
  ensurePrivateRunDir(paths());
  writeFileSync(
    join(paths().runDir, 'process-4343.json'),
    JSON.stringify({
      pid: 4343,
      kind: 'project-server',
      project: 'notes',
      hostPid: 99,
      osStartedAt: 7,
      startedAt: new Date().toISOString(),
      held: { by: 99, reason: 'a newer host held it', endManually: false, wait: 'future' },
    }),
    { mode: 0o600 },
  );
  expect(readRegisteredProcesses(paths())).toEqual([
    expect.objectContaining({
      pid: 4343,
      held: { by: 99, reason: 'a newer host held it', endManually: false },
    }),
  ]);
});
