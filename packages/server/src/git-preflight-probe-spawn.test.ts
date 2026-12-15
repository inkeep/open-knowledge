import type { SpawnSyncReturns } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const spawnSyncMock = vi.hoisted(() => vi.fn());
const existsSyncMock = vi.hoisted(() => vi.fn(() => false));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: spawnSyncMock };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: existsSyncMock };
});

const { detectGit, fallbackPaths } = await import('./git-preflight.ts');

function spawnError(code: string): SpawnSyncReturns<string> {
  const error = Object.assign(new Error(`spawnSync git ${code}`), { code });
  return { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error };
}

function exited(status: number, stdout: string): SpawnSyncReturns<string> {
  return { pid: 1, output: [], stdout, stderr: '', status, signal: null };
}

function timedOut(): SpawnSyncReturns<string> {
  const error = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });
  return { pid: 1, output: [], stdout: '', stderr: '', status: null, signal: 'SIGTERM', error };
}

function probeOfMissingGit() {
  const detection = detectGit();
  if (detection.ok) throw new Error(`detectGit found ${detection.resolvedPath}`);
  return detection.probe;
}

describe('detectGit probe reasons with a stubbed spawn', () => {
  afterEach(() => {
    spawnSyncMock.mockReset();
    existsSyncMock.mockReset();
    existsSyncMock.mockReturnValue(false);
    vi.unstubAllEnvs();
  });

  test('the PATH probe starts git by its absolute path', () => {
    spawnSyncMock.mockReturnValue(exited(0, 'git version 2.45.1\n'));
    const detected = detectGit();
    const [command] = spawnSyncMock.mock.calls[0] as [string];
    expect(isAbsolute(command)).toBe(true);
    expect(detected).toMatchObject({ source: 'PATH', resolvedPath: command });
  });

  test('a git on PATH that cannot be launched is spawn-failed, not enoent', () => {
    spawnSyncMock.mockReturnValue(spawnError('EACCES'));
    expect(probeOfMissingGit()).toEqual({ path: 'spawn-failed', fallback: null });
  });

  test('a timed-out git probe is recorded as a timeout, not as a missing git', () => {
    spawnSyncMock.mockReturnValue(timedOut());
    expect(probeOfMissingGit()).toEqual({ path: 'timeout', fallback: null });
  });

  test('a timed-out fallback probe is recorded as a timeout, not as a missing git', (ctx) => {
    const [candidate] = fallbackPaths(process.platform);
    ctx.skip(candidate === undefined, 'this platform has no fallback git candidates');
    existsSyncMock.mockImplementation((path: unknown) => path === candidate);
    vi.stubEnv('PATH', '');
    spawnSyncMock.mockReturnValue(timedOut());
    expect(probeOfMissingGit()).toEqual({ path: 'enoent', fallback: 'timeout' });
  });

  test('timeout evidence survives a later fallback failure', (ctx) => {
    const candidates = fallbackPaths(process.platform);
    const first = candidates[0];
    const second = candidates[1];
    ctx.skip(
      first === undefined || second === undefined,
      'this platform has too few fallback candidates',
    );
    existsSyncMock.mockImplementation((path: unknown) => path === first || path === second);
    vi.stubEnv('PATH', '');
    spawnSyncMock.mockImplementation((command: string) =>
      command === first ? timedOut() : exited(1, ''),
    );
    expect(probeOfMissingGit()).toEqual({ path: 'enoent', fallback: 'timeout' });
  });

  test('a failing fallback candidate records its own reason', (ctx) => {
    const [candidate] = fallbackPaths(process.platform);
    ctx.skip(candidate === undefined, 'this platform has no fallback git candidates');
    existsSyncMock.mockImplementation((path: unknown) => path === candidate);
    vi.stubEnv('PATH', '');
    spawnSyncMock.mockReturnValue(exited(1, ''));
    expect(probeOfMissingGit()).toEqual({ path: 'enoent', fallback: 'nonzero' });
    expect(spawnSyncMock).toHaveBeenCalledWith(candidate, ['--version'], expect.anything());
  });
});
