import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { openLocalBrain } from '@inkeep/openknowledge-local-brain';
import { MCP_SERVER_NAME } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { deinitCommand, runDeinit } from './deinit.ts';
import { buildManagedServerEntry } from './editors.ts';
import { ensurePiBridge } from './pi-acp-bridge.ts';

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
  return mkdtempSync(join(tmpdir(), 'ok-deinit-home-'));
}

function seedBrain(home: string = seedHome()): string {
  const dir = mkdtempSync(join(home, 'ok-deinit-'));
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

describe('runDeinit', () => {
  test.each([false, true])(
    'cleans the configured Pi trust directory and preserves other grants (injected home=%s)',
    async (injectedHome) => {
      const home = seedHome();
      const cwd = seedBrain(home);
      const agentDir = join(home, 'custom-pi');
      const trustPath = join(agentDir, 'trust.json');
      const defaultTrustPath = join(home, '.pi', 'agent', 'trust.json');
      const unrelated = join(home, 'other-project');
      const env = { PI_CODING_AGENT_DIR: agentDir };
      const defaultTrust = `${JSON.stringify({ [cwd]: true })}\n`;
      try {
        write(defaultTrustPath, defaultTrust);
        write(trustPath, JSON.stringify({ [unrelated]: true }));
        await ensurePiBridge(cwd, { mode: 'published' }, home, env);
        if (!injectedHome) {
          vi.stubEnv('HOME', home);
          vi.stubEnv('USERPROFILE', home);
          vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
        }
        const result = await runDeinit({
          cwd,
          ...(injectedHome ? { home, env } : {}),
          yes: true,
          probeClients: async () => null,
          runRemovalDeps: { stopServer: async () => ({ stopped: 0, failed: [] }) },
        });
        expect(result.status).toBe('done');
        expect(existsSync(join(cwd, '.pi', 'extensions', 'openknowledge.ts'))).toBe(false);
        expect(JSON.parse(readFileSync(trustPath, 'utf8'))).toEqual({ [unrelated]: true });
        expect(readFileSync(defaultTrustPath, 'utf8')).toBe(defaultTrust);
        expect(readFileSync(join(cwd, 'notes.md'), 'utf8')).toBe('# my notes\n');
      } finally {
        vi.unstubAllEnvs();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('no-op with a clear message when the dir is not an OpenKnowledge brain', async () => {
    const dir = mkdtempSync(join(seedHome(), 'ok-deinit-'));
    try {
      const result = await runDeinit({ cwd: dir, home: dirname(dir), yes: true });
      expect(result.status).toBe('no-op');
      expect(result.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('dry-run shows the plan and removes nothing', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({ cwd: dir, home: dirname(dir), dryRun: true });
      expect(result.status).toBe('dry-run');
      expect(result.message).toContain('Remove');
      expect(existsSync(join(dir, '.openknowledge'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('empty prompt input (bare Enter) aborts — defaults to No', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({
        cwd: dir,
        home: dirname(dir),
        confirmStream: Readable.from(['\n']),
      });
      expect(result.status).toBe('cancelled');
      expect(existsSync(join(dir, '.openknowledge'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('removes the brain footprint while leaving markdown content untouched', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({ cwd: dir, home: dirname(dir), yes: true });
      expect(result.status).toBe('done');
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(dir, '.openknowledge'))).toBe(false);
      expect(existsSync(join(dir, '.claude', 'skills', 'openknowledge'))).toBe(false);
      expect(readdirSync(dir).sort()).toEqual(['.claude', '.mcp.json', 'notes.md']);
      const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf-8'));
      expect(mcp.mcpServers[MCP_SERVER_NAME]).toBeUndefined();
      expect(mcp.mcpServers.mine).toEqual({ command: 'x' });
      expect(readFileSync(join(dir, 'notes.md'), 'utf-8')).toBe('# my notes\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps a Pi extension of the person's own under the filename an older build used", async () => {
    const dir = seedBrain();
    const theirs = join(dir, '.pi', 'extensions', 'open-knowledge.ts');
    write(theirs, 'export default function mine() {}\n');
    try {
      const result = await runDeinit({ cwd: dir, home: dirname(dir), yes: true });
      expect(result.status).toBe('done');
      expect(readFileSync(theirs, 'utf-8')).toBe('export default function mine() {}\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--json without --yes is rejected (no interactive prompt possible)', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({ cwd: dir, home: dirname(dir), json: true });
      expect(result.status).toBe('failed');
      expect(result.exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reports failed + exit 1 when an op fails (a server won’t stop)', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({
        cwd: dir,
        home: dirname(dir),
        yes: true,
        runRemovalDeps: {
          stopServer: () => ({ stopped: 0, failed: [{ pid: 77, error: 'EPERM' }] }),
        },
      });
      expect(result.status).toBe('failed');
      expect(result.exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runDeinit — refuses the home directory', () => {
  test('refuses instead of planning removal of the user-global ~/.openknowledge', async () => {
    const home = seedHome();
    try {
      write(join(home, '.openknowledge', 'global.yml'), 'appearance:\n  theme: dark\n');
      write(join(home, '.openknowledge', 'skills', 'my-skill', 'SKILL.md'), '# mine\n');
      write(join(home, '.openknowledge', 'auth.yml'), 'token: secret\n');

      const result = await runDeinit({ cwd: home, home, yes: true });

      expect(result.status).toBe('failed');
      expect(result.exitCode).toBe(64);
      expect(result.message).toContain('home directory');
      expect(existsSync(join(home, '.openknowledge', 'global.yml'))).toBe(true);
      expect(existsSync(join(home, '.openknowledge', 'skills', 'my-skill', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a symlinked spelling of home is refused too', async () => {
    const home = seedHome();
    const link = join(tmpdir(), `ok-deinit-home-link-${process.pid}`);
    try {
      write(join(home, '.openknowledge', 'global.yml'), 'appearance:\n  theme: dark\n');
      symlinkSync(home, link);

      const result = await runDeinit({ cwd: link, home, yes: true });

      expect(result.status).toBe('failed');
      expect(result.exitCode).toBe(64);
      expect(existsSync(join(home, '.openknowledge', 'global.yml'))).toBe(true);
    } finally {
      rmSync(link, { force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('the command action exits 64 rather than 0 at home', async () => {
    const home = seedHome();
    const savedExitCode = process.exitCode;
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      write(join(home, '.openknowledge', 'global.yml'), 'appearance:\n  theme: dark\n');
      vi.stubEnv('HOME', home);

      await deinitCommand().parseAsync([home, '--yes'], { from: 'user' });

      expect(process.exitCode).toBe(64);
      const printed = stdoutSpy.mock.calls.map((call) => String(call[0])).join('');
      expect(printed).toContain('home directory');
      expect(existsSync(join(home, '.openknowledge', 'global.yml'))).toBe(true);
    } finally {
      process.exitCode = savedExitCode;
      stdoutSpy.mockRestore();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('still deinits a brain that lives inside home', async () => {
    const home = seedHome();
    const dir = seedBrain(home);
    try {
      const result = await runDeinit({ cwd: dir, home, dryRun: true });
      expect(result.status).toBe('dry-run');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('runDeinit attached-client disclosure', () => {
  test('names attached clients in the plan without gating the removal', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({
        cwd: dir,
        home: dirname(dir),
        dryRun: true,
        probeClients: async () => 2,
      });
      expect(result.status).toBe('dry-run');
      expect(result.exitCode).toBe(0);
      expect(result.message).toContain('2 collaboration clients');
      expect(result.message).toContain('restarting will NOT recover them');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('no disclosure line when nothing is attached', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({
        cwd: dir,
        home: dirname(dir),
        dryRun: true,
        probeClients: async () => 0,
      });
      expect(result.message).not.toContain('collaboration client');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--json --dry-run carries the probe result', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({
        cwd: dir,
        home: dirname(dir),
        dryRun: true,
        json: true,
        probeClients: async () => 2,
      });
      const json = JSON.parse(result.message);
      expect(json.mode).toBe('dry-run');
      expect(json.attachedClients).toHaveLength(1);
      expect(json.attachedClients[0]).toContain('2 collaboration clients');
      expect(json.attachedClients[0]).toContain('restarting will NOT recover them');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--json --dry-run reports an empty probe result when nothing is attached', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({
        cwd: dir,
        home: dirname(dir),
        dryRun: true,
        json: true,
        probeClients: async () => 0,
      });
      expect(JSON.parse(result.message).attachedClients).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--json --yes carries the probe result on the applied outcome too', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({
        cwd: dir,
        home: dirname(dir),
        yes: true,
        json: true,
        probeClients: async () => 3,
        runRemovalDeps: {
          stopServer: async () => ({ stopped: 1, failed: [] }),
        },
      });
      const json = JSON.parse(result.message);
      expect(json.mode).toBe('applied');
      expect(json.attachedClients).toHaveLength(1);
      expect(json.attachedClients[0]).toContain('3 collaboration clients');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--yes still removes with clients attached (disclosure, not a gate)', async () => {
    const dir = seedBrain();
    try {
      const result = await runDeinit({
        cwd: dir,
        home: dirname(dir),
        yes: true,
        probeClients: async () => 4,
        runRemovalDeps: {
          stopServer: async () => ({ stopped: 1, failed: [] }),
        },
      });
      expect(result.status).toBe('done');
      expect(existsSync(join(dir, '.openknowledge'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('keeps brain state after incomplete config cleanup so a repaired config can be retried', async () => {
  const home = seedHome();
  const brain = seedBrain(home);
  const configPath = join(brain, '.cursor', 'mcp.json');
  try {
    write(configPath, '{broken config');
    const opts = {
      cwd: brain,
      home,
      yes: true,
      probeClients: async () => null,
      runRemovalDeps: { stopServer: async () => ({ stopped: 0, failed: [] }) },
    };
    const first = await runDeinit(opts);
    expect(first.status).toBe('failed');
    expect(existsSync(join(brain, '.openknowledge', 'config.yml'))).toBe(true);
    write(configPath, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: ownEntry } }));
    const second = await runDeinit(opts);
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
    const opts = {
      cwd: brain,
      home,
      yes: true,
      probeClients: async () => null,
      runRemovalDeps: { stopServer: async () => ({ stopped: 0, failed: [] }) },
    };
    const first = await runDeinit(opts);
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
    const json = JSON.parse((await runDeinit({ ...opts, json: true })).message);
    expect(json.failed).toContainEqual(
      expect.objectContaining({
        kind: 'git-exclude',
        detail: expect.stringContaining('repair the .git pointer'),
      }),
    );
    write(join(brain, '.git'), `gitdir: ${gitDir}\n`);
    const retry = await runDeinit(opts);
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
    const result = await runDeinit({
      cwd: brain,
      home,
      yes: true,
      probeClients: async () => null,
      runRemovalDeps: { stopServer: async () => ({ stopped: 0, failed: [] }) },
    });
    expect(result.status).toBe('failed');
    expect(existsSync(join(brain, '.openknowledge', 'config.yml'))).toBe(true);
    expect(existsSync(join(outside, 'skills', 'openknowledge'))).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

describe('deinit help names the running channel command', () => {
  test.each([
    ['stable', 'openknowledge'],
    ['beta', 'openknowledge-beta'],
  ])('%s', (channel, command) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    try {
      expect(deinitCommand().description()).toContain(
        `\`${command} brains create_local --op.source existing --op.folder .\``,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('runDeinit lists the databases that hold brains for the folder', () => {
  async function importFolder(folder: string, stateRoot: string): Promise<string> {
    const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
    brain.close();
    return join(stateRoot, 'brains', brain.projectId, 'project.sqlite');
  }

  test('names them in the plan, the JSON and the outcome, and leaves them in place', async () => {
    const home = seedHome();
    const dir = seedBrain(home);
    const stateRoot = join(home, 'state');
    const other = mkdtempSync(join(home, 'ok-deinit-other-'));
    write(join(other, 'other.md'), '# other\n');
    try {
      const database = await importFolder(dir, stateRoot);
      await importFolder(other, stateRoot);

      const dryRun = await runDeinit({ cwd: dir, home, stateRoot, dryRun: true });
      expect(dryRun.message).toContain("Kept: this folder's OpenKnowledge databases");
      expect(dryRun.message).toContain('do not delete them');
      expect(dryRun.message).toContain(database);
      expect(dryRun.message).not.toContain(other);

      const json = await runDeinit({ cwd: dir, home, stateRoot, dryRun: true, json: true });
      expect(JSON.parse(json.message).keptDatabases).toEqual([database]);

      const applied = await runDeinit({ cwd: dir, home, stateRoot, yes: true });
      expect(applied.status).toBe('done');
      expect(applied.message).toContain(database);
      expect(existsSync(database)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('lists a database it could not read apart from the kept ones, with its reason', async () => {
    const home = seedHome();
    const dir = seedBrain(home);
    const stateRoot = join(home, 'state');
    const unreadable = join(stateRoot, 'brains', randomUUID(), 'project.sqlite');
    write(unreadable, 'this is not a SQLite database');
    try {
      const database = await importFolder(dir, stateRoot);

      const dryRun = await runDeinit({ cwd: dir, home, stateRoot, dryRun: true });
      expect(dryRun.message).toContain('Could not check these OpenKnowledge databases');
      expect(dryRun.message).toContain(`${unreadable} `);
      expect(dryRun.message).toContain('(unreadable)');

      const json = JSON.parse(
        (await runDeinit({ cwd: dir, home, stateRoot, dryRun: true, json: true })).message,
      );
      expect(json.keptDatabases).toEqual([database]);
      expect(json.uninspectableDatabases).toEqual([{ path: unreadable, reason: 'unreadable' }]);

      const applied = JSON.parse(
        (await runDeinit({ cwd: dir, home, stateRoot, yes: true, json: true })).message,
      );
      expect(applied.keptDatabases).toEqual([database]);
      expect(applied.uninspectableDatabases).toEqual([{ path: unreadable, reason: 'unreadable' }]);
      expect(readFileSync(unreadable, 'utf8')).toBe('this is not a SQLite database');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports in --json that the database lookup failed, rather than an empty list',
    async () => {
      const home = seedHome();
      const dir = seedBrain(home);
      const stateRoot = join(home, 'state');
      const brains = join(stateRoot, 'brains');
      try {
        await importFolder(dir, stateRoot);
        chmodSync(brains, 0o000);

        const json = JSON.parse(
          (await runDeinit({ cwd: dir, home, stateRoot, dryRun: true, json: true })).message,
        );

        expect(json.databaseLookup).toBe('failed');
        expect(json.keptDatabases).toEqual([]);
      } finally {
        chmodSync(brains, 0o700);
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('says nothing about databases when none is bound to the folder', async () => {
    const home = seedHome();
    const dir = seedBrain(home);
    try {
      const result = await runDeinit({
        cwd: dir,
        home,
        stateRoot: join(home, 'state'),
        dryRun: true,
      });
      expect(result.message).not.toContain('Kept:');
      const json = await runDeinit({
        cwd: dir,
        home,
        stateRoot: join(home, 'state'),
        dryRun: true,
        json: true,
      });
      expect(JSON.parse(json.message).databaseLookup).toBe('complete');
      expect(JSON.parse(json.message).keptDatabases).toEqual([]);
      expect(JSON.parse(json.message).uninspectableDatabases).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
