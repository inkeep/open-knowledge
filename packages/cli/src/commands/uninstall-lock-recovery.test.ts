import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  getMachineId,
  isProcessAlive,
  type LockProcessScan,
  scanLockProcesses,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { hasLsof } from '../../../../test-support/capabilities.test-helper.ts';
import {
  buildUninstallPlan,
  folderCleanupOps,
  type RunRemovalDeps,
  runRemoval,
} from './removal-plan.ts';
import { runUninstall } from './uninstall.ts';

describe.skipIf(process.platform === 'win32')('uninstall lock recovery in an isolated home', () => {
  let root: string;
  const children: ChildProcess[] = [];
  let observedScan:
    | { candidates: LockProcessScan['candidates']; livePidsAtScanTime: number[] }
    | undefined;
  beforeEach(() => {
    vi.stubEnv('XDG_CONFIG_HOME', undefined);
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-uninstall-recovery-')));
    observedScan = undefined;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const child of children.splice(0)) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
    expect(existsSync(root)).toBe(false);
  });
  function write(path: string, bytes: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  async function scanCandidatesWithoutHostUncertainty(): Promise<LockProcessScan> {
    const { candidates } = await scanLockProcesses();
    observedScan = {
      candidates,
      livePidsAtScanTime: children.flatMap((child) =>
        child.pid !== undefined && isProcessAlive(child.pid) ? [child.pid] : [],
      ),
    };
    return { candidates, unavailable: [] };
  }
  async function childServer(brain: string) {
    const child = spawn(
      process.execPath,
      [
        '-e',
        "process.title = 'open-knowledge-server fixture'; process.send('ready'); setInterval(() => {}, 1000)",
      ],
      { cwd: brain, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    children.push(child);
    await once(child, 'message');
    if (child.pid === undefined) throw new Error('Fixture failed to start');
    return child;
  }
  test.each([false, true])(
    'cleans global state with mixed lock residue (folders selected=%s)',
    async (selected) => {
      const home = join(root, 'home');
      const settings = join(home, 'Library', 'Application Support', 'OpenKnowledge', 'state.json');
      const skill = join(home, '.openknowledge', 'skills', 'mine', 'SKILL.md');
      write(settings, '{"recentProjects":[]}');
      write(join(home, '.openknowledge', 'auth.yml'), 'fixture auth');
      write(skill, '# My skill');
      write(
        join(home, '.zshrc'),
        'export EDITOR=vim\n# >>> open-knowledge cli >>>\nmanaged\n# <<< open-knowledge cli <<<\n',
      );
      const kinds = ['valid', 'absent', 'stale', 'pid-only', 'malformed', 'zero', 'one'];
      const brains = kinds.map((kind) => join(root, kind));
      const locks: string[] = [];
      let livePid: number | undefined;
      for (const [index, brain] of brains.entries()) {
        const kind = kinds[index];
        write(join(brain, 'notes.md'), '# Keep my notes');
        write(join(brain, '.openknowledge', 'config.yml'), '{}');
        const lockDir = join(brain, '.openknowledge', 'local');
        mkdirSync(lockDir);
        locks.push(lockDir);
        if (kind === 'absent') continue;
        let raw = 'not json';
        if (kind === 'valid' || kind === 'stale' || kind === 'pid-only') {
          const child = await childServer(brain);
          if (kind === 'stale' || kind === 'pid-only') {
            const exited = once(child, 'exit');
            child.kill('SIGTERM');
            await exited;
          } else livePid = child.pid;
          raw = JSON.stringify({
            pid: child.pid,
            ...(kind === 'pid-only' ? {} : { hostname: hostname(), machineId: getMachineId() }),
            port: 0,
            startedAt: new Date().toISOString(),
          });
        } else if (kind === 'zero' || kind === 'one') {
          raw = JSON.stringify({
            pid: kind === 'zero' ? 0 : 1,
            hostname: hostname(),
          });
        }
        write(join(lockDir, 'server.lock'), raw);
      }
      const result = await runUninstall({
        home,
        cwd: root,
        platform: 'darwin',
        env: {},
        yes: true,
        json: true,
        deps: {
          discoverLockDirs: async () => locks,
          resolveRecentBrains: async () => (selected ? brains : []),
          detectInstallMethods: () => [],
          runRemovalDeps: {
            clearToken: async () => ({ touched: [] }),
            clearHostSignIn: async () => ({ removed: 0 }),
            scanProcesses: scanCandidatesWithoutHostUncertainty,
          },
        },
      });
      expect(result.exitCode, result.message).toBe(0);
      const json = JSON.parse(result.message);
      expect(json.failed).toEqual([]);
      expect(
        json.skipped.filter((item: { kind: string }) => item.kind === 'stop-server'),
      ).toHaveLength(selected ? 10 : 5);
      expect(
        json.removed.filter((item: { kind: string }) => item.kind === 'stop-server'),
      ).toHaveLength(selected ? 2 : 1);
      expect(existsSync(settings)).toBe(false);
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(false);
      expect(readFileSync(skill, 'utf8')).toBe('# My skill');
      expect(readFileSync(join(home, '.zshrc'), 'utf8')).toBe('export EDITOR=vim\n');
      if (livePid === undefined) throw new Error('Missing live fixture PID');
      expect(isProcessAlive(livePid)).toBe(false);
      for (const brain of brains) {
        expect(readFileSync(join(brain, 'notes.md'), 'utf8')).toBe('# Keep my notes');
        expect(existsSync(join(brain, '.openknowledge', 'config.yml'))).toBe(!selected);
      }
      if (!selected)
        expect(
          readFileSync(join(root, 'malformed', '.openknowledge', 'local', 'server.lock'), 'utf8'),
        ).toBe('not json');
    },
  );

  test('folder cleanup removes selected brain state after harmless invalid residue', async () => {
    const brain = join(root, 'project');
    write(join(brain, '.openknowledge', 'local', 'server.lock'), 'not json');
    write(join(brain, 'notes.md'), '# Keep');
    const outcome = await runRemoval(
      { ops: folderCleanupOps(brain, join(root, 'home')) },
      {
        scanProcesses: scanCandidatesWithoutHostUncertainty,
      },
    );
    expect(outcome.failed).toEqual([]);
    expect(outcome.results[0]).toMatchObject({
      status: 'skipped',
      detail: expect.stringContaining('No server was stopped'),
    });
    expect(existsSync(join(brain, '.openknowledge'))).toBe(false);
    expect(readFileSync(join(brain, 'notes.md'), 'utf8')).toBe('# Keep');
  });

  test('refuses a dep set that supplies both stopServer and scanProcesses', async () => {
    const brain = join(root, 'project');
    const lockPath = join(brain, '.openknowledge', 'local', 'server.lock');
    write(lockPath, 'not json');
    write(join(brain, 'notes.md'), '# Keep');
    const contradictory = {
      stopServer: async () => ({ stopped: 0, failed: [] }),
      scanProcesses: scanCandidatesWithoutHostUncertainty,
    } as unknown as RunRemovalDeps;
    await expect(
      runRemoval({ ops: folderCleanupOps(brain, join(root, 'home')) }, contradictory),
    ).rejects.toThrow(/scanProcesses only parameterizes the default stopServer/);
    expect(observedScan).toBeUndefined();
    expect(readFileSync(lockPath, 'utf8')).toBe('not json');
    expect(readFileSync(join(brain, 'notes.md'), 'utf8')).toBe('# Keep');
  });

  test.each(
    (['global', 'selected', 'selected-reversed', 'folder-only', 'global-legacy'] as const).flatMap(
      (scope) => [0, 99999999].map((pid) => ({ scope, pid })),
    ),
  )('retains foreign brain state while applying $scope with PID $pid', async ({ scope, pid }) => {
    const home = join(root, 'home');
    const settings = join(home, '.openknowledge', 'config.yml');
    const brain = join(root, 'foreign-project');
    const lockDir = scope.endsWith('legacy')
      ? join(brain, '.openknowledge')
      : join(brain, '.openknowledge', 'local');
    const lockPath = join(lockDir, 'server.lock');
    const raw = JSON.stringify({ pid, hostname: 'remote-host', port: 5173 });
    write(lockPath, raw);
    write(join(brain, 'notes.md'), '# Keep');
    write(settings, '{}');
    const plan = scope.startsWith('folder-only')
      ? { ops: folderCleanupOps(brain, home) }
      : buildUninstallPlan({
          home,
          platform: 'darwin',
          env: {},
          host: 'github.com',
          lockDirs: [lockDir],
          markers: [],
          selectedBrainRoots: scope.startsWith('global') ? [] : [brain],
          purgeContent: false,
        });
    if (scope === 'selected-reversed') plan.ops.reverse();
    const outcome = await runRemoval(plan, {
      clearToken: async () => ({ touched: [] }),
      clearHostSignIn: async () => ({ removed: 0 }),
      scanProcesses: scanCandidatesWithoutHostUncertainty,
    });
    if (scope.startsWith('global')) {
      expect(outcome.failed).toEqual([]);
      expect(outcome.results[0]).toMatchObject({
        status: 'skipped',
        detail: expect.stringContaining('foreign-owned'),
      });
      expect(existsSync(settings)).toBe(false);
    } else {
      expect(outcome.failed.some((r) => r.detail?.includes('owning machine'))).toBe(true);
      expect(existsSync(settings)).toBe(true);
    }
    expect(readFileSync(lockPath, 'utf8')).toBe(raw);
    expect(readFileSync(join(brain, 'notes.md'), 'utf8')).toBe('# Keep');
  });

  test.for([
    { associated: false, unrecorded: false },
    { associated: true, unrecorded: false },
    { associated: false, unrecorded: true },
    { associated: true, unrecorded: true },
  ])(
    'retains a live foreign or unverified lock (associated=$associated, unrecorded=$unrecorded)',
    async ({ associated, unrecorded }, ctx) => {
      ctx.skip(!hasLsof, 'the product inspects processes with lsof');
      const home = join(root, 'home');
      const settings = join(home, '.openknowledge', 'config.yml');
      const brain = join(root, 'foreign-project');
      const otherBrain = join(root, 'other-project');
      write(join(brain, 'notes.md'), '# Keep');
      mkdirSync(otherBrain);
      write(settings, '{}');
      const child = await childServer(associated ? brain : otherBrain);
      const lockDir = join(brain, '.openknowledge', 'local');
      const raw = JSON.stringify({
        pid: child.pid,
        ...(unrecorded ? {} : { hostname: 'remote-host' }),
      });
      write(join(lockDir, 'server.lock'), raw);
      const plan = buildUninstallPlan({
        home,
        platform: 'darwin',
        env: {},
        host: 'github.com',
        lockDirs: [lockDir],
        markers: [],
        selectedBrainRoots: [],
        purgeContent: false,
      });
      const outcome = await runRemoval(plan, {
        clearToken: async () => ({ touched: [] }),
        clearHostSignIn: async () => ({ removed: 0 }),
        scanProcesses: scanCandidatesWithoutHostUncertainty,
      });
      const scanned = observedScan;
      if (scanned === undefined)
        throw new Error('The injected process scan never ran, so lock discovery went unverified');
      expect(
        scanned.livePidsAtScanTime,
        'no fixture server was alive at scan time, so discovery is unverifiable',
      ).not.toHaveLength(0);
      expect(
        scanned.candidates.map((candidate) => candidate.pid),
        'process discovery missed the live fixture server',
      ).toEqual(expect.arrayContaining(scanned.livePidsAtScanTime));
      if (associated) {
        expect(outcome.failed.some((r) => r.detail?.includes('live process candidates'))).toBe(
          true,
        );
        expect(existsSync(settings)).toBe(true);
      } else {
        expect(outcome.failed).toEqual([]);
        expect(existsSync(settings)).toBe(false);
      }
      if (child.pid === undefined) throw new Error('Missing child PID');
      expect(isProcessAlive(child.pid)).toBe(true);
      expect(readFileSync(join(lockDir, 'server.lock'), 'utf8')).toBe(raw);
    },
  );
});
