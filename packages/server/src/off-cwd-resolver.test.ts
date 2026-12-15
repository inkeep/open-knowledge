import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainDirOfLockDir, resolveLockDir } from './config/paths.ts';
import {
  createOffCwdResolverDeps,
  type OffCwdCandidate,
  type OffCwdResolverDeps,
  resolveOffCwdTarget,
} from './off-cwd-resolver.ts';
import { acquireServerLock, markServerLockDraining, releaseServerLock } from './server-lock.ts';
import { EPHEMERAL_BRAIN_DIR_PREFIX, seedEphemeralBrainDir } from './single-file-open.ts';

function makeDeps(
  candidates: OffCwdCandidate[],
  realpathMap: Record<string, string> = {},
): OffCwdResolverDeps {
  return {
    discover: async () => candidates.map((c) => c.lockDir),
    inspect: async (lockDir) => candidates.find((c) => c.lockDir === lockDir) ?? null,
    realpath: async (p) => realpathMap[p] ?? p,
  };
}

function candidate(contentDir: string, port: number, alive = true): OffCwdCandidate {
  return {
    lockDir: `${contentDir}/.openknowledge/local`,
    contentDir,
    baseUrl: `http://127.0.0.1:${port}`,
    alive,
  };
}

describe('resolveOffCwdTarget', () => {
  test('matches a target to the one server whose contentDir contains it', async () => {
    const deps = makeDeps([candidate('/repo/feat-a', 5101), candidate('/repo/feat-b', 5102)]);
    const r = await resolveOffCwdTarget('/repo/feat-b/specs/foo.md', deps);
    expect(r).toEqual({ baseUrl: 'http://127.0.0.1:5102', path: 'specs/foo.md' });
  });

  test('longest-prefix wins: nested worktree beats its parent checkout', async () => {
    const deps = makeDeps([candidate('/repo', 5100), candidate('/repo/.claude/worktrees/b', 5102)]);
    const r = await resolveOffCwdTarget('/repo/.claude/worktrees/b/docs/x.md', deps);
    expect(r?.baseUrl).toBe('http://127.0.0.1:5102');
    expect(r?.path).toBe('docs/x.md');
  });

  test('dead servers are skipped (liveness gate)', async () => {
    const deps = makeDeps([
      candidate('/repo/feat-b', 5102, false),
      candidate('/repo/feat-a', 5101, true),
    ]);
    const r = await resolveOffCwdTarget('/repo/feat-b/specs/foo.md', deps);
    expect(r).toBeNull();
  });

  test('live shorter-prefix wins over a dead longer-prefix match (liveness gates before longest-prefix)', async () => {
    const deps = makeDeps([candidate('/repo', 5101, true), candidate('/repo/feat-b', 5102, false)]);
    const r = await resolveOffCwdTarget('/repo/feat-b/specs/foo.md', deps);
    expect(r).toEqual({ baseUrl: 'http://127.0.0.1:5101', path: 'feat-b/specs/foo.md' });
  });

  test('no server contains the target → null (caller ensures/refuses)', async () => {
    const deps = makeDeps([candidate('/repo/feat-a', 5101)]);
    const r = await resolveOffCwdTarget('/somewhere/else/notes.md', deps);
    expect(r).toBeNull();
  });

  test('symlinked target is realpath-resolved before matching', async () => {
    const deps = makeDeps([candidate('/repo/feat-b', 5102)], {
      '/link/notes.md': '/repo/feat-b/notes.md',
    });
    const r = await resolveOffCwdTarget('/link/notes.md', deps);
    expect(r).toEqual({ baseUrl: 'http://127.0.0.1:5102', path: 'notes.md' });
  });

  test('a doc at the contentDir root resolves to its file name', async () => {
    const deps = makeDeps([candidate('/proj', 5104)]);
    const r = await resolveOffCwdTarget('/proj/README.md', deps);
    expect(r).toEqual({ baseUrl: 'http://127.0.0.1:5104', path: 'README.md' });
  });

  test('an inspect failure on one candidate does not sink the resolution', async () => {
    const good = candidate('/repo/feat-b', 5102);
    const deps: OffCwdResolverDeps = {
      discover: async () => ['/bad/.openknowledge/local', good.lockDir],
      inspect: async (d) => {
        if (d === '/bad/.openknowledge/local') throw new Error('stat failed');
        return good;
      },
      realpath: async (p) => p,
    };
    const r = await resolveOffCwdTarget('/repo/feat-b/x.md', deps);
    expect(r?.baseUrl).toBe('http://127.0.0.1:5102');
  });
});

function previewOrigin(port: number): string {
  return `http://127.0.0.1:${port}`;
}

function bindPreviewLock(
  lockDir: string,
  folder: string,
  port: number,
  capabilities: string[] = ['http', 'ws', 'ui'],
): string {
  acquireServerLock(lockDir, {
    port,
    url: port > 0 ? previewOrigin(port) : undefined,
    worktreeRoot: folder,
    capabilities,
  });
  onTestFinished(() => releaseServerLock(lockDir));
  return lockDir;
}

function useCloudHome(root: string): void {
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('USERPROFILE', join(root, 'home'));
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  onTestFinished(() => vi.unstubAllEnvs());
}

describe('createOffCwdResolverDeps', () => {
  test('previews a page served by a folder, single-file session or named project', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'off-cwd-inspect-')));
    const session = mkdtempSync(join(tmpdir(), EPHEMERAL_BRAIN_DIR_PREFIX));
    try {
      useCloudHome(root);
      const brain = join(root, 'project');
      mkdirSync(brain);
      const loose = join(root, 'loose');
      mkdirSync(loose);
      seedEphemeralBrainDir(session, loose);
      const named = join(root, 'home', '.openknowledge-cloud', 'projects', 'notes');
      const lockDirs = [
        bindPreviewLock(resolveLockDir(brain), brain, 5101),
        bindPreviewLock(resolveLockDir(session), session, 5102),
        bindPreviewLock(named, named, 5103),
      ];
      const deps = { ...createOffCwdResolverDeps(), discover: async () => lockDirs };
      for (const [folder, port] of [
        [brain, 5101],
        [loose, 5102],
        [named, 5103],
      ] as const) {
        writeFileSync(join(folder, 'page.md'), '# Page');
        expect(await resolveOffCwdTarget(join(folder, 'page.md'), deps)).toEqual({
          baseUrl: previewOrigin(port),
          path: 'page.md',
        });
      }
    } finally {
      rmSync(session, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a draining, non-UI or not-yet-listening server leaves its pages to the server around it', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'off-cwd-inspect-')));
    try {
      useCloudHome(root);
      const outer = join(root, 'outer');
      const draining = join(outer, 'draining');
      const headless = join(outer, 'headless');
      const starting = join(outer, 'starting');
      for (const folder of [draining, headless, starting]) mkdirSync(folder, { recursive: true });
      const lockDirs = [
        bindPreviewLock(resolveLockDir(outer), outer, 5201),
        bindPreviewLock(resolveLockDir(draining), draining, 5202),
        bindPreviewLock(resolveLockDir(headless), headless, 5203, ['http']),
        bindPreviewLock(resolveLockDir(starting), starting, 0),
      ];
      markServerLockDraining(resolveLockDir(draining));
      const deps = { ...createOffCwdResolverDeps(), discover: async () => lockDirs };
      for (const folder of [draining, headless, starting]) {
        writeFileSync(join(folder, 'page.md'), '# Page');
        expect(await resolveOffCwdTarget(join(folder, 'page.md'), deps)).toEqual({
          baseUrl: previewOrigin(5201),
          path: `${relative(outer, folder)}/page.md`,
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a record found inside a folder claims only that folder, whatever folder it names', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'off-cwd-inspect-')));
    try {
      useCloudHome(root);
      const owner = join(root, 'owner');
      const named = join(root, 'named');
      for (const folder of [owner, named]) {
        mkdirSync(folder);
        writeFileSync(join(folder, 'page.md'), '# Page');
      }
      const lockDir = bindPreviewLock(join(owner, '.openknowledge', 'local'), named, 5301);
      const deps = { ...createOffCwdResolverDeps(), discover: async () => [lockDir] };
      expect(await resolveOffCwdTarget(join(owner, 'page.md'), deps)).toEqual({
        baseUrl: previewOrigin(5301),
        path: 'page.md',
      });
      expect(await resolveOffCwdTarget(join(named, 'page.md'), deps)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a project folder serves itself even when it holds a single-file session record', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'off-cwd-inspect-')));
    try {
      const brain = join(root, 'project');
      const elsewhere = join(root, 'elsewhere');
      mkdirSync(elsewhere);
      seedEphemeralBrainDir(brain, elsewhere);
      const lockDir = bindPreviewLock(join(brain, '.openknowledge', 'local'), brain, 5101);
      const { inspect } = createOffCwdResolverDeps();
      expect((await inspect(lockDir))?.contentDir).toBe(brain);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('brainDirOfLockDir', () => {
  test('walks up from <projectDir>/.openknowledge/local to <projectDir>', () => {
    expect(brainDirOfLockDir('/repo/feat-a/.openknowledge/local')).toBe('/repo/feat-a');
  });

  test.each(['/home/projects/notes', '/home/projects/local'])(
    'a named brain keeps its lock in its own directory: %s',
    (directory) => {
      expect(brainDirOfLockDir(directory)).toBe(directory);
    },
  );
});
