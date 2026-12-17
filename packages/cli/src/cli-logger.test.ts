import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { closeCliLogger, getCliLogger, initCliLogger, logCliPhase } from './cli-logger.ts';

type CpuInfo = ReturnType<typeof import('node:os').cpus>[number];

const hostCounters = vi.hoisted(() => ({ queue: [] as CpuInfo[][] }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, cpus: () => hostCounters.queue.shift() ?? actual.cpus() };
});

const cleanups: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}
function readCliLog(home: string): Record<string, unknown>[] {
  const logs = join(openKnowledgeUserHomeDir(home), 'logs');
  const [file] = readdirSync(logs).filter((name) => name.startsWith('cli.'));
  return readFileSync(join(logs, String(file)), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
function cpu(times: Partial<CpuInfo['times']>): CpuInfo {
  return {
    model: 'test',
    speed: 1,
    times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0, ...times },
  };
}
afterEach(async () => {
  await closeCliLogger();
  hostCounters.queue.length = 0;
  vi.unstubAllEnvs();
  for (const d of cleanups.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('cli phase marks', () => {
  test('a phase reached before the logger starts is written after the start line with the time it was reached, and later phases are written at once', () => {
    const home = tmp('ok-log-home-');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_LOG_LEVEL', 'info');
    const before = performance.now();
    logCliPhase('modules-loaded');
    const after = performance.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);

    initCliLogger({ command: 'start', cwd: home });
    logCliPhase('folder-host-loaded');

    const lines = readCliLog(home);
    expect(lines.map((line) => line.phase ?? line.msg)).toEqual([
      'cli command started',
      'modules-loaded',
      'folder-host-loaded',
    ]);
    expect(lines[0]?.processStartedAt).toBe(new Date(performance.timeOrigin).toISOString());
    const reached = lines[1]?.sinceProcessStartMs as number;
    expect(reached).toBeGreaterThanOrEqual(Math.floor(before));
    expect(reached).toBeLessThanOrEqual(Math.ceil(after));
    expect(lines[2]?.sinceProcessStartMs as number).toBeGreaterThanOrEqual(reached);
    const cpuAt = (index: number) =>
      (lines[index]?.cpuUserMs as number) + (lines[index]?.cpuSystemMs as number);
    for (const [index, line] of lines.entries()) {
      expect(line.cpuSincePreviousMs).toBeGreaterThanOrEqual(0);
      expect(cpuAt(index)).toBeLessThanOrEqual(
        ((line.sinceProcessStartMs as number) + 1) * availableParallelism(),
      );
      expect(line.hostCpuCount ?? 1).toBeGreaterThanOrEqual(1);
      expect(line.hostBusyMsSincePrevious ?? 0).toBeGreaterThanOrEqual(0);
      expect(line.hostIdleMsSincePrevious ?? 0).toBeGreaterThanOrEqual(0);
      expect(line.hostBusyPercentSincePrevious ?? 0).toBeGreaterThanOrEqual(0);
      expect(line.hostBusyPercentSincePrevious ?? 100).toBeLessThanOrEqual(100);
    }
    expect(
      Math.abs((lines[0]?.cpuSincePreviousMs as number) - (cpuAt(0) - cpuAt(1))),
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs((lines[2]?.cpuSincePreviousMs as number) - (cpuAt(2) - cpuAt(0))),
    ).toBeLessThanOrEqual(2);
    expect(lines[0]?.hostBaselineSinceProcessStartMs as number).toBeLessThanOrEqual(reached);
    const wallBetween = (later: number, earlier: number) =>
      (lines[later]?.sinceProcessStartMs as number) -
      (lines[earlier]?.sinceProcessStartMs as number);
    expect(lines[1]?.wallSincePreviousMs as number).toBeLessThanOrEqual(reached);
    expect(lines[0]?.wallSincePreviousMs as number).toBeGreaterThanOrEqual(wallBetween(0, 1) - 1);
    expect(lines[0]?.wallSincePreviousMs as number).toBeGreaterThanOrEqual(5);
    expect(
      Math.abs((lines[2]?.wallSincePreviousMs as number) - wallBetween(2, 0)),
    ).toBeLessThanOrEqual(1);
  });

  test('closeCliLogger flushes and releases the active logger so the logs directory can be removed cleanly', async () => {
    const home = tmp('ok-log-close-');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_LOG_LEVEL', 'info');
    initCliLogger({ command: 'uninstall', cwd: home });
    expect(getCliLogger()).toBeDefined();

    await closeCliLogger();

    expect(getCliLogger()).toBeUndefined();
    rmSync(openKnowledgeUserHomeDir(home), { recursive: true, force: true });
  });

  test('host load is the busy share of the summed per-CPU counters, a window they did not advance in carries no share, and a host reporting no CPUs carries no host fields', async () => {
    const home = tmp('ok-log-host-');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_LOG_LEVEL', 'info');
    vi.resetModules();
    await import('@inkeep/openknowledge-server');
    const baseline = [
      cpu({ user: 100, nice: 10, sys: 50, irq: 5, idle: 835 }),
      cpu({ user: 200, idle: 800 }),
    ];
    const afterFirstStep = [
      cpu({ user: 120, nice: 20, sys: 65, irq: 10, idle: 885 }),
      cpu({ user: 210, idle: 890 }),
    ];
    hostCounters.queue.push(baseline, afterFirstStep, afterFirstStep, []);
    const fresh = await import('./cli-logger.ts');

    fresh.logCliPhase('first-step');
    fresh.initCliLogger({ command: 'start', cwd: home });
    fresh.logCliPhase('no-counters');

    expect(hostCounters.queue).toEqual([]);
    const lines = readCliLog(home);
    expect(lines.map((line) => line.phase ?? line.msg)).toEqual([
      'cli command started',
      'first-step',
      'no-counters',
    ]);
    expect(lines[1]).toMatchObject({
      hostCpuCount: 2,
      hostBusyMsSincePrevious: 60,
      hostIdleMsSincePrevious: 140,
      hostBusyPercentSincePrevious: 30,
    });
    expect(lines[0]).toMatchObject({
      hostCpuCount: 2,
      hostBusyMsSincePrevious: 0,
      hostIdleMsSincePrevious: 0,
    });
    expect(lines[0]).not.toHaveProperty('hostBusyPercentSincePrevious');
    for (const field of [
      'hostCpuCount',
      'hostBusyMsSincePrevious',
      'hostIdleMsSincePrevious',
      'hostBusyPercentSincePrevious',
    ]) {
      expect(lines[2]).not.toHaveProperty(field);
    }
  });
});
