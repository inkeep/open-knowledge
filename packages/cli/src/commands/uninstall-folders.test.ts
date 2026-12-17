import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  brainLocatorFileName,
  currentDesktopProduct,
  type DesktopProductName,
} from '@inkeep/openknowledge-core';
import {
  brainStateRoot,
  folderOfBrainState,
  recordBrainStateFolder,
} from '@inkeep/openknowledge-core/brain-discovery';
import { openLocalBrain } from '@inkeep/openknowledge-local-brain';
import {
  initContent,
  isProjectRoot,
  MCP_SERVER_NAME,
  resolveLockDir,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { buildManagedServerEntry } from './editors.ts';
import { runUninstall, type UninstallOptions } from './uninstall.ts';

let ownEntry: ReturnType<typeof buildManagedServerEntry>;

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  ownEntry = buildManagedServerEntry({ mode: 'published' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function seedHome(): string {
  return mkdtempSync(join(tmpdir(), 'ok-cleanup-home-'));
}

function seedBrain(home: string): string {
  const dir = mkdtempSync(join(home, 'ok-cleanup-'));
  write(join(dir, '.openknowledge', 'config.yml'), '');
  mkdirSync(join(dir, '.openknowledge', 'local'), { recursive: true });
  write(
    join(dir, '.mcp.json'),
    `${JSON.stringify({ mcpServers: { mine: { command: 'x' }, [MCP_SERVER_NAME]: ownEntry } }, null, 2)}\n`,
  );
  write(join(dir, '.claude', 'skills', 'openknowledge', 'SKILL.md'), '# ok\n');
  write(join(dir, 'notes.md'), '# my notes\n');
  return dir;
}

function cleanFolder(opts: UninstallOptions & { home: string; cwd: string }) {
  return runUninstall({
    brainPaths: [opts.cwd],
    env: {},
    ...opts,
    deps: {
      discoverLockDirs: async () => [],
      detectInstallMethods: () => [],
      probeClients: async () => null,
      runRemovalDeps: {
        stopBackgroundHost: async () => ({ kind: 'not-running' }),
        clearToken: async () => ({ touched: [] }),
        clearHostSignIn: async () => ({ removed: 0 }),
        stopServer: async () => ({ stopped: 0, failed: [] }),
        ...opts.deps?.runRemovalDeps,
      },
    },
  });
}

test('tries every selected folder after an integration failure and keeps global settings for retry', async () => {
  const home = seedHome();
  try {
    const broken = seedBrain(home);
    const other = seedBrain(home);
    const untouched = seedBrain(home);
    const global = join(home, '.openknowledge', 'global.yml');
    const integration = join(home, '.mcp.json');
    write(global, 'keep');
    write(integration, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: ownEntry } }));
    write(join(broken, '.cursor', 'mcp.json'), '{broken');
    const result = await cleanFolder({
      home,
      cwd: untouched,
      brainPaths: [broken, other],
      yes: true,
    });
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('Folder cleanup failed');
    expect(result.message).toContain('Global cleanup skipped');
    expect(result.message).toContain(broken);
    expect(existsSync(join(broken, '.openknowledge'))).toBe(true);
    expect(existsSync(join(other, '.openknowledge'))).toBe(false);
    expect(existsSync(join(untouched, '.openknowledge'))).toBe(true);
    expect(readFileSync(global, 'utf8')).toBe('keep');
    expect(readFileSync(integration, 'utf8')).toContain(MCP_SERVER_NAME);
    expect(result.message).toContain('Omit folders already cleaned');
    write(join(broken, '.cursor', 'mcp.json'), '{}');
    const retry = await cleanFolder({ home, cwd: untouched, brainPaths: [broken], yes: true });
    expect(retry.exitCode).toBe(0);
    expect(existsSync(join(broken, '.openknowledge'))).toBe(false);
    expect(existsSync(global)).toBe(false);
    expect(existsSync(join(untouched, '.openknowledge'))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('refuses home, its aliases and invalid paths without falling back to global uninstall', async () => {
  const home = seedHome();
  try {
    const global = join(home, '.openknowledge', 'global.yml');
    write(global, 'keep');
    const alias = join(home, 'alias');
    symlinkSync(home, alias, 'junction');
    const cwd = seedBrain(home);
    write(join(cwd, 'invalid', '.openknowledge'), 'unrelated file');
    for (const path of [home, alias, '', 'missing', 'invalid']) {
      const result = await cleanFolder({ home, cwd, brainPaths: [path], yes: true });
      expect(result.exitCode).not.toBe(0);
      expect(readFileSync(global, 'utf8')).toBe('keep');
      expect(existsSync(join(cwd, '.openknowledge'))).toBe(true);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')(
  'reports a failed state lookup and keeps global settings',
  async () => {
    const home = seedHome();
    try {
      const global = join(home, '.openknowledge', 'global.yml');
      write(global, 'keep');
      const loop = join(home, 'loop');
      symlinkSync(loop, loop);
      const result = await cleanFolder({
        home,
        cwd: home,
        brainPaths: [loop],
        yes: true,
        json: true,
      });
      expect(result.exitCode).toBe(64);
      const { message } = JSON.parse(result.message);
      expect(message).toContain('ELOOP');
      expect(message).toContain(join(loop, '.openknowledge'));
      expect(message).toContain('Global cleanup skipped');
      expect(readFileSync(global, 'utf8')).toBe('keep');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('a stale selection blocks global cleanup but still cleans a valid selection', async () => {
  const home = seedHome();
  try {
    const cwd = seedBrain(home);
    const settings = join(home, '.openknowledge', 'global.yml');
    write(settings, 'keep');
    const preview = await cleanFolder({
      home,
      cwd,
      brainPaths: ['missing', cwd],
      dryRun: true,
      json: true,
    });
    expect(preview.exitCode).toBe(64);
    const plan = JSON.parse(preview.message);
    expect(plan).toMatchObject({ scope: 'uninstall', mode: 'dry-run' });
    expect(plan.planned).toContainEqual(
      expect.objectContaining({ kind: 'refuse-folder', label: expect.stringContaining('missing') }),
    );
    expect(plan.planned).toContainEqual(
      expect.objectContaining({ kind: 'stop-server', label: expect.stringContaining(cwd) }),
    );
    expect(plan.planned).not.toContainEqual(expect.objectContaining({ kind: 'keychain-token' }));
    expect(existsSync(join(cwd, '.openknowledge'))).toBe(true);
    const result = await cleanFolder({
      home,
      cwd,
      yes: true,
      brainPaths: ['missing', cwd],
      json: true,
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.message).failed).toContainEqual(
      expect.objectContaining({ label: expect.stringContaining('missing') }),
    );
    expect(existsSync(join(cwd, '.openknowledge'))).toBe(false);
    expect(readFileSync(settings, 'utf8')).toBe('keep');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.each(['shared', 'in-folder'])(
  'retains both layouts when the %s server refuses to stop, then cleans only the selected folder',
  async (holder) => {
    const home = seedHome();
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    try {
      const cwd = seedBrain(home);
      const other = join(home, 'other');
      mkdirSync(other);
      initContent(cwd);
      initContent(other);
      const state = brainStateRoot(cwd);
      const earlier = join(cwd, '.openknowledge', 'local');
      write(join(earlier, 'server.lock'), 'held');
      const database = join(home, '.openknowledge', 'brains', 'test', 'project.sqlite');
      write(database, 'kept database');
      const held = holder === 'shared' ? resolveLockDir(cwd) : earlier;
      const result = await cleanFolder({
        home,
        cwd,
        yes: true,
        deps: {
          runRemovalDeps: {
            stopServer: async (lock) => ({
              stopped: 0,
              failed: lock === held ? [{ pid: 123, error: 'refused' }] : [],
            }),
          },
        },
      });
      expect(result.exitCode).toBe(1);
      expect(existsSync(join(state, 'folder.json'))).toBe(true);
      expect(readFileSync(join(earlier, 'server.lock'), 'utf8')).toBe('held');
      expect(existsSync(join(cwd, '.openknowledge', 'config.yml'))).toBe(true);

      expect((await cleanFolder({ home, cwd, yes: true })).exitCode).toBe(0);
      expect(existsSync(state)).toBe(false);
      expect(isProjectRoot(cwd)).toBe(false);
      expect(isProjectRoot(other)).toBe(true);
      expect(readFileSync(join(cwd, 'notes.md'), 'utf8')).toBe('# my notes\n');
      expect(readFileSync(database, 'utf8')).toBe('kept database');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test.each([
  ['beta', 'stable', false],
  ['cloud', 'stable', true],
  ['stable', 'beta', true],
] as const)(
  '%s cleanup lets %s reopen the same brain (purge %s)',
  async (removed, kept, purgeContent) => {
    const home = seedHome();
    try {
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      const cwd = join(home, 'notes');
      write(join(cwd, 'notes.md'), '# keep');
      const open = async (channel: DesktopProductName) => {
        vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
        const brain = await openLocalBrain({
          folder: cwd,
          projectDir: cwd,
          stateRoot: join(home, currentDesktopProduct().userHomeDirName),
          converge: { projectDir: cwd, channel },
        });
        brain.close();
        return brain.projectId;
      };
      recordBrainStateFolder(cwd);
      const original = await open(kept);
      const discarded = await open(removed);
      const root = brainStateRoot(cwd);
      const local = resolveLockDir(cwd);
      const result = await cleanFolder({ home, cwd, yes: true, purgeContent });
      expect(result.exitCode).toBe(0);
      expect(folderOfBrainState(root)).toBe(realpathSync(cwd));
      expect(await open(kept)).toBe(original);
      expect(readFileSync(join(local, 'state.json'), 'utf8')).not.toContain(discarded);
      expect(existsSync(join(local, brainLocatorFileName(removed)))).toBe(false);
      expect(readFileSync(join(cwd, 'notes.md'), 'utf8')).toBe('# keep');
      expect((await cleanFolder({ home, cwd, yes: true })).exitCode).toBe(0);
      expect(existsSync(root)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('a shared manifest can restore a missing Stable ID after Beta cleanup', async () => {
  const home = seedHome();
  try {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const cwd = join(home, 'notes');
    write(join(cwd, 'notes.md'), '# keep');
    const options = {
      folder: cwd,
      projectDir: cwd,
      stateRoot: join(home, '.openknowledge'),
      converge: { projectDir: cwd },
    };
    const stable = await openLocalBrain(options);
    stable.close();
    const local = resolveLockDir(cwd);
    rmSync(join(local, 'brain.json'));
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    expect((await cleanFolder({ home, cwd, yes: true })).exitCode).toBe(0);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const restored = await openLocalBrain(options);
    restored.close();
    expect(restored.projectId).toBe(stable.projectId);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Stable cleanup preserves an OSS folder locator without a shared manifest', async () => {
  const home = seedHome();
  try {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const cwd = seedBrain(home);
    const local = resolveLockDir(cwd);
    write(join(local, 'brain.oss.json'), 'oss');
    write(join(local, 'brain.json'), 'stable');
    expect((await cleanFolder({ home, cwd, yes: true })).exitCode).toBe(0);
    expect(readFileSync(join(local, 'brain.oss.json'), 'utf8')).toBe('oss');
    expect(existsSync(join(local, 'brain.json'))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('keeps earlier brain IDs when only the locator identifies another edition', async () => {
  const home = seedHome();
  try {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const cwd = seedBrain(home);
    const dirs = [resolveLockDir(cwd), join(cwd, '.openknowledge', 'local')];
    for (const dir of dirs) {
      write(join(dir, 'project.json'), 'stable');
      write(join(dir, 'project.beta.json'), 'beta');
    }
    expect((await cleanFolder({ home, cwd, yes: true })).exitCode).toBe(0);
    for (const dir of dirs) {
      expect(readFileSync(join(dir, 'project.json'), 'utf8')).toBe('stable');
      expect(existsSync(join(dir, 'project.beta.json'))).toBe(false);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('selects a Cloud folder with external state and no in-folder marker', async () => {
  const home = seedHome();
  try {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const cwd = join(home, 'notes');
    write(join(cwd, 'notes.md'), 'keep');
    const state = join(brainStateRoot(cwd), '.openknowledge', 'local', 'state');
    write(state, 'state');
    const key = currentDesktopProduct().mcpServerName;
    write(
      join(cwd, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          [key]: buildManagedServerEntry({ mode: 'published' }),
          other: { command: 'keep' },
        },
      }),
    );
    const result = await cleanFolder({ home, cwd, yes: true });
    expect(result.exitCode).toBe(0);
    expect(existsSync(state)).toBe(false);
    expect(readFileSync(join(cwd, 'notes.md'), 'utf8')).toBe('keep');
    expect(JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf8')).mcpServers).toEqual({
      other: { command: 'keep' },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('removes the brain footprint while leaving markdown content untouched', async () => {
  const dir = seedBrain(seedHome());
  const database = join(dirname(dir), '.openknowledge', 'brains', 'notes.sqlite');
  write(database, 'retained');
  try {
    const result = await cleanFolder({ cwd: dir, home: dirname(dir), yes: true });
    expect(result.status).toBe('done');
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(dir, '.openknowledge'))).toBe(false);
    expect(existsSync(join(dir, '.claude', 'skills', 'openknowledge'))).toBe(false);
    expect(readFileSync(database, 'utf8')).toBe('retained');
    expect(readdirSync(dir).sort()).toEqual(['.claude', '.mcp.json', 'notes.md']);
    const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf-8'));
    expect(mcp.mcpServers[MCP_SERVER_NAME]).toBeUndefined();
    expect(mcp.mcpServers.mine).toEqual({ command: 'x' });
    expect(readFileSync(join(dir, 'notes.md'), 'utf-8')).toBe('# my notes\n');
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test("keeps a Pi extension of the person's own under the filename an older build used", async () => {
  const dir = seedBrain(seedHome());
  const theirs = join(dir, '.pi', 'extensions', 'open-knowledge.ts');
  write(theirs, 'export default function mine() {}\n');
  try {
    const result = await cleanFolder({ cwd: dir, home: dirname(dir), yes: true });
    expect(result.status).toBe('done');
    expect(readFileSync(theirs, 'utf-8')).toBe('export default function mine() {}\n');
  } finally {
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test('keeps brain state after incomplete config cleanup so a repaired config can be retried', async () => {
  const home = seedHome();
  const brain = seedBrain(home);
  const configPath = join(brain, '.cursor', 'mcp.json');
  try {
    write(configPath, '{broken config');
    const opts = { cwd: brain, home, yes: true };
    const first = await cleanFolder(opts);
    expect(first.status).toBe('failed');
    expect(existsSync(join(brain, '.openknowledge', 'config.yml'))).toBe(true);
    write(configPath, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: ownEntry } }));
    const second = await cleanFolder(opts);
    expect(second.status).toBe('done');
    expect(existsSync(join(brain, '.openknowledge'))).toBe(false);
    expect(readFileSync(configPath, 'utf-8')).not.toContain(MCP_SERVER_NAME);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('reports an unreadable Git pointer and completes after it is repaired', async () => {
  const home = seedHome();
  const brain = seedBrain(home);
  const gitDir = join(home, 'actual-git-dir');
  try {
    write(join(brain, '.git'), 'broken pointer');
    write(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    write(join(gitDir, 'info', 'exclude'), '.openknowledge/\n.mcp.json\nprivate.env\n');
    write(join(gitDir, 'ok', 'state'), 'derived state');
    const opts = { cwd: brain, home, yes: true };
    const first = await cleanFolder(opts);
    expect(first.status).toBe('failed');
    expect(first.exitCode).toBe(1);
    expect(first.message).toContain('repair the .git pointer');
    expect(first.message).toContain('restore a valid gitdir: <path> line');
    expect(first.message).toContain('run git worktree repair from the main repository');
    expect(first.message).toContain(join(brain, '.git'));
    expect(existsSync(join(brain, '.openknowledge', 'config.yml'))).toBe(true);
    expect(readFileSync(join(gitDir, 'info', 'exclude'), 'utf8')).toBe(
      '.openknowledge/\n.mcp.json\nprivate.env\n',
    );
    const json = JSON.parse((await cleanFolder({ ...opts, json: true })).message);
    expect(json.failed).toContainEqual(
      expect.objectContaining({
        kind: 'git-exclude',
        detail: expect.stringContaining('repair the .git pointer'),
      }),
    );
    write(join(brain, '.git'), `gitdir: ${gitDir}\n`);
    const retry = await cleanFolder(opts);
    expect(retry.status).toBe('done');
    expect(retry.exitCode).toBe(0);
    expect(existsSync(join(brain, '.openknowledge'))).toBe(false);
    expect(existsSync(join(gitDir, 'ok'))).toBe(false);
    expect(readFileSync(join(gitDir, 'info', 'exclude'), 'utf8')).toBe('.mcp.json\nprivate.env\n');
    expect(readFileSync(join(brain, '.git'), 'utf8')).toBe(`gitdir: ${gitDir}\n`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('keeps brain state when a later skill removal fails', async () => {
  const home = seedHome();
  const brain = seedBrain(home);
  const outside = join(home, 'outside');
  try {
    mkdirSync(join(outside, 'skills', 'openknowledge'), { recursive: true });
    rmSync(join(brain, '.claude'), { recursive: true, force: true });
    symlinkSync(outside, join(brain, '.claude'));
    const result = await cleanFolder({
      cwd: brain,
      home,
      yes: true,
    });
    expect(result.status).toBe('failed');
    expect(existsSync(join(brain, '.openknowledge', 'config.yml'))).toBe(true);
    expect(existsSync(join(outside, 'skills', 'openknowledge'))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
