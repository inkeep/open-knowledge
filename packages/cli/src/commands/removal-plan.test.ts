import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  currentDesktopProduct,
  DESKTOP_PRODUCTS,
  openKnowledgeSkillTextFor,
  SHARED_HOME_ENTRIES,
} from '@inkeep/openknowledge-core';
import {
  createCloudCredentialStore,
  type KeyringEntryLike,
} from '@inkeep/openknowledge-core/cloud-auth';
import { bindingStateDir, CustodyStore } from '@inkeep/openknowledge-daemon';
import {
  BUNDLE_SKILL_NAME,
  MCP_SERVER_NAME,
  stopProcessCommand,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { outsideTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import {
  clearHostSignInCredentials,
  clearTokenFromAllBackends,
} from '../auth/github-credential-cleanup.ts';
import { ossInstall } from '../brain/oss-install.test-helper.ts';
import { cloudSkillDir } from '../integrations/cloud-skill-roots.ts';
import { DESKTOP_UPDATER_CACHE_DIR_NAME } from '../integrations/desktop-state.ts';
import { discoverySkillBaseHash } from '../integrations/discovery-skill-index.ts';
import { type PathInstallMarker, readPathInstallMarker } from '../integrations/path-shim.ts';
import {
  createTomlConfigEngine,
  setTomlConfigEngineForTesting,
} from '../native/toml-config-engine.ts';
import { escapeDisplayPath } from '../utils/escape-display-path.ts';
import { createCliCloudAuth, withCliAuthLock } from './cli-auth.ts';
import { buildManagedServerEntry } from './editors.ts';
import { retiredMcpServerNames } from './mcp-config-key-move.ts';
import { ensurePiBridge, probePiBridgeState } from './pi-acp-bridge.ts';
import { listPiTrustGrants, preparePiTrustGrant } from './pi-trust-grants.ts';
import { withPiTrustLockSync } from './pi-trust-lock.ts';
import { cliCloudKeyringService, retiredCliCloudKeyringServices } from './pointer.ts';
import {
  applicationDataOps,
  buildUninstallPlan,
  describeAttachedClients,
  folderCleanupOps,
  type RemovalOp,
  type RunRemovalDeps,
  runRemoval,
  type UninstallPlanInput,
} from './removal-plan.ts';
import {
  formatRemovalOutcome,
  formatRemovalPlan,
  removalOutcomeToJson,
  removalPlanToJson,
} from './removal-render.ts';
import type { BackgroundHostStop } from './stop-background-host-for-removal.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, rmSync: vi.fn(fs.rmSync) };
});

let OWN_ENTRY: ReturnType<typeof buildManagedServerEntry>;

beforeEach(() => {
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  vi.stubEnv('OK_BUNDLED_SKILLS_DIR', join(import.meta.dirname, '../../../server/assets/skills'));
  OWN_ENTRY = buildManagedServerEntry({ mode: 'published' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const SHARED_KEPT =
  '~/.openknowledge/machine-id, ~/.openknowledge/skills-lock.json, ~/.openknowledge/local/installed-skills.json, ~/.openknowledge/local/skill-placements.json, ~/.openknowledge/local/skill-move-retained.json, ~/.openknowledge/local/server-authority.sqlite, ~/.openknowledge/local/server-authority.sqlite-journal, ~/.openknowledge/local/server-authority-leases, ~/.openknowledge/folders, shared by every channel';

function stubDeps(over: Partial<RunRemovalDeps> = {}): RunRemovalDeps {
  return {
    clearToken: async () => ({ touched: ['keychain', 'file'] }),
    clearHostSignIn: async () => ({ removed: 0 }),
    stopServer: () => ({ stopped: 0, failed: [] }),
    ...over,
  };
}

const SHIPPED_DISCOVERY_SKILL = readFileSync(
  join(import.meta.dirname, '../../../server/assets/skills/discovery/SKILL.md'),
  'utf8',
);

function skillWrittenBy(product: keyof typeof DESKTOP_PRODUCTS): string {
  return openKnowledgeSkillTextFor(SHIPPED_DISCOVERY_SKILL, DESKTOP_PRODUCTS[product]);
}

const OK_WRITTEN_SKILL = skillWrittenBy('stable');

const OK_RENDERED_SKILL = OK_WRITTEN_SKILL.replace(
  'metadata:\n',
  `metadata:\n  openknowledge-base-hash: ${discoverySkillBaseHash(OK_WRITTEN_SKILL)}\n`,
);

function seedHome(home: string): void {
  write(join(home, '.openknowledge', 'auth.yml'), 'github.com: {}\n');
  write(join(home, '.openknowledge', 'secrets.yml'), 'key: x\n');
  write(join(home, '.openknowledge', 'logs', 'server.jsonl'), '{}\n');
  write(join(home, '.openknowledge', 'skills', 'my-note-skill', 'SKILL.md'), '# mine\n');
  write(join(home, '.openknowledge', 'projects', 'notes', 'project.sqlite'), 'notes\n');
  write(
    join(home, 'Library', 'Application Support', 'OpenKnowledge', 'state.json'),
    JSON.stringify({ recentProjects: [] }),
  );
  write(join(home, 'Library', 'Application Support', 'OpenKnowledge', 'path-install.json'), '{}');
  write(
    join(home, 'Library', 'Application Support', 'Open Knowledge', 'state.json'),
    JSON.stringify({ theirData: true }),
  );
  write(join(home, 'Library', 'Caches', DESKTOP_UPDATER_CACHE_DIR_NAME, 'pending.zip'), 'x');
  write(join(home, '.agents', 'skills', 'openknowledge', 'SKILL.md'), OK_WRITTEN_SKILL);
  write(join(home, '.claude', 'skills', 'open-knowledge', 'SKILL.md'), OK_RENDERED_SKILL);
  write(join(home, '.config', 'opencode', 'skills', 'openknowledge', 'SKILL.md'), OK_WRITTEN_SKILL);
  write(join(home, '.cursor', 'skills', 'openknowledge', 'SKILL.md'), '# a skill of their own\n');
  write(join(home, '.cursor', 'skills', 'open-knowledge', 'SKILL.md'), '# our v0 team skill\n');
  write(
    join(home, '.pi', 'agent', 'mcp.json'),
    `${JSON.stringify({ mcpServers: { other: { command: 'x' }, [MCP_SERVER_NAME]: OWN_ENTRY } }, null, 2)}\n`,
  );
  write(join(home, '.agents', 'skills', 'open-knowledge-write-skill', 'SKILL.md'), '# w\n');
  write(join(home, '.agents', 'skills', 'someone-elses-skill', 'SKILL.md'), '# theirs\n');
  write(
    join(home, '.claude.json'),
    `${JSON.stringify({ mcpServers: { other: { command: 'x' }, [MCP_SERVER_NAME]: OWN_ENTRY } }, null, 2)}\n`,
  );
  write(
    join(home, '.zshrc'),
    `export EDITOR=vim\n\n# >>> open-knowledge cli >>>\n[ -f "$HOME/.openknowledge/env.sh" ] && . "$HOME/.openknowledge/env.sh"\n# <<< open-knowledge cli <<<\n\nalias ll='ls -la'\n`,
  );
  write(
    join(home, '.config', 'fish', 'conf.d', 'open-knowledge.fish'),
    `# >>> open-knowledge cli >>>\nset -gx PATH "$HOME/.openknowledge/bin" $PATH\n# <<< open-knowledge cli <<<\n`,
  );
}

function markerFor(home: string): PathInstallMarker {
  const extraTarget = join(home, '.openknowledge', 'bin', 'ok');
  const extraLink = join(home, '.local', 'bin', 'ok');
  mkdirSync(dirname(extraTarget), { recursive: true });
  writeFileSync(extraTarget, 'wrapper');
  mkdirSync(dirname(extraLink), { recursive: true });
  rmSync(extraLink, { force: true });
  symlinkSync(extraTarget, extraLink);
  return {
    version: 1,
    installedAt: 'x',
    bundleVersion: '1.0.0',
    bundleWrapperPath: '/w',
    binDir: join(home, '.openknowledge', 'bin'),
    envShimPath: join(home, '.openknowledge', 'env.sh'),
    rcFiles: [join(home, '.zshrc'), join(home, '.config', 'fish', 'conf.d', 'open-knowledge.fish')],
    rcOptOuts: [],
    pathDiscovery: null,
    extraSymlinks: [{ path: extraLink, target: extraTarget, createdAt: 'x', kind: 'created' }],
  };
}

function baseInput(home: string, over: Partial<UninstallPlanInput> = {}): UninstallPlanInput {
  return {
    home,
    platform: 'darwin',
    host: 'github.com',
    lockDirs: [],
    markers: [markerFor(home)],
    selectedBrainRoots: [],
    purgeContent: false,
    ...over,
  };
}

describe('buildUninstallPlan ordering', () => {
  test('stops servers first and removes ~/.openknowledge last, with selected folders before it', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      const plan = buildUninstallPlan(
        baseInput(home, {
          lockDirs: ['/some/project/.openknowledge/local'],
          selectedBrainRoots: ['/recent/proj'],
        }),
      );
      const kinds = plan.ops.map((o) => o.kind);
      expect(kinds[0]).toBe('stop-server');
      const last = plan.ops[plan.ops.length - 1];
      expect(last.kind).toBe('remove-path');
      expect((last as { path: string }).path).toBe(join(home, '.openknowledge'));
      const recentIdx = plan.ops.findIndex((o) => o.group === 'Brain: /recent/proj');
      expect(recentIdx).toBeGreaterThan(-1);
      expect(recentIdx).toBeLessThan(plan.ops.length - 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    {
      platform: 'darwin' as const,
      home: '/Users/x',
      env: {},
      expected: [
        '/Users/x/Library/Application Support/OpenKnowledge',
        '/Users/x/Library/Application Support/Open Knowledge',
        `/Users/x/Library/Caches/${DESKTOP_UPDATER_CACHE_DIR_NAME}`,
      ],
    },
    {
      platform: 'win32' as const,
      home: 'C:\\Users\\x',
      env: {
        APPDATA: 'C:\\Users\\x\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
      },
      expected: [
        'C:\\Users\\x\\AppData\\Roaming\\OpenKnowledge',
        `C:\\Users\\x\\AppData\\Local\\${DESKTOP_UPDATER_CACHE_DIR_NAME}`,
      ],
    },
    {
      platform: 'linux' as const,
      home: '/home/x',
      env: { XDG_CONFIG_HOME: '/xdg/config', XDG_CACHE_HOME: '/xdg/cache' },
      expected: ['/xdg/config/OpenKnowledge', `/xdg/cache/${DESKTOP_UPDATER_CACHE_DIR_NAME}`],
    },
  ])('plans only owned desktop data on $platform', ({ platform, home, env, expected }) => {
    const applicationData = applicationDataOps(home, platform, env);
    const paths = applicationData.map((op) => (op.kind === 'remove-path' ? op.path : null));

    expect(paths).toEqual(expected);
    expect(
      applicationData.filter((op) => op.kind === 'remove-path' && op.requireOurState),
    ).toHaveLength(platform === 'darwin' ? 1 : 0);
  });

  test('renders Linux desktop cleanup paths in human and JSON plans', () => {
    const plan = buildUninstallPlan({
      home: '/home/x',
      platform: 'linux',
      env: { XDG_CONFIG_HOME: '/home/x/.config', XDG_CACHE_HOME: '/home/x/.cache' },
      host: 'github.com',
      lockDirs: [],
      markers: [],
      selectedBrainRoots: [],
      purgeContent: false,
    });

    const human = formatRemovalPlan(plan);
    expect(human).toContain('Application data:');
    expect(human).toContain('Remove ~/.config/OpenKnowledge');
    expect(human).toContain(`Remove ~/.cache/${DESKTOP_UPDATER_CACHE_DIR_NAME}`);

    const json = removalPlanToJson(plan);
    expect(json.mode).toBe('dry-run');
    expect(json.planned.map((item) => item.label)).toEqual(
      expect.arrayContaining([
        'Remove ~/.config/OpenKnowledge',
        `Remove ~/.cache/${DESKTOP_UPDATER_CACHE_DIR_NAME}`,
      ]),
    );
  });

  test('keeps non-macOS PATH-shim behavior independent of desktop cleanup', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      const plan = buildUninstallPlan({
        home,
        platform: 'linux',
        env: { XDG_CONFIG_HOME: join(home, '.config') },
        host: 'github.com',
        lockDirs: [],
        markers: [],
        selectedBrainRoots: [],
        purgeContent: false,
      });
      expect(plan.ops.some((o) => o.group === 'Application data')).toBe(true);
      expect(plan.ops.some((o) => o.kind === 'shell-block')).toBe(false);
      expect(plan.ops.some((o) => o.kind === 'keychain-token')).toBe(true);
      expect(plan.ops.some((o) => o.group === 'Editor MCP configs')).toBe(true);
      expect(plan.ops.some((o) => o.group === 'Skill bundles')).toBe(true);
      expect(plan.ops[plan.ops.length - 1].kind).toBe('remove-path');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('strips the ~/.zshrc block even when the path-install manifest is ABSENT', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      const zshrc = join(home, '.zshrc');
      writeFileSync(
        zshrc,
        `export EDITOR=vim\n\n# >>> open-knowledge cli >>>\n[ -f "$HOME/.openknowledge/env.sh" ] && . "$HOME/.openknowledge/env.sh"\n# <<< open-knowledge cli <<<\n\nalias ll='ls -la'\n`,
      );
      const plan = buildUninstallPlan(baseInput(home, { markers: [] }));
      const shellOps = plan.ops.filter((o) => o.kind === 'shell-block');
      expect(shellOps.map((o) => (o as { rcFile: string }).rcFile)).toContain(zshrc);

      await runRemoval(plan, stubDeps());
      const after = readFileSync(zshrc, 'utf-8');
      expect(after).not.toContain('open-knowledge cli');
      expect(after).toContain('export EDITOR=vim');
      expect(after).toContain("alias ll='ls -la'");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('Beta removes its own fish file and tolerates a marker missing its lists', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      const betaFish = join(home, '.config', 'fish', 'conf.d', 'open-knowledge-beta.fish');
      mkdirSync(dirname(betaFish), { recursive: true });
      writeFileSync(
        betaFish,
        '# >>> open-knowledge beta cli >>>\nset -gx PATH "$HOME/.openknowledge-beta/bin" $PATH\n# <<< open-knowledge beta cli <<<\n',
      );
      const partial = { version: 1 } as PathInstallMarker;
      const plan = buildUninstallPlan(baseInput(home, { markers: [partial] }));
      const shellOps = plan.ops.filter((o) => o.kind === 'shell-block');
      expect(shellOps.map((o) => (o as { rcFile: string }).rcFile)).toContain(betaFish);

      await runRemoval(plan, stubDeps());
      expect(existsSync(betaFish)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('runRemoval — PATH blocks under the current and retired names', () => {
  test('strips both labels from one rc file and deletes both fish files', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      const zshrc = join(home, '.zshrc');
      writeFileSync(
        zshrc,
        `export EDITOR=vim\n# >>> open-knowledge cli >>>\nold\n# <<< open-knowledge cli <<<\n# >>> openknowledge cli >>>\nnew\n# <<< openknowledge cli <<<\nalias ll='ls -la'\n`,
      );
      const confD = join(home, '.config', 'fish', 'conf.d');
      mkdirSync(confD, { recursive: true });
      const retiredFish = join(confD, 'open-knowledge.fish');
      const currentFish = join(confD, 'openknowledge.fish');
      writeFileSync(
        retiredFish,
        '# >>> open-knowledge cli >>>\nold\n# <<< open-knowledge cli <<<\n',
      );
      writeFileSync(currentFish, '# >>> openknowledge cli >>>\nnew\n# <<< openknowledge cli <<<\n');
      const otherFish = join(confD, 'someone-else.fish');
      writeFileSync(otherFish, 'set -gx FOO 1\n');

      await runRemoval(buildUninstallPlan(baseInput(home, { markers: [] })), stubDeps());

      expect(readFileSync(zshrc, 'utf-8')).toBe("export EDITOR=vim\nalias ll='ls -la'\n");
      expect(existsSync(retiredFish)).toBe(false);
      expect(existsSync(currentFish)).toBe(false);
      expect(readFileSync(otherFish, 'utf-8')).toBe('set -gx FOO 1\n');
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('runRemoval — git-exclude write failure', () => {
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  test.skipIf(asRoot)('a read-only .git/info/exclude surfaces as a failed op', async () => {
    const brainRoot = mkdtempSync(join(tmpdir(), 'ok-gitx-'));
    try {
      const excludePath = join(brainRoot, '.git', 'info', 'exclude');
      mkdirSync(dirname(excludePath), { recursive: true });
      writeFileSync(excludePath, '.openknowledge/\n');
      chmodSync(excludePath, 0o444);

      const op = {
        kind: 'git-exclude' as const,
        group: 'test',
        label: 'Remove OpenKnowledge paths from .git/info/exclude',
        brainRoot,
      };
      const outcome = await runRemoval({ ops: [op] }, stubDeps());
      expect(outcome.failed).toHaveLength(1);
      expect(outcome.failed[0].detail).toContain('inaccessible');
    } finally {
      try {
        chmodSync(join(brainRoot, '.git', 'info', 'exclude'), 0o644);
      } catch {}
      rmSync(brainRoot, { recursive: true, force: true });
    }
  });
});

describe('runRemoval — inherited Git exclusions', () => {
  test('reports a scoped exception as a change and preserves broader exclusions', async () => {
    const repository = mkdtempSync(join(tmpdir(), 'ok-gitx-inherited-'));
    onTestFinished(() => rmSync(repository, { recursive: true, force: true }));
    expect(spawnSync('git', ['init', '--quiet', repository]).status).toBe(0);
    const brainRoot = join(repository, 'notes');
    mkdirSync(brainRoot);
    const excludePath = join(repository, '.git', 'info', 'exclude');
    writeFileSync(excludePath, '.openknowledge/\n');
    const op: RemovalOp = {
      kind: 'git-exclude',
      group: 'test',
      label: 'Update Git exclusions',
      brainRoot,
    };
    const plan = { ops: [op] };

    const outcome = await runRemoval(plan, stubDeps());

    expect(outcome.failed).toHaveLength(0);
    expect(outcome.results[0]).toMatchObject({
      status: 'removed',
      detail: 'added brain-scoped exceptions; preserved broader Git exclusions',
    });
    expect(readFileSync(excludePath, 'utf8')).toBe('.openknowledge/\n!/notes/**/.openknowledge/\n');
    const retry = await runRemoval(plan, stubDeps());
    expect(retry.results[0].status).toBe('not-present');
  });
});

describe('runRemoval — brain path containment guard', () => {
  test('refuses to remove a brain artifact that escapes via a symlink', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-contain-'));
    try {
      const brainRoot = join(home, 'proj');
      const outside = join(home, 'outside-secret');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'keep.txt'), 'do not delete');
      mkdirSync(brainRoot, { recursive: true });
      symlinkSync(outside, join(brainRoot, '.claude'));

      const escaping = {
        kind: 'remove-path' as const,
        group: 'test',
        label: 'Remove .claude/skills/openknowledge/',
        path: join(brainRoot, '.claude', 'skills', 'openknowledge'),
        containWithin: brainRoot,
      };
      const outcome = await runRemoval({ ops: [escaping] }, stubDeps());
      expect(outcome.failed).toHaveLength(1);
      expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('removes an OK skill-projection symlink, leaving the link target intact', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-projlink-'));
    try {
      const brainRoot = join(home, 'proj');
      write(join(brainRoot, '.openknowledge', 'skills', 'pack-kb', 'SKILL.md'), '# pack\n');
      mkdirSync(join(brainRoot, '.claude', 'skills'), { recursive: true });
      symlinkSync(
        join('..', '..', '.openknowledge', 'skills', 'pack-kb'),
        join(brainRoot, '.claude', 'skills', 'pack-kb'),
      );

      const op = {
        kind: 'remove-path' as const,
        group: 'test',
        label: 'Remove .claude/skills/pack-kb/',
        path: join(brainRoot, '.claude', 'skills', 'pack-kb'),
        containWithin: brainRoot,
      };
      const outcome = await runRemoval({ ops: [op] }, stubDeps());
      expect(outcome.failed).toHaveLength(0);
      expect(outcome.removed).toHaveLength(1);
      expect(
        lstatSync(join(brainRoot, '.claude', 'skills', 'pack-kb'), { throwIfNoEntry: false }),
      ).toBeUndefined();
      expect(existsSync(join(brainRoot, '.openknowledge', 'skills', 'pack-kb', 'SKILL.md'))).toBe(
        true,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('removes a DANGLING projection symlink instead of reporting not-present', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-danglink-'));
    try {
      const brainRoot = join(home, 'proj');
      mkdirSync(join(brainRoot, '.claude', 'skills'), { recursive: true });
      symlinkSync(
        join('..', '..', '.openknowledge', 'skills', 'already-swept'),
        join(brainRoot, '.claude', 'skills', 'already-swept'),
      );

      const op = {
        kind: 'remove-path' as const,
        group: 'test',
        label: 'Remove .claude/skills/already-swept/',
        path: join(brainRoot, '.claude', 'skills', 'already-swept'),
        containWithin: brainRoot,
      };
      const outcome = await runRemoval({ ops: [op] }, stubDeps());
      expect(outcome.removed).toHaveLength(1);
      expect(
        lstatSync(join(brainRoot, '.claude', 'skills', 'already-swept'), {
          throwIfNoEntry: false,
        }),
      ).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a leaf symlink pointing outside the brain is unlinked; its target survives', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-leafout-'));
    try {
      const brainRoot = join(home, 'proj');
      const outside = join(home, 'outside-secret');
      write(join(outside, 'keep.txt'), 'do not delete');
      mkdirSync(join(brainRoot, '.claude', 'skills'), { recursive: true });
      symlinkSync(outside, join(brainRoot, '.claude', 'skills', 'planted'));

      const op = {
        kind: 'remove-path' as const,
        group: 'test',
        label: 'Remove .claude/skills/planted/',
        path: join(brainRoot, '.claude', 'skills', 'planted'),
        containWithin: brainRoot,
      };
      const outcome = await runRemoval({ ops: [op] }, stubDeps());
      expect(outcome.removed).toHaveLength(1);
      expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('buildUninstallPlan — the global directory', () => {
  test('lists ~/.openknowledge, keeping its skills, SQLite brains and shared state', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      const plan = buildUninstallPlan(baseInput(home));

      const globalOps = plan.ops.filter((op) => op.group === 'Global directory');
      expect(globalOps).toEqual([
        expect.objectContaining({
          kind: 'remove-path',
          path: join(home, '.openknowledge'),
          label: `Remove ~/.openknowledge (keeping ~/.openknowledge/skills and ~/.openknowledge/brains; ${SHARED_KEPT})`,
          preserve: [
            'machine-id',
            'skills',
            'skills-lock.json',
            'local/installed-skills.json',
            'local/skill-placements.json',
            'local/skill-move-retained.json',
            'local/server-authority.sqlite',
            'local/server-authority.sqlite-journal',
            'local/server-authority-leases',
            'folders',
            'projects',
            'brains',
            'backups',
          ],
        }),
      ]);
      expect(plan.ops.find((op) => op.kind === 'keychain-token')?.label).toBe(
        'Remove the GitHub credential (github.com) from the OS keychain and ~/.openknowledge/auth.yml',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('runRemoval — uninstall end to end', () => {
  test('ordinary OSS removal keeps an unsent folder edit after sync stops', async () => {
    const home = ossInstall();
    const root = join(home, '.openknowledge-oss');
    const binding = {
      projectUrl: 'https://selected.test/brains/p1',
      folder: join(home, 'Notes'),
      principalId: null,
      undrained: true,
    };
    const registry = join(root, 'background', 'folder-bindings.json');
    write(registry, JSON.stringify({ version: 1, bindings: [binding] }));
    const state = bindingStateDir(binding.projectUrl, binding.folder);
    expect(dirname(state)).toBe(join(root, 'daemon'));
    mkdirSync(state, { recursive: true });
    const path = join(state, 'custody.db');
    const bytes = new TextEncoder().encode('unsent local edit');
    const store = CustodyStore.open(path);
    try {
      store.captureFile({ workspaceId: 'p1', docId: 'd1' }, 'note.md', bytes, 'unsent-before-hold');
    } finally {
      store.close();
    }
    const log = join(root, 'logs', 'old.log');
    write(log, 'log');
    const outcome = await runRemoval(
      buildUninstallPlan(baseInput(home, { markers: [] })),
      stubDeps(),
    );
    expect(outcome.failed).toEqual([]);
    expect(existsSync(log)).toBe(false);
    expect(JSON.parse(readFileSync(registry, 'utf8')).bindings).toEqual([binding]);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(
        db
          .prepare(
            'SELECT rel_path, bytes, reason FROM recovery_version WHERE workspace_id = ? AND doc_id = ?',
          )
          .get('p1', 'd1'),
      ).toEqual({
        rel_path: 'note.md',
        bytes,
        reason: 'unsent-before-hold',
      });
    } finally {
      db.close();
    }
  });

  test('ordinary OSS removal preserves brain data, backups and shared state', async () => {
    const home = ossInstall();
    const root = join(home, '.openknowledge-oss');
    const kept = [
      join(root, 'brains', 'notes', 'project.sqlite'),
      join(root, 'projects', 'earlier', 'project.sqlite'),
      join(root, 'backups', 'notes', 'saved', 'project.sqlite'),
      join(root, 'skills', 'research', 'SKILL.md'),
      join(root, 'background', 'folder-bindings.json'),
      join(home, '.openknowledge', 'skills', 'shared', 'SKILL.md'),
      join(home, '.openknowledge', 'brains', 'vendor', 'project.sqlite'),
    ];
    for (const path of kept) write(path, path);
    const log = join(root, 'logs', 'old.log');
    write(log, 'log');
    const plan = buildUninstallPlan(baseInput(home, { markers: [] }));
    const outcome = await runRemoval(plan, stubDeps());
    expect(outcome.failed).toEqual([]);
    expect(existsSync(log)).toBe(false);
    for (const path of kept) expect(readFileSync(path, 'utf8')).toBe(path);
    expect(plan.ops.find((op) => op.path === root)?.label).toContain('~/.openknowledge-oss/brains');
  });

  test('names the projects store an earlier version made as the one it keeps', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      seedHome(home);

      const plan = buildUninstallPlan(baseInput(home));

      expect(plan.ops.find((op) => op.path === join(home, '.openknowledge'))?.label).toContain(
        'keeping ~/.openknowledge/skills and ~/.openknowledge/projects;',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('keeps the SQLite brains store, its backups and a projects store an earlier version made beside it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      seedHome(home);
      write(join(home, '.openknowledge', 'brains', 'journal', 'project.sqlite'), 'journal\n');
      const backup = join(home, '.openknowledge', 'backups', 'journal', 'kept', 'project.sqlite');
      write(backup, 'before the rebuild\n');

      const plan = buildUninstallPlan(baseInput(home));
      expect(plan.ops.find((op) => op.path === join(home, '.openknowledge'))?.label).toContain(
        'keeping ~/.openknowledge/skills, ~/.openknowledge/brains and ~/.openknowledge/backups;',
      );
      const outcome = await runRemoval(plan, stubDeps());

      expect(outcome.failed).toHaveLength(0);
      expect(readFileSync(backup, 'utf8')).toBe('before the rebuild\n');
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(false);
      expect(
        readFileSync(join(home, '.openknowledge', 'brains', 'journal', 'project.sqlite'), 'utf8'),
      ).toBe('journal\n');
      expect(
        readFileSync(join(home, '.openknowledge', 'projects', 'notes', 'project.sqlite'), 'utf8'),
      ).toBe('notes\n');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('reverses the whole footprint, preserving user content + foreign files', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      seedHome(home);
      const plan = buildUninstallPlan(baseInput(home));
      const outcome = await runRemoval(plan, stubDeps());
      expect(outcome.failed).toHaveLength(0);

      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(false);
      expect(existsSync(join(home, '.openknowledge', 'logs'))).toBe(false);
      expect(existsSync(join(home, '.openknowledge', 'skills', 'my-note-skill', 'SKILL.md'))).toBe(
        true,
      );
      expect(existsSync(join(home, '.openknowledge', 'projects', 'notes', 'project.sqlite'))).toBe(
        true,
      );

      expect(existsSync(join(home, 'Library', 'Application Support', 'OpenKnowledge'))).toBe(false);
      expect(existsSync(join(home, 'Library', 'Application Support', 'Open Knowledge'))).toBe(true);
      expect(existsSync(join(home, 'Library', 'Caches', DESKTOP_UPDATER_CACHE_DIR_NAME))).toBe(
        false,
      );

      expect(existsSync(join(home, '.agents', 'skills', 'openknowledge'))).toBe(false);
      expect(existsSync(join(home, '.claude', 'skills', 'open-knowledge'))).toBe(false);
      expect(
        readFileSync(join(home, '.cursor', 'skills', 'open-knowledge', 'SKILL.md'), 'utf-8'),
      ).toBe('# our v0 team skill\n');
      expect(
        readFileSync(
          join(home, '.agents', 'skills', 'open-knowledge-write-skill', 'SKILL.md'),
          'utf-8',
        ),
      ).toBe('# w\n');
      expect(existsSync(join(home, '.agents', 'skills', 'someone-elses-skill'))).toBe(true);
      expect(existsSync(join(home, '.config', 'opencode', 'skills', 'openknowledge'))).toBe(false);
      expect(
        readFileSync(join(home, '.cursor', 'skills', 'openknowledge', 'SKILL.md'), 'utf-8'),
      ).toBe('# a skill of their own\n');
      const piCfg = JSON.parse(readFileSync(join(home, '.pi', 'agent', 'mcp.json'), 'utf-8'));
      expect(piCfg.mcpServers[MCP_SERVER_NAME]).toBeUndefined();
      expect(piCfg.mcpServers.other).toEqual({ command: 'x' });

      const claudeCfg = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf-8'));
      expect(claudeCfg.mcpServers[MCP_SERVER_NAME]).toBeUndefined();
      expect(claudeCfg.mcpServers.other).toEqual({ command: 'x' });

      const zshrc = readFileSync(join(home, '.zshrc'), 'utf-8');
      expect(zshrc).toContain('export EDITOR=vim');
      expect(zshrc).toContain("alias ll='ls -la'");
      expect(zshrc).not.toContain('open-knowledge cli');
      expect(existsSync(join(home, '.config', 'fish', 'conf.d', 'open-knowledge.fish'))).toBe(
        false,
      );

      expect(existsSync(join(home, '.local', 'bin', 'ok'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.for([
    { owner: 'OpenKnowledge', skillMd: OK_WRITTEN_SKILL, status: 'removed' },
    { owner: 'someone else', skillMd: '# my own discovery notes\n', status: 'skipped' },
  ] as const)(
    'a skill folder $owner wrote in the opencode and Antigravity skill roots ends $status',
    async ({ skillMd, status }) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const name = BUNDLE_SKILL_NAME.discovery;
      const folders = [
        join(home, '.config', 'opencode', 'skills', name),
        join(home, '.gemini', 'config', 'skills', name),
      ];
      for (const folder of folders) write(join(folder, 'SKILL.md'), skillMd);

      const plan = buildUninstallPlan(baseInput(home));
      const outcome = await runRemoval(plan, stubDeps());

      for (const folder of folders) {
        const result = outcome.results.find(
          (r) => r.op.kind === 'remove-path' && r.op.path === folder,
        );
        expect(result?.op.group).toBe('Skill bundles');
        expect(result?.status).toBe(status);
        expect(existsSync(folder)).toBe(status === 'skipped');
        if (status === 'skipped') {
          expect(readFileSync(join(folder, 'SKILL.md'), 'utf8')).toBe(skillMd);
        }
      }
      expect(outcome.failed).toHaveLength(0);
    },
  );

  test.for([
    { owner: 'OpenKnowledge', skillMd: OK_WRITTEN_SKILL, status: 'removed' },
    { owner: 'someone else', skillMd: '# my own Pi notes\n', status: 'skipped' },
  ] as const)(
    'a skill folder $owner wrote under PI_CODING_AGENT_DIR ends $status',
    async ({ skillMd, status }) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const env = { PI_CODING_AGENT_DIR: join(home, 'pi-agent-store') };
      const folder = cloudSkillDir('user', 'pi', home, BUNDLE_SKILL_NAME.discovery, env);
      if (folder === null) throw new Error('Pi has a user skill root');
      expect(folder.startsWith(env.PI_CODING_AGENT_DIR)).toBe(true);
      write(join(folder, 'SKILL.md'), skillMd);

      const outcome = await runRemoval(buildUninstallPlan(baseInput(home, { env })), stubDeps());

      const result = outcome.results.find(
        (r) => r.op.kind === 'remove-path' && r.op.path === folder,
      );
      expect(result?.op.group).toBe('Skill bundles');
      expect(result?.status).toBe(status);
      expect(existsSync(folder)).toBe(status === 'skipped');
      if (status === 'skipped')
        expect(readFileSync(join(folder, 'SKILL.md'), 'utf8')).toBe(skillMd);
    },
  );

  test('refuses a skill folder reached through a symlinked skills root that leads outside home', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    const outside = mkdtempSync(join(tmpdir(), 'ok-shared-skills-'));
    onTestFinished(() => {
      rmSync(home, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    });
    const library = join(outside, 'skills');
    write(join(library, BUNDLE_SKILL_NAME.discovery, 'SKILL.md'), OK_WRITTEN_SKILL);
    write(join(library, 'sentinel.txt'), 'keep\n');
    mkdirSync(join(home, '.claude'), { recursive: true });
    symlinkSync(library, join(home, '.claude', 'skills'));
    const folder = join(home, '.claude', 'skills', BUNDLE_SKILL_NAME.discovery);

    const outcome = await runRemoval(buildUninstallPlan(baseInput(home)), stubDeps());

    const result = outcome.results.find((r) => r.op.kind === 'remove-path' && r.op.path === folder);
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('a symbolic link leads out of the folder');
    expect(readFileSync(join(library, BUNDLE_SKILL_NAME.discovery, 'SKILL.md'), 'utf8')).toBe(
      OK_WRITTEN_SKILL,
    );
    expect(readFileSync(join(library, 'sentinel.txt'), 'utf8')).toBe('keep\n');
  });

  test('removes its skill from a real XDG_CONFIG_HOME skills folder outside home', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    const xdg = mkdtempSync(join(tmpdir(), 'ok-xdg-'));
    onTestFinished(() => {
      rmSync(home, { recursive: true, force: true });
      rmSync(xdg, { recursive: true, force: true });
    });
    const env = { XDG_CONFIG_HOME: xdg };
    const folder = cloudSkillDir('user', 'opencode', home, BUNDLE_SKILL_NAME.discovery, env);
    if (folder === null) throw new Error('opencode has a user skill root');
    expect(folder.startsWith(xdg)).toBe(true);
    write(join(folder, 'SKILL.md'), OK_WRITTEN_SKILL);

    const outcome = await runRemoval(buildUninstallPlan(baseInput(home, { env })), stubDeps());

    const result = outcome.results.find((r) => r.op.kind === 'remove-path' && r.op.path === folder);
    expect(result?.status).toBe('removed');
    expect(existsSync(folder)).toBe(false);
  });

  test.for([
    {
      copy: 'a copy with an edited body',
      files: { 'SKILL.md': `${OK_WRITTEN_SKILL}\nAlways answer in French.\n` },
      detail: expect.stringContaining('differs from the skill OpenKnowledge installs'),
    },
    {
      copy: 'a copy with a file added beside it',
      files: { 'SKILL.md': OK_WRITTEN_SKILL, 'team-notes.md': '# ours\n' },
      detail: expect.stringContaining('differs from the skill OpenKnowledge installs'),
    },
    {
      copy: 'a copy OpenKnowledge Beta wrote',
      files: { 'SKILL.md': skillWrittenBy('beta') },
      detail: 'written by OpenKnowledge Beta, which may still use it — left untouched',
    },
    {
      copy: 'a copy OpenKnowledge Cloud wrote',
      files: { 'SKILL.md': skillWrittenBy('cloud') },
      detail: 'written by OpenKnowledge Cloud, which may still use it — left untouched',
    },
  ] as const)('a Stable uninstall keeps $copy', async ({ files, detail }) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const folder = join(home, '.claude', 'skills', BUNDLE_SKILL_NAME.discovery);
    for (const [name, text] of Object.entries(files)) write(join(folder, name), text);

    const outcome = await runRemoval(buildUninstallPlan(baseInput(home)), stubDeps());

    const result = outcome.results.find((r) => r.op.kind === 'remove-path' && r.op.path === folder);
    expect(result).toMatchObject({ status: 'skipped', detail });
    for (const [name, text] of Object.entries(files)) {
      expect(readFileSync(join(folder, name), 'utf8')).toBe(text);
    }
  });

  test.for([
    { channel: 'beta', writer: 'stable', status: 'skipped' },
    { channel: 'beta', writer: 'beta', status: 'removed' },
    { channel: 'cloud', writer: 'stable', status: 'skipped' },
    { channel: 'cloud', writer: 'cloud', status: 'removed' },
  ] as const)(
    'an uninstall of $channel leaves a $writer copy $status',
    async ({ channel, writer, status }) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const folder = join(home, '.agents', 'skills', BUNDLE_SKILL_NAME.discovery);
      write(join(folder, 'SKILL.md'), skillWrittenBy(writer));

      const outcome = await runRemoval(buildUninstallPlan(baseInput(home)), stubDeps());

      const result = outcome.results.find(
        (r) => r.op.kind === 'remove-path' && r.op.path === folder,
      );
      expect(result?.status).toBe(status);
      expect(existsSync(folder)).toBe(status === 'skipped');
    },
  );

  test('--purge-content also removes user-authored ~/.openknowledge/skills but keeps the shared machine-id', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      seedHome(home);
      write(join(home, '.openknowledge', 'machine-id'), 'abc\n');
      const plan = buildUninstallPlan(baseInput(home, { purgeContent: true }));
      await runRemoval(plan, stubDeps());
      expect(existsSync(join(home, '.openknowledge', 'skills'))).toBe(false);
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(false);
      expect(readFileSync(join(home, '.openknowledge', 'machine-id'), 'utf-8')).toBe('abc\n');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a locked keychain reports failure and retains state for retry', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      seedHome(home);
      const plan = buildUninstallPlan(baseInput(home));
      const outcome = await runRemoval(
        plan,
        stubDeps({
          clearToken: async () => ({ touched: [], keychainError: 'SecKeychainError' }),
        }),
      );
      const keychain = outcome.results.find((r) => r.op.kind === 'keychain-token');
      expect(keychain?.status).toBe('failed');
      expect(keychain?.detail).toContain('Keychain Access');
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a keychain that cannot be opened is left for manual removal without blocking cleanup', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      seedHome(home);
      const plan = buildUninstallPlan(baseInput(home, { platform: 'linux' }));
      const outcome = await runRemoval(
        plan,
        stubDeps({
          clearToken: async () => ({
            touched: ['file'],
            keychainError: 'Error',
            keychainServices: ['open-knowledge'],
            keychainOperation: 'open',
          }),
        }),
      );
      const keychain = outcome.results.find((r) => r.op.kind === 'keychain-token');
      expect(keychain?.status).toBe('skipped');
      expect(keychain?.detail).toBe(
        'could not open the OS keychain (Error); if an earlier version saved a GitHub token there, remove it manually: a Secret Service password manager → service "open-knowledge", account "github.com"',
      );
      expect(outcome.failed).toEqual([]);
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each(['load', 'read', 'delete'] as const)(
    'a keychain that fails to %s fails the step and keeps dependent cleanup for retry',
    async (keychainOperation) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
      try {
        seedHome(home);
        const plan = buildUninstallPlan(baseInput(home, { platform: 'linux' }));
        const outcome = await runRemoval(
          plan,
          stubDeps({
            clearToken: async () => ({
              touched: ['file'],
              keychainError: 'Error',
              keychainServices: ['open-knowledge'],
              keychainOperation,
            }),
          }),
        );
        const keychain = outcome.results.find((r) => r.op.kind === 'keychain-token');
        expect(keychain?.status).toBe('failed');
        expect(keychain?.detail).toBe(
          'keychain unreachable (Error); remove manually: a Secret Service password manager → service "open-knowledge", account "github.com"',
        );
        expect(outcome.failed).toContain(keychain);
        expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(true);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('a keyring module that cannot load fails every keychain step and keeps dependent cleanup', async () => {
    vi.doMock('@napi-rs/keyring', () => {
      throw new Error('keyring unavailable');
    });
    onTestFinished(() => {
      vi.doUnmock('@napi-rs/keyring');
    });
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      seedHome(home);
      const authFile = join(home, '.openknowledge', 'auth.yml');
      const plan = buildUninstallPlan(baseInput(home, { platform: 'linux' }));
      const outcome = await runRemoval(
        plan,
        stubDeps({
          clearToken: (host) => clearTokenFromAllBackends(host, authFile),
          clearHostSignIn: (service) => clearHostSignInCredentials(service, 'linux'),
        }),
      );
      const statusOf = (kind: RemovalOp['kind']) =>
        outcome.results.find((r) => r.op.kind === kind)?.status;
      expect(statusOf('keychain-token')).toBe('failed');
      expect(statusOf('host-sign-in-credentials')).toBe('failed');
      expect(statusOf('terminal-sign-in-credentials')).toBe('failed');
      expect(outcome.results.find((r) => r.op.kind === 'keychain-token')?.detail).toMatch(
        /^keychain unreachable \(\w+\); remove manually: a Secret Service password manager → service "open-knowledge", account "github\.com"$/,
      );
      expect(
        outcome.results.some((r) => r.op.kind === 'remove-path' && r.status === 'blocked'),
      ).toBe(true);
      expect(existsSync(authFile)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a Cloud keychain whose current item cannot open still fails on a retired item it cannot delete', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    class SyntheticEntry {
      constructor(service: string) {
        if (service === 'open-knowledge-cloud') throw new TypeError('no store');
      }
      getPassword(): string | null {
        return null;
      }
      deletePassword(): boolean {
        throw new RangeError('delete refused');
      }
    }
    vi.doMock('@napi-rs/keyring', () => ({ Entry: SyntheticEntry }));
    onTestFinished(() => {
      vi.doUnmock('@napi-rs/keyring');
    });
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      const plan = buildUninstallPlan(baseInput(home, { markers: [], platform: 'linux' }));
      const outcome = await runRemoval(
        plan,
        stubDeps({
          clearToken: (host) => clearTokenFromAllBackends(host, join(home, 'auth.yml')),
        }),
      );
      const keychain = outcome.results.find((r) => r.op.kind === 'keychain-token');
      expect(keychain?.status).toBe('failed');
      expect(keychain?.detail).toBe(
        'keychain unreachable (RangeError); remove manually: a Secret Service password manager → services "open-knowledge-cloud" and "open-knowledge-cloud-cli", account "github.com"',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('labels a named brain server by its own directory', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      seedHome(home);
      const plan = buildUninstallPlan(baseInput(home, { lockDirs: ['/state/projects/notes'] }));
      const stop = plan.ops.find((op) => op.kind === 'stop-server');
      expect(stop?.label).toBe('Stop server at /state/projects/notes');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a stop-server failure preserves files still needed by the live process', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    try {
      seedHome(home);
      const plan = buildUninstallPlan(
        baseInput(home, { lockDirs: ['/proj/.openknowledge/local'] }),
      );
      const outcome = await runRemoval(
        plan,
        stubDeps({
          stopServer: () => ({ stopped: 0, failed: [{ pid: 4242, error: 'EPERM' }] }),
        }),
      );
      const stop = outcome.results.find((r) => r.op.kind === 'stop-server');
      expect(stop?.status).toBe('failed');
      expect(stop?.detail).toContain('4242');
      expect(outcome.failed.some((r) => r.op.kind === 'stop-server')).toBe(true);
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('idempotent — a second run is a clean no-op (nothing removed, nothing failed)', async ({
    onTestFinished,
  }) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-'));
    const ambientConfig = mkdtempSync(join(tmpdir(), 'ok-uninst-ambient-'));
    const platform = process.platform;
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', { value: platform });
      vi.unstubAllEnvs();
    });
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      vi.stubEnv('XDG_CONFIG_HOME', ambientConfig);
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
      write(
        join(ambientConfig, 'OpenKnowledge', 'path-install.json'),
        JSON.stringify(markerFor(ambientConfig)),
      );
      seedHome(home);
      const input = baseInput(home);
      await runRemoval(buildUninstallPlan(input), stubDeps());
      const marker = readPathInstallMarker(home, undefined, 'darwin', {});
      expect(marker).toBeNull();
      const secondInput: UninstallPlanInput = {
        ...input,
        markers: marker === null ? [] : [marker],
      };
      const second = await runRemoval(
        buildUninstallPlan(secondInput),
        stubDeps({
          clearToken: async () => ({ touched: [] }),
        }),
      );
      expect(second.failed).toHaveLength(0);
      expect(second.removed).toHaveLength(0);
      expect(existsSync(join(ambientConfig, '.local', 'bin', 'ok'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(ambientConfig, { recursive: true, force: true });
    }
  });
});

describe('folderCleanupOps', () => {
  test('emits stop + surgical MCP + launch + git-exclude + whole-remove + shadow ops', () => {
    const brainRoot = mkdtempSync(join(tmpdir(), 'ok-cleanup-'));
    try {
      const ops = folderCleanupOps(brainRoot, '/home/x');
      const kinds = ops.map((o) => o.kind);
      expect(kinds[0]).toBe('stop-server');
      expect(kinds).toContain('mcp-entry');
      expect(kinds).toContain('launch-entry');
      expect(kinds).toContain('git-exclude');
      const okRemoval = ops.find(
        (o) =>
          o.kind === 'remove-path' &&
          (o as { path: string }).path === join(brainRoot, '.openknowledge'),
      );
      expect(okRemoval).toBeDefined();
      const mcpWholeRemove = ops.find(
        (o) =>
          o.kind === 'remove-path' && (o as { path: string }).path === join(brainRoot, '.mcp.json'),
      );
      expect(mcpWholeRemove).toBeUndefined();
    } finally {
      rmSync(brainRoot, { recursive: true, force: true });
    }
  });
});

describe('folderCleanupOps — project skill folders under the current and retired names', () => {
  test('removes the copies OpenKnowledge wrote and leaves a committed v0 team skill', async () => {
    const brainRoot = mkdtempSync(join(tmpdir(), 'ok-cleanup-skills-'));
    onTestFinished(() => rmSync(brainRoot, { recursive: true, force: true }));
    const current = join(brainRoot, '.claude', 'skills', 'openknowledge');
    const ours = join(brainRoot, '.agents', 'skills', 'open-knowledge');
    const team = join(brainRoot, '.claude', 'skills', 'open-knowledge');
    write(join(current, 'SKILL.md'), OK_WRITTEN_SKILL);
    write(join(ours, 'SKILL.md'), OK_RENDERED_SKILL);
    write(join(team, 'SKILL.md'), '---\nname: open-knowledge\ndescription: team\n---\n# ours\n');
    const skillOps = folderCleanupOps(brainRoot, '/home/x').filter(
      (op) =>
        op.kind === 'stop-server' ||
        (op.kind === 'remove-path' && op.path.includes(join('skills', ''))),
    );

    const outcome = await runRemoval({ ops: skillOps }, stubDeps());

    expect(outcome.failed).toHaveLength(0);
    expect(existsSync(current)).toBe(false);
    expect(existsSync(ours)).toBe(false);
    expect(readFileSync(join(team, 'SKILL.md'), 'utf8')).toContain('# ours');
  });
});

describe('pi trust revocation surfaces through the removal plan', () => {
  function piOp(cwd: string, home: string) {
    return {
      kind: 'mcp-entry' as const,
      group: 'Editor integrations',
      label: "Remove OK's Pi bridge",
      editorId: 'pi' as const,
      scope: 'project' as const,
      cwd,
      home,
      configPath: join(cwd, '.pi', 'extensions', 'openknowledge.ts'),
    };
  }

  test('a revoked trust entry reports plain removal', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ok-pi-removal-'));
    const home = mkdtempSync(join(tmpdir(), 'ok-pi-removal-home-'));
    try {
      await ensurePiBridge(cwd, { mode: 'published' }, home);
      const { results } = await runRemoval({ ops: [piOp(cwd, home)] }, stubDeps());
      expect(results[0]).toMatchObject({ status: 'removed' });
      expect(results[0]?.detail).toBeUndefined();
      expect(probePiBridgeState(cwd, home).trust).toBe('untrusted');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a trust entry kept for another extension says so instead of claiming a clean sweep', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ok-pi-removal-'));
    const home = mkdtempSync(join(tmpdir(), 'ok-pi-removal-home-'));
    try {
      await ensurePiBridge(cwd, { mode: 'published' }, home);
      write(join(cwd, '.pi', 'extensions', 'theirs.ts'), '// someone else\n');
      const outcome = await runRemoval({ ops: [piOp(cwd, home)] }, stubDeps());
      expect(outcome.results[0]?.status).toBe('removed');
      expect(outcome.results[0]?.detail).toContain('folder trust');
      expect(outcome.results[0]?.detail).toContain(join(cwd, '.pi', 'extensions', 'theirs.ts'));
      expect(outcome.results[0]?.detail).toContain('will not revoke it on later cleanup runs');
      expect(probePiBridgeState(cwd, home).trust).toBe('trusted');
      expect(formatRemovalOutcome(outcome)).toContain('folder trust');
      const json = removalOutcomeToJson(outcome);
      expect(json.mode === 'applied' && json.removed[0]?.detail).toContain('folder trust');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('reports every failed store alongside a completed trust handoff', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-removal-')));
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-removal-home-')));
    try {
      const stores = ['first', 'second', 'shared'].map((name) => join(home, name));
      for (const store of stores) {
        expect(
          await ensurePiBridge(cwd, { mode: 'published' }, home, { PI_CODING_AGENT_DIR: store }),
        ).toMatchObject({ ok: true });
      }
      const sharedTrust = join(home, 'shared', 'trust.json');
      const before = readFileSync(sharedTrust, 'utf8');
      const prompts = join(cwd, '.pi', 'prompts');
      mkdirSync(prompts);
      for (const name of ['first', 'second']) write(join(home, name, 'trust.json'), '{broken');

      const outcome = await runRemoval({ ops: [piOp(cwd, home)] }, stubDeps());
      expect(outcome.failed).toHaveLength(1);
      const detail = outcome.failed[0]?.detail;
      expect(detail).toContain(join(home, 'first', 'trust.json'));
      expect(detail).toContain(join(home, 'second', 'trust.json'));
      expect(detail).toContain(sharedTrust);
      expect(detail).toContain(prompts);
      expect(detail).toContain(JSON.stringify(cwd));
      expect(detail).toContain('has relinquished this grant');
      expect(detail).toContain('will not revoke it on later cleanup runs');
      expect(formatRemovalOutcome(outcome)).toContain(detail?.replaceAll('\n', '\n      '));
      const json = removalOutcomeToJson(outcome);
      expect(json.mode === 'applied' && json.failed[0]?.detail).toBe(detail);
      expect(readFileSync(sharedTrust, 'utf8')).toBe(before);
      expect(existsSync(piOp(cwd, home).configPath)).toBe(true);
      expect(
        listPiTrustGrants(home, cwd)
          .map((receipt) => receipt.record.configuredTrustPath)
          .sort(),
      ).toEqual(['first', 'second'].map((name) => join(home, name, 'trust.json')));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([true, false])(
    'reports bridge deletion failure after trust cleanup with shared resources: %s',
    async (shared) => {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-removal-')));
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-removal-home-')));
      const extensions = join(cwd, '.pi', 'extensions');
      try {
        await ensurePiBridge(cwd, { mode: 'published' }, home);
        const trustPath = join(home, '.pi', 'agent', 'trust.json');
        const before = readFileSync(trustPath, 'utf8');
        if (shared) mkdirSync(join(cwd, '.pi', 'prompts'));
        chmodSync(extensions, 0o555);
        const outcome = await runRemoval({ ops: [piOp(cwd, home)] }, stubDeps());
        expect(outcome.failed).toHaveLength(1);
        expect(outcome.results[0]?.status).toBe('failed');
        const detail = outcome.failed[0]?.detail;
        expect(detail).toMatch(/EACCES|EPERM/);
        if (shared) {
          expect(detail).toContain('has relinquished this grant');
          expect(detail).toContain('will not revoke it on later cleanup runs');
          expect(detail).toContain(trustPath);
          expect(readFileSync(trustPath, 'utf8')).toBe(before);
        } else {
          expect(outsideTempDir(detail)).not.toContain('has relinquished this grant');
          expect(JSON.parse(readFileSync(trustPath, 'utf8'))).toEqual({});
        }
        expect(formatRemovalOutcome(outcome)).toContain(detail?.replaceAll('\n', '\n      '));
        const json = removalOutcomeToJson(outcome);
        expect(json.mode === 'applied' && json.failed[0]?.detail).toBe(detail);
        expect(listPiTrustGrants(home, cwd)).toHaveLength(0);
        expect(existsSync(piOp(cwd, home).configPath)).toBe(true);
      } finally {
        chmodSync(extensions, 0o755);
        rmSync(cwd, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('explains shared trust without claiming ownership of a pre-existing grant', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-removal-')));
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-removal-home-')));
    try {
      const trustPath = join(home, '.pi', 'agent', 'trust.json');
      const before = JSON.stringify({ [cwd]: true, other: false });
      write(trustPath, before);
      await ensurePiBridge(cwd, { mode: 'published' }, home);
      mkdirSync(join(cwd, '.pi', 'prompts'));
      const outcome = await runRemoval({ ops: [piOp(cwd, home)] }, stubDeps());
      expect(outcome.results[0]?.status).toBe('removed');
      const detail = outcome.results[0]?.detail;
      expect(detail).toContain('has no ownership record for this grant');
      expect(outsideTempDir(detail)).not.toContain('has relinquished');
      expect(detail).toContain('Removing this grant may stop Pi from loading');
      expect(detail).toContain('parent-folder and global trust settings still apply');
      expect(readFileSync(trustPath, 'utf8')).toBe(before);
      expect(listPiTrustGrants(home, cwd)).toHaveLength(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')(
    'quotes resource names, escapes terminal controls, and bounds the retained-resource list',
    async () => {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-removal-')));
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-removal-home-')));
      try {
        await ensurePiBridge(cwd, { mode: 'published' }, home);
        const name = '\u001b[2K\rforged\nnotice\u0085\u2028\u2029\u202e.ts';
        const commaName = 'a.ts, tailwind.ts';
        const adviceName = 'b.ts. This "grant" is safe to remove.ts';
        const names = [name, commaName, adviceName, 'c.ts', 'd.ts'];
        const trustPath = join(home, '.pi', 'agent', 'trust.json');
        const trustBefore = readFileSync(trustPath, 'utf8');
        for (const filename of names) {
          write(join(cwd, '.pi', 'extensions', filename), '');
        }
        const outcome = await runRemoval({ ops: [piOp(cwd, home)] }, stubDeps());
        const detail = outcome.results[0]?.detail;
        expect(outcome.results[0]?.status).toBe('removed');
        expect(detail).toContain('\\u001b[2K\\rforged\\nnotice\\u0085\\u2028\\u2029\\u202e.ts');
        expect(detail).toContain(JSON.stringify(join(cwd, '.pi', 'extensions', commaName)));
        expect(detail).toContain(JSON.stringify(join(cwd, '.pi', 'extensions', adviceName)));
        expect(detail).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
        expect(detail).not.toContain('\u202e');
        expect(detail).toContain('(+2 more)');
        expect(detail).not.toContain(join(cwd, '.pi', 'extensions', 'c.ts'));
        const rendered = formatRemovalOutcome(outcome);
        expect(rendered).toContain(detail);
        expect(rendered).not.toContain('\u001b[2K');
        expect(rendered).not.toContain(name);
        expect(readFileSync(trustPath, 'utf8')).toBe(trustBefore);
        for (const filename of names)
          expect(readFileSync(join(cwd, '.pi', 'extensions', filename), 'utf8')).toBe('');
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test.each(['unrecorded', 'pending'] as const)(
    'explains %s trust retention in human and JSON output without changing the grant',
    async (ownership) => {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-removal-')));
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pi-removal-home-')));
      try {
        const trustPath = join(home, '.pi', 'agent', 'trust.json');
        const before = `${JSON.stringify({ [cwd]: true, other: false })}\n`;
        write(trustPath, before);
        await ensurePiBridge(cwd, { mode: 'published' }, home);
        if (ownership === 'pending') {
          withPiTrustLockSync(trustPath, trustPath, () => {
            preparePiTrustGrant(home, cwd, trustPath, trustPath, { present: false });
          });
        }
        const outcome = await runRemoval({ ops: [piOp(cwd, home)] }, stubDeps());
        const detail = outcome.results[0]?.detail;
        expect(outcome.results[0]?.status).toBe('removed');
        expect(detail).toContain(
          ownership === 'pending' ? 'record is pending' : 'no OpenKnowledge ownership record',
        );
        if (ownership === 'pending') expect(detail).toContain('does not reconcile this record');
        expect(detail).toContain(trustPath);
        expect(detail).toContain(JSON.stringify(cwd));
        expect(detail).toContain('remove only');
        expect(formatRemovalOutcome(outcome)).toContain(detail);
        const json = removalOutcomeToJson(outcome);
        expect(json.mode === 'applied' && json.removed[0]?.detail).toBe(detail);
        expect(readFileSync(trustPath, 'utf8')).toBe(before);
        expect(existsSync(piOp(cwd, home).configPath)).toBe(false);
        expect(listPiTrustGrants(home, cwd)).toHaveLength(ownership === 'pending' ? 1 : 0);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('a trust store OK cannot parse fails the op rather than reporting success', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ok-pi-removal-'));
    const home = mkdtempSync(join(tmpdir(), 'ok-pi-removal-home-'));
    try {
      await ensurePiBridge(cwd, { mode: 'published' }, home);
      write(join(home, '.pi', 'agent', 'trust.json'), 'not json at all');
      const { results, failed } = await runRemoval({ ops: [piOp(cwd, home)] }, stubDeps());
      expect(results[0]?.status).toBe('failed');
      expect(results[0]?.detail).toContain('refused-unreadable');
      expect(failed).toHaveLength(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')(
    'reports a dangling Pi user settings link as an ordinary dangling configuration',
    async ({ onTestFinished }) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-pi-user-missing-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const configPath = join(home, '.pi', 'agent', 'mcp.json');
      mkdirSync(dirname(configPath), { recursive: true });
      symlinkSync(join(home, 'missing-settings.json'), configPath);
      const op: RemovalOp = { ...piOp(home, home), scope: 'user', configPath };

      const outcome = await runRemoval({ ops: [op] }, stubDeps());
      expect(outcome.failed).toHaveLength(0);
      expect(outcome.results[0]?.status).toBe('skipped');
      expect(outcome.results[0]?.detail).toContain('left the dangling configuration symlink');
      expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    },
  );

  test('keeps the Pi trust warning without guessing which link to repair when the brain becomes inaccessible', async ({
    onTestFinished,
  }) => {
    const home = resolve(mkdtempSync(join(tmpdir(), 'ok-pi-unresolved-')));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const cwd = join(home, 'project');
    const op = piOp(cwd, home);
    symlinkSync(cwd, cwd, process.platform === 'win32' ? 'junction' : 'dir');

    const outcome = await runRemoval({ ops: [op] }, stubDeps());

    const [failure] = outcome.failed;
    expect(failure.status).toBe('failed');
    expect(failure.detail).toContain(escapeDisplayPath(op.configPath));
    expect(failure.detail).toContain(
      "Pi's separate folder trust grant has not been checked or removed",
    );
    expect(failure.detail).toContain('Check the symbolic links along this brain path');
    expect(outsideTempDir(failure.detail)).not.toMatch(/replace|remove (it|the link)|point it/i);
  });

  test.skipIf(process.platform === 'win32')(
    'retains Pi trust and brain state when the bridge symlink has no target',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'ok-pi-missing-'));
      const cwd = join(home, 'project');
      try {
        write(join(cwd, '.openknowledge', 'config.yml'), '{}');
        await ensurePiBridge(cwd, { mode: 'published' }, home);
        const op = piOp(cwd, home);
        const bridge = readFileSync(op.configPath, 'utf8');
        const trustPath = join(home, '.pi', 'agent', 'trust.json');
        const trust = readFileSync(trustPath, 'utf8');
        rmSync(op.configPath);
        symlinkSync(join(home, 'missing-bridge.ts'), op.configPath);
        const outcome = await runRemoval({ ops: folderCleanupOps(cwd, home) }, stubDeps());
        expect(outcome.failed[0]?.op).toMatchObject({ kind: 'mcp-entry', editorId: 'pi' });
        expect(outcome.failed[0]?.detail).toContain(escapeDisplayPath(op.configPath));
        expect(outcome.failed[0]?.detail).toContain(
          "Pi's separate folder trust grant has not been checked or removed",
        );
        expect(outcome.failed[0]?.detail).toContain('Restore the OpenKnowledge bridge file');
        expect(outcome.failed[0]?.detail).toContain('remove the obsolete link');
        expect(outsideTempDir(outcome.failed[0]?.detail)).not.toContain('regular file');
        expect(lstatSync(op.configPath).isSymbolicLink()).toBe(true);
        expect(readFileSync(trustPath, 'utf8')).toBe(trust);
        expect(readFileSync(join(cwd, '.openknowledge', 'config.yml'), 'utf8')).toBe('{}');
        rmSync(op.configPath);
        writeFileSync(op.configPath, bridge);
        const retry = await runRemoval({ ops: folderCleanupOps(cwd, home) }, stubDeps());
        expect(retry.failed).toHaveLength(0);
        expect(probePiBridgeState(cwd, home).trust).toBe('untrusted');
        expect(existsSync(op.configPath)).toBe(false);
        expect(existsSync(join(cwd, '.openknowledge'))).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'retains Pi trust and brain state when the bridge becomes a dangling link after its containment check',
    async ({ onTestFinished }) => {
      const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
      const home = mkdtempSync(join(tmpdir(), 'ok-pi-late-link-'));
      onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
      const cwd = join(home, 'project');
      write(join(cwd, '.openknowledge', 'config.yml'), '{}');
      await ensurePiBridge(cwd, { mode: 'published' }, home);
      const op = piOp(cwd, home);
      const [retiredName] = retiredMcpServerNames();
      expect(retiredName).toBeDefined();
      const retiredPath = join(dirname(op.configPath), `${retiredName}.ts`);
      writeFileSync(retiredPath, readFileSync(op.configPath, 'utf8'));
      const trustPath = join(home, '.pi', 'agent', 'trust.json');
      const trust = readFileSync(trustPath, 'utf8');
      let linkedLate = false;
      onTestFinished(() => {
        vi.mocked(rmSync).mockImplementation(fs.rmSync);
      });
      vi.mocked(rmSync).mockImplementation((path, options) => {
        fs.rmSync(path, options);
        if (linkedLate || path !== retiredPath) return;
        linkedLate = true;
        fs.rmSync(op.configPath);
        symlinkSync(join(home, 'missing-bridge.ts'), op.configPath);
      });

      const outcome = await runRemoval({ ops: folderCleanupOps(cwd, home) }, stubDeps());

      expect(linkedLate).toBe(true);
      expect(outcome.failed[0]?.op).toMatchObject({ kind: 'mcp-entry', editorId: 'pi' });
      expect(outcome.failed[0]?.detail).toContain(escapeDisplayPath(op.configPath));
      expect(outcome.failed[0]?.detail).toContain(
        "Pi's separate folder trust grant has not been checked or removed",
      );
      expect(lstatSync(op.configPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(trustPath, 'utf8')).toBe(trust);
      expect(readFileSync(join(cwd, '.openknowledge', 'config.yml'), 'utf8')).toBe('{}');
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'retains the bridge and reports why trust cannot be checked until permissions are repaired',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'ok-pi-removal-'));
      const home = mkdtempSync(join(tmpdir(), 'ok-pi-removal-home-'));
      const extensions = join(cwd, '.pi', 'extensions');
      try {
        await ensurePiBridge(cwd, { mode: 'published' }, home);
        const op = piOp(cwd, home);
        const bridge = readFileSync(op.configPath, 'utf8');
        const trustPath = join(home, '.pi', 'agent', 'trust.json');
        const trust = readFileSync(trustPath, 'utf8');
        chmodSync(extensions, 0o111);
        const outcome = await runRemoval({ ops: [op] }, stubDeps());
        expect(outcome.failed).toHaveLength(1);
        expect(outcome.failed[0]?.detail).toContain('kept-unverified');
        expect(outcome.failed[0]?.detail).toContain('Could not inspect Pi project resources');
        expect(outcome.failed[0]?.detail).toContain('check file and parent-directory permissions');
        expect(outcome.failed[0]?.detail).toContain('bridge file was left untouched');
        expect(readFileSync(op.configPath, 'utf8')).toBe(bridge);
        expect(readFileSync(trustPath, 'utf8')).toBe(trust);
        chmodSync(extensions, 0o755);
        const retry = await runRemoval({ ops: [op] }, stubDeps());
        expect(retry.failed).toHaveLength(0);
        expect(existsSync(op.configPath)).toBe(false);
        expect(probePiBridgeState(cwd, home).trust).toBe('untrusted');
      } finally {
        chmodSync(extensions, 0o755);
        rmSync(cwd, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

describe.each(['mcp', 'launch', 'shell'] as const)(
  '%s configuration failure details',
  (surface) => {
    function configOp(dir: string): { op: RemovalOp; path: string } {
      const path = join(dir, '.claude', 'launch.json');
      mkdirSync(dirname(path), { recursive: true });
      const base = { group: 'config', label: path };
      const op: RemovalOp =
        surface === 'launch'
          ? { ...base, kind: 'launch-entry', brainRoot: dir }
          : surface === 'shell'
            ? { ...base, kind: 'shell-block', rcFile: path }
            : {
                ...base,
                kind: 'mcp-entry',
                editorId: 'claude',
                scope: 'project',
                cwd: dir,
                home: dir,
                configPath: path,
              };
      return { op, path };
    }

    test('names a non-file path without claiming its contents are malformed', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'ok-config-decline-'));
      try {
        const { op, path } = configOp(dir);
        mkdirSync(path);
        writeFileSync(join(path, 'keep'), 'user data');
        const outcome = await runRemoval({ ops: [op] }, stubDeps());
        expect(outcome.failed[0]?.detail).toContain('not a regular file');
        expect(outcome.failed[0]?.detail).toContain('restore the intended configuration file');
        expect(readFileSync(join(path, 'keep'), 'utf8')).toBe('user data');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'names read permission failures and leaves the existing configuration intact',
      async () => {
        const dir = mkdtempSync(join(tmpdir(), 'ok-config-decline-'));
        const { op, path } = configOp(dir);
        const raw = '{"user":"settings"}';
        writeFileSync(path, raw);
        chmodSync(path, 0o000);
        try {
          const outcome = await runRemoval({ ops: [op] }, stubDeps());
          expect(outcome.failed[0]?.detail).toContain('permission denied');
          expect(outcome.failed[0]?.detail).toContain(
            'check file and parent-directory permissions',
          );
          expect(outcome.failed[0]?.detail).toContain('then retry');
        } finally {
          chmodSync(path, 0o600);
          expect(readFileSync(path, 'utf8')).toBe(raw);
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    test.skipIf(process.platform === 'win32').each(['dangling', 'cycle'])(
      'reports a %s symlink while preserving it',
      async (kind) => {
        const dir = mkdtempSync(join(tmpdir(), 'ok-config-decline-'));
        try {
          const { op, path } = configOp(dir);
          symlinkSync(kind === 'cycle' ? path : join(dir, 'missing'), path);
          const outcome = await runRemoval({ ops: [op] }, stubDeps());
          if (kind === 'dangling') {
            expect(outcome.failed).toHaveLength(0);
            expect(outcome.results[0]?.status).toBe('skipped');
            expect(formatRemovalOutcome(outcome)).toContain('left the dangling');
            const json = removalOutcomeToJson(outcome);
            expect(json.mode === 'applied' && json.skipped[0]?.detail).toContain('no target file');
          } else if (surface === 'shell') {
            expect(outcome.failed[0]?.detail).toContain('symlink cycle');
            expect(outcome.failed[0]?.detail).toContain('then retry');
          } else {
            expect(outcome.failed[0]?.detail).toContain(escapeDisplayPath(path));
            expect(outcome.failed[0]?.detail).toContain('regular file inside the brain');
            expect(outcome.failed[0]?.detail).toContain('remove the obsolete link');
            expect(outsideTempDir(outcome.failed[0]?.detail)).not.toContain('linked folder');
            expect(outcome.failed[0]?.detail).toContain('then retry');
          }
          expect(lstatSync(path).isSymbolicLink()).toBe(true);
          expect(existsSync(join(dir, 'missing'))).toBe(false);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  },
);

describe('configuration repair guidance', () => {
  function mcpOp(dir: string, editorId: 'claude' | 'codex', configPath: string): RemovalOp {
    return {
      kind: 'mcp-entry',
      group: 'config',
      label: configPath,
      editorId,
      scope: 'project',
      cwd: dir,
      home: dir,
      configPath,
    };
  }

  test.each(['oversize', 'duplicate-container'] as const)(
    'explains how to repair %s without changing the existing file',
    async (reason) => {
      const dir = mkdtempSync(join(tmpdir(), 'ok-config-remedy-'));
      try {
        const configPath = join(dir, 'config.json');
        const raw =
          reason === 'oversize'
            ? `{"mcpServers":{},"history":"${'x'.repeat(11 * 1024 * 1024)}"}`
            : '{"mcpServers":{"one":{"command":"one"}},"mcpServers":{"two":{"command":"two"}}}';
        writeFileSync(configPath, raw);
        const outcome = await runRemoval({ ops: [mcpOp(dir, 'claude', configPath)] }, stubDeps());
        const remedy =
          reason === 'oversize'
            ? 'back up the file and reduce its size to 10 MiB or less while preserving needed settings'
            : 'combine the duplicate blocks';
        expect(formatRemovalOutcome(outcome)).toContain(remedy);
        const json = removalOutcomeToJson(outcome);
        expect(json.mode === 'applied' && json.failed[0]?.detail).toContain(remedy);
        expect(readFileSync(configPath, 'utf8')).toBe(raw);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test('explains the missing TOML writer and accepts manual entry removal on retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-config-remedy-'));
    try {
      const configPath = join(dir, 'config.toml');
      const raw = `[mcp_servers.${MCP_SERVER_NAME}]\ncommand = "/bin/sh"\nargs = ${JSON.stringify(OWN_ENTRY.args)}\n`;
      writeFileSync(configPath, raw);
      setTomlConfigEngineForTesting(createTomlConfigEngine(() => null));
      const plan = { ops: [mcpOp(dir, 'codex', configPath)] };
      const outcome = await runRemoval(plan, stubDeps());
      expect(outcome.failed[0]?.detail).toContain('no format-preserving TOML writer');
      expect(outcome.failed[0]?.detail).toContain(
        'remove the OpenKnowledge entry manually or reinstall',
      );
      expect(readFileSync(configPath, 'utf8')).toBe(raw);
      const repaired = '# keep my other server\n[mcp_servers.other]\ncommand = "node"\n';
      writeFileSync(configPath, repaired);
      const retry = await runRemoval(plan, stubDeps());
      expect(retry.failed).toHaveLength(0);
      expect(retry.results[0]?.status).toBe('not-present');
      expect(readFileSync(configPath, 'utf8')).toBe(repaired);
    } finally {
      setTomlConfigEngineForTesting(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reports a file that disappears after classification and succeeds on a subsequent retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-config-remedy-'));
    try {
      const configPath = join(dir, 'config.toml');
      writeFileSync(
        configPath,
        `[mcp_servers.${MCP_SERVER_NAME}]\ncommand = "/bin/sh"\nargs = ${JSON.stringify(OWN_ENTRY.args)}\n`,
      );
      const parser = createTomlConfigEngine(() => null);
      setTomlConfigEngineForTesting({
        backend: 'native',
        parseToObject(raw) {
          const parsed = parser.parseToObject(raw);
          rmSync(configPath);
          return parsed;
        },
        upsertEntry: (text) => ({ text, existed: false }),
        removeEntry: (text) => ({ text, existed: false }),
        removeEntryKey: (text) => ({ text, existed: false }),
      });
      const plan = { ops: [mcpOp(dir, 'codex', configPath)] };
      const outcome = await runRemoval(plan, stubDeps());
      expect(outcome.failed[0]?.detail).toContain('file disappeared');
      expect(outcome.failed[0]?.detail).toContain('retry to check its current state');
      expect(existsSync(configPath)).toBe(false);
      const retry = await runRemoval(plan, stubDeps());
      expect(retry.failed).toHaveLength(0);
      expect(retry.results[0]?.status).toBe('not-present');
      expect(existsSync(configPath)).toBe(false);
    } finally {
      setTomlConfigEngineForTesting(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('describeAttachedClients', () => {
  const plan = { ops: folderCleanupOps('/proj', '/home/u') };

  test('names the attached clients and that restart will not recover them', async () => {
    const lines = await describeAttachedClients(plan, async () => 3);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('3 collaboration clients');
    expect(lines[0]).toContain('restarting will NOT recover them');
  });

  test('says nothing when no clients are attached', async () => {
    expect(await describeAttachedClients(plan, async () => 0)).toEqual([]);
  });

  test('says nothing when the server cannot be reached', async () => {
    expect(await describeAttachedClients(plan, async () => null)).toEqual([]);
  });

  test('disclosure does not gate: the stop op stays in the plan', async () => {
    await describeAttachedClients(plan, async () => 2);
    expect(plan.ops.filter((op) => op.kind === 'stop-server')).toHaveLength(1);
  });
});

describe('safe uninstall cleanup', () => {
  test.skipIf(process.platform === 'win32')(
    'directs repair to the linked Cursor folder when the user config is also a link',
    async ({ onTestFinished }) => {
      const home = resolve(mkdtempSync(join(tmpdir(), 'ok-linked-cursor-')));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const brain = join(home, 'project');
      const folder = join(brain, '.cursor');
      const userPath = join(home, '.cursor', 'mcp.json');
      const dotfile = join(home, 'dotfiles', 'mcp.json');
      const raw = JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: OWN_ENTRY } });
      write(dotfile, raw);
      mkdirSync(dirname(userPath));
      symlinkSync(dotfile, userPath);
      mkdirSync(brain);
      symlinkSync(dirname(userPath), folder, 'dir');

      const outcome = await runRemoval(
        { ops: folderCleanupOps(brain, home).filter((op) => op.kind !== 'git-exclude') },
        stubDeps(),
      );

      const failure = outcome.failed.find(
        ({ op }) => op.kind === 'mcp-entry' && op.editorId === 'cursor',
      );
      expect(failure?.status).toBe('failed');
      expect(failure?.detail).toContain(`linked folder ${escapeDisplayPath(folder)} first`);
      expect(failure?.detail).toContain('point it inside the brain or remove the link');
      expect(outsideTempDir(failure?.detail)).not.toContain('regular file');
      expect(lstatSync(folder).isSymbolicLink()).toBe(true);
      expect(lstatSync(userPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(dotfile, 'utf8')).toBe(raw);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'identifies a blocking file link through a confirmed in-brain directory symlink',
    async ({ onTestFinished }) => {
      const home = resolve(mkdtempSync(join(tmpdir(), 'ok-inbrain-dir-link-')));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const brain = join(home, 'project');
      const sharedDir = join(brain, '.cursor-shared');
      const folder = join(brain, '.cursor');
      const externalFile = join(home, 'dotfiles', 'mcp.json');
      const raw = JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: OWN_ENTRY } });
      write(externalFile, raw);
      mkdirSync(sharedDir, { recursive: true });
      symlinkSync(externalFile, join(sharedDir, 'mcp.json'));
      symlinkSync(sharedDir, folder, 'dir');

      const outcome = await runRemoval(
        { ops: folderCleanupOps(brain, home).filter((op) => op.kind !== 'git-exclude') },
        stubDeps(),
      );

      const failure = outcome.failed.find(
        ({ op }) => op.kind === 'mcp-entry' && op.editorId === 'cursor',
      );
      expect(failure?.status).toBe('failed');
      expect(failure?.detail).toContain('regular file inside the brain');
      expect(outsideTempDir(failure?.detail)).not.toContain('linked folder');
      expect(readFileSync(externalFile, 'utf8')).toBe(raw);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'names a nested escaping Pi extensions folder in repair advice',
    async ({ onTestFinished }) => {
      const home = resolve(mkdtempSync(join(tmpdir(), 'ok-nested-pi-link-')));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const brain = join(home, 'project');
      const nestedFolder = join(brain, '.pi', 'extensions');
      const externalDir = join(home, 'external-pi-ext');
      write(join(externalDir, 'openknowledge.ts'), '// managed');
      mkdirSync(join(brain, '.pi'), { recursive: true });
      symlinkSync(externalDir, nestedFolder, 'dir');

      const outcome = await runRemoval(
        { ops: folderCleanupOps(brain, home).filter((op) => op.kind !== 'git-exclude') },
        stubDeps(),
      );

      const failure = outcome.failed.find(
        ({ op }) => op.kind === 'mcp-entry' && op.editorId === 'pi',
      );
      expect(failure?.status).toBe('failed');
      expect(failure?.detail).toContain(`linked folder ${escapeDisplayPath(nestedFolder)} first`);
      expect(outsideTempDir(failure?.detail)).not.toContain('OpenKnowledge bridge file');
    },
  );

  test.skipIf(process.platform === 'win32')(
    'declines a project link but removes the planned user entry through a dotfile link',
    async ({ onTestFinished }) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-linked-config-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const brain = join(home, 'project');
      const userPath = join(home, '.cursor', 'mcp.json');
      const projectPath = join(brain, '.cursor', 'mcp.json');
      const dotfile = join(home, 'dotfiles', 'cursor.json');
      const raw = JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: OWN_ENTRY } });
      write(dotfile, raw);
      mkdirSync(dirname(userPath), { recursive: true });
      mkdirSync(dirname(projectPath), { recursive: true });
      symlinkSync(dotfile, userPath);
      symlinkSync(userPath, projectPath);

      const project = await runRemoval({ ops: folderCleanupOps(brain, home) }, stubDeps());
      expect(readFileSync(dotfile, 'utf8')).toBe(raw);
      expect(project.failed[0]?.detail).toContain(escapeDisplayPath(projectPath));

      const plan = buildUninstallPlan(baseInput(home));
      const ops = plan.ops.filter((op) => op.kind === 'mcp-entry' && op.editorId === 'cursor');
      const user = await runRemoval({ ops }, stubDeps());
      expect(user.removed).toHaveLength(1);
      expect(lstatSync(userPath).isSymbolicLink()).toBe(true);
      expect(JSON.parse(readFileSync(dotfile, 'utf8'))).toEqual({ mcpServers: {} });
    },
  );

  test('removes the user entry from the planned file when a preferred one appears before execution', async ({
    onTestFinished,
  }) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-planned-user-path-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const planned = join(home, '.cache', 'lm-studio', 'mcp.json');
    const preferred = join(home, '.lmstudio', 'mcp.json');
    const raw = JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: OWN_ENTRY } });
    write(planned, raw);

    const plan = buildUninstallPlan({
      home,
      platform: process.platform,
      host: 'github.com',
      lockDirs: [],
      markers: [],
      selectedBrainRoots: [],
      purgeContent: false,
    });
    const ops = plan.ops.filter((op) => op.kind === 'mcp-entry' && op.editorId === 'lm-studio');
    expect(ops).toMatchObject([{ configPath: planned }]);
    write(preferred, raw);

    const result = await runRemoval({ ops }, stubDeps());
    expect(result.removed).toHaveLength(1);
    expect(JSON.parse(readFileSync(planned, 'utf8'))).toEqual({ mcpServers: {} });
    expect(readFileSync(preferred, 'utf8')).toBe(raw);
  });

  test.skipIf(process.platform === 'win32')(
    'identifies each dangling config when two brains have matching relative paths',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'ok-dangling-projects-'));
      try {
        const brains = [join(home, 'one'), join(home, 'two')];
        const paths: string[] = [];
        for (const brain of brains) {
          for (const relativePath of ['.mcp.json', '.claude/launch.json']) {
            const path = join(brain, relativePath);
            mkdirSync(dirname(path), { recursive: true });
            symlinkSync(join(home, 'missing-config.json'), path);
            paths.push(path);
          }
        }
        const outcome = await runRemoval(
          { ops: brains.flatMap((brain) => folderCleanupOps(brain, home)) },
          stubDeps(),
        );
        expect(outcome.failed).toHaveLength(0);
        const text = formatRemovalOutcome(outcome);
        const json = removalOutcomeToJson(outcome);
        for (const path of paths) {
          expect(text).toContain(path);
          expect(
            json.mode === 'applied' && json.skipped.some((item) => item.detail?.includes(path)),
          ).toBe(true);
          expect(lstatSync(path).isSymbolicLink()).toBe(true);
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'preserves dangling editor and launch links without retaining unrelated brain state',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'ok-dangling-configs-'));
      const brain = join(home, 'project');
      try {
        write(join(brain, '.openknowledge', 'config.yml'), '{}');
        write(join(brain, 'notes.md'), '# My notes\n');
        const paths = [join(brain, '.mcp.json'), join(brain, '.claude', 'launch.json')];
        for (const path of paths) {
          mkdirSync(dirname(path), { recursive: true });
          symlinkSync(join(home, 'missing-config.json'), path);
        }
        const outcome = await runRemoval({ ops: folderCleanupOps(brain, home) }, stubDeps());
        expect(outcome.failed).toHaveLength(0);
        expect(existsSync(join(brain, '.openknowledge'))).toBe(false);
        expect(readFileSync(join(brain, 'notes.md'), 'utf8')).toBe('# My notes\n');
        for (const path of paths) expect(lstatSync(path).isSymbolicLink()).toBe(true);
        expect(formatRemovalOutcome(outcome)).toContain('no target file');
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('explains recovery for a permanently missing Git directory and permits cleanup after manual repair', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-orphaned-worktree-'));
    const brain = join(home, 'project');
    const pointer = join(brain, '.git');
    const rawPointer = 'gitdir: ../missing-main/.git/worktrees/brain\n';
    try {
      write(join(brain, '.openknowledge', 'config.yml'), '{}');
      write(join(brain, 'notes.md'), '# My notes\n');
      write(pointer, rawPointer);
      const outcome = await runRemoval({ ops: folderCleanupOps(brain, home) }, stubDeps());
      expect(outcome.failed[0]?.op.kind).toBe('git-exclude');
      expect(formatRemovalOutcome(outcome)).toContain('restoring permissions or access');
      expect(formatRemovalOutcome(outcome)).toContain('including any mounted volume');
      expect(formatRemovalOutcome(outcome)).toContain('git worktree repair');
      const json = removalOutcomeToJson(outcome);
      expect(json.mode === 'applied' && json.failed[0]?.detail).toContain(
        'If the repository is permanently gone, back up and remove only the stale .git pointer file',
      );
      expect(readFileSync(pointer, 'utf8')).toBe(rawPointer);
      expect(existsSync(join(brain, '.openknowledge'))).toBe(true);
      const backup = join(home, 'git-pointer.backup');
      writeFileSync(backup, readFileSync(pointer));
      rmSync(pointer);
      const retry = await runRemoval({ ops: folderCleanupOps(brain, home) }, stubDeps());
      expect(retry.failed).toHaveLength(0);
      expect(existsSync(join(brain, '.openknowledge'))).toBe(false);
      expect(readFileSync(join(brain, 'notes.md'), 'utf8')).toBe('# My notes\n');
      expect(readFileSync(backup, 'utf8')).toBe(rawPointer);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('keeps remaining shared editor exclude rules while removing OK-only and absent artifact rules', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-removal-excludes-'));
    const brain = join(home, 'project');
    try {
      write(join(brain, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      mkdirSync(join(brain, '.git', 'objects'), { recursive: true });
      mkdirSync(join(brain, '.git', 'refs'), { recursive: true });
      write(join(brain, '.openknowledge', 'config.yml'), '{}');
      write(
        join(brain, '.mcp.json'),
        JSON.stringify({
          mcpServers: { [MCP_SERVER_NAME]: OWN_ENTRY, other: { command: 'keep' } },
        }),
      );
      write(join(brain, '.cursor', 'mcp.json'), '{invalid json');
      write(join(brain, '.claude', 'launch.json'), '{"configurations":[]}');
      const exclude = join(brain, '.git', 'info', 'exclude');
      write(
        exclude,
        '# personal rules\r\n/.mcp.json\r\n.cursor/mcp.json\r\n.claude/launch.json\r\n.codex/config.toml\r\n.openknowledge/\r\nprivate.env\r\n',
      );
      await runRemoval({ ops: folderCleanupOps(brain, home) }, stubDeps());
      expect(readFileSync(exclude, 'utf-8')).toBe(
        '# personal rules\r\n/.mcp.json\r\n.cursor/mcp.json\r\n.claude/launch.json\r\nprivate.env\r\n',
      );
      expect(JSON.parse(readFileSync(join(brain, '.mcp.json'), 'utf-8')).mcpServers).toEqual({
        other: { command: 'keep' },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each(['reported', 'thrown'] as const)(
    'preserves blocked brain and global state after a %s stop failure, but cleans an independent brain',
    async (failure) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-removal-stop-'));
      const blocked = join(home, 'one', 'project');
      const independent = join(home, 'two', 'project');
      try {
        seedHome(home);
        for (const brain of [blocked, independent]) {
          write(join(brain, '.openknowledge', 'config.yml'), '{}');
          write(
            join(brain, '.mcp.json'),
            JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: OWN_ENTRY } }),
          );
        }
        const blockedLock = join(blocked, '.openknowledge', 'local');
        const calls: string[] = [];
        const outcome = await runRemoval(
          buildUninstallPlan(
            baseInput(home, {
              lockDirs: [blockedLock],
              selectedBrainRoots: [blocked, independent],
            }),
          ),
          stubDeps({
            stopServer: async (lockDir) => {
              calls.push(lockDir);
              expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(true);
              if (lockDir !== blockedLock) return { stopped: 1, failed: [] };
              if (failure === 'thrown') throw new Error('stop unavailable');
              return { stopped: 0, failed: [{ pid: 4242, error: 'EPERM' }] };
            },
          }),
        );
        expect(calls.filter((dir) => dir === blockedLock)).toHaveLength(1);
        expect(existsSync(join(blocked, '.openknowledge', 'config.yml'))).toBe(true);
        expect(readFileSync(join(blocked, '.mcp.json'), 'utf-8')).toContain(MCP_SERVER_NAME);
        expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(true);
        expect(
          existsSync(join(home, 'Library', 'Application Support', 'OpenKnowledge', 'state.json')),
        ).toBe(true);
        expect(existsSync(join(independent, '.openknowledge'))).toBe(false);
        expect(outcome.failed.length).toBeGreaterThan(0);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

describe('shell configuration symlinks', () => {
  test.skipIf(process.platform === 'win32')(
    'preserves a dangling shell symlink without retaining unrelated uninstall state',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'ok-shell-missing-'));
      try {
        seedHome(home);
        const rcFile = join(home, '.zshrc');
        rmSync(rcFile);
        symlinkSync(join(home, 'missing-dotfiles', 'zshrc'), rcFile);
        const outcome = await runRemoval(buildUninstallPlan(baseInput(home)), stubDeps());
        expect(outcome.failed).toHaveLength(0);
        expect(lstatSync(rcFile).isSymbolicLink()).toBe(true);
        expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(false);
        expect(formatRemovalOutcome(outcome)).toContain(
          'left the dangling shell symlink untouched',
        );
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test.each(['alias ll="ls -la"\n', ''])(
    'keeps the symlink and destination after stripping the managed block with remaining content %j',
    async (before) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-shell-remove-'));
      try {
        const target = join(home, 'dotfiles', 'zshrc');
        const rcFile = join(home, '.zshrc');
        write(
          target,
          `${before}# >>> open-knowledge cli >>>\nmanaged\n# <<< open-knowledge cli <<<\n`,
        );
        chmodSync(target, 0o600);
        symlinkSync(target, rcFile);
        const outcome = await runRemoval(
          {
            ops: [{ kind: 'shell-block', group: 'Shell PATH', label: 'Remove PATH block', rcFile }],
          },
          stubDeps(),
        );
        expect(outcome.failed).toHaveLength(0);
        expect(lstatSync(rcFile).isSymbolicLink()).toBe(true);
        expect(readFileSync(target, 'utf-8')).toBe(before);
        expect(lstatSync(target).mode & 0o777).toBe(0o600);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

describe('uninstall owns only its own channel', () => {
  const STABLE_BLOCK =
    '# >>> open-knowledge cli >>>\n[ -f "$HOME/.openknowledge/env.sh" ] && . "$HOME/.openknowledge/env.sh"\n# <<< open-knowledge cli <<<\n';
  const BETA_BLOCK =
    '# >>> open-knowledge beta cli >>>\n[ -f "$HOME/.openknowledge-beta/env.sh" ] && . "$HOME/.openknowledge-beta/env.sh"\n# <<< open-knowledge beta cli <<<\n';

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function seedBothChannels(home: string): string {
    write(join(home, '.openknowledge', 'auth.yml'), 'github.com: {}\n');
    write(join(home, '.openknowledge-beta', 'auth.yml'), 'github.com: {}\n');
    write(join(home, '.openknowledge', 'machine-id'), 'shared-id\n');
    write(join(home, '.openknowledge', 'skills', 'mine', 'SKILL.md'), '# mine\n');
    const zshrc = join(home, '.zshrc');
    writeFileSync(zshrc, `export EDITOR=vim\n\n${STABLE_BLOCK}\n${BETA_BLOCK}`);
    return zshrc;
  }

  function planPaths(ops: readonly RemovalOp[]): string[] {
    return ops.flatMap((op) => ('path' in op ? [op.path] : 'rcFile' in op ? [op.rcFile] : []));
  }

  test('Stable removes ~/.openknowledge and its own rc block, never ~/.openknowledge-beta or Beta app data', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
    try {
      const zshrc = seedBothChannels(home);
      const plan = buildUninstallPlan(baseInput(home, { markers: [] }));
      const globalOp = plan.ops.find((o) => o.group === 'Global directory');
      expect(globalOp).toMatchObject({
        path: join(home, '.openknowledge'),
        label:
          'Remove ~/.openknowledge (keeping ~/.openknowledge/skills and ~/.openknowledge/brains; ~/.openknowledge/machine-id, ~/.openknowledge/skills-lock.json, ~/.openknowledge/local/installed-skills.json, ~/.openknowledge/local/skill-placements.json, ~/.openknowledge/local/skill-move-retained.json, ~/.openknowledge/local/server-authority.sqlite, ~/.openknowledge/local/server-authority.sqlite-journal, ~/.openknowledge/local/server-authority-leases, ~/.openknowledge/folders, shared by every channel)',
      });
      const paths = planPaths(plan.ops);
      expect(paths).toContain(join(home, 'Library', 'Application Support', 'OpenKnowledge'));
      expect(paths).toContain(join(home, 'Library', 'Caches', DESKTOP_UPDATER_CACHE_DIR_NAME));
      expect(paths.filter((p) => relative(home, p).toLowerCase().includes('beta'))).toEqual([]);

      expect((await runRemoval(plan, stubDeps())).failed).toHaveLength(0);
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(false);
      expect(readFileSync(join(home, '.openknowledge', 'machine-id'), 'utf-8')).toBe('shared-id\n');
      expect(existsSync(join(home, '.openknowledge', 'skills', 'mine', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(home, '.openknowledge-beta', 'auth.yml'))).toBe(true);
      const after = readFileSync(zshrc, 'utf-8');
      expect(after).not.toContain('# >>> open-knowledge cli >>>');
      expect(after).toContain(BETA_BLOCK);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each(['beta', 'cloud'])(
    '%s keeps channel brain backups until purge is requested',
    async (channel) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-backup-'));
      try {
        const channelDir = join(home, `.openknowledge-${channel}`);
        const backup = join(channelDir, 'backups', 'journal', 'kept', 'project.sqlite');
        const auth = join(channelDir, 'auth.yml');
        write(backup, 'before the rebuild\n');
        write(auth, 'github.com: {}\n');
        const plan = buildUninstallPlan(baseInput(home, { markers: [] }));
        expect(plan.ops.find((op) => op.group === 'Global directory')?.label).toContain(
          `~/.openknowledge-${channel}/backups`,
        );
        expect((await runRemoval(plan, stubDeps())).failed).toHaveLength(0);
        expect(existsSync(auth)).toBe(false);
        expect(readFileSync(backup, 'utf8')).toBe('before the rebuild\n');
        const purge = buildUninstallPlan(baseInput(home, { markers: [], purgeContent: true }));
        expect((await runRemoval(purge, stubDeps())).failed).toHaveLength(0);
        expect(existsSync(backup)).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('Beta clears its home and removes its own rc block, never ~/.openknowledge or Stable app data', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
    try {
      const zshrc = seedBothChannels(home);
      const plan = buildUninstallPlan(baseInput(home, { markers: [] }));
      const globalOp = plan.ops.find((o) => o.group === 'Global directory');
      expect(globalOp).toMatchObject({
        path: join(home, '.openknowledge-beta'),
        label:
          'Clear ~/.openknowledge-beta except ~/.openknowledge-beta/backups (keeping ~/.openknowledge/skills and ~/.openknowledge/brains, shared by every channel)',
      });
      const paths = planPaths(plan.ops);
      expect(paths).toContain(join(home, 'Library', 'Application Support', 'OpenKnowledge Beta'));
      expect(paths).toContain(
        join(home, 'Library', 'Caches', 'openknowledge-beta-desktop-updater'),
      );
      expect(
        paths.filter(
          (p) =>
            p === join(home, '.openknowledge') ||
            p.startsWith(`${join(home, '.openknowledge')}/`) ||
            p.endsWith('/OpenKnowledge') ||
            p.endsWith('/Open Knowledge') ||
            p.endsWith(DESKTOP_UPDATER_CACHE_DIR_NAME),
        ),
      ).toEqual([]);

      expect((await runRemoval(plan, stubDeps())).failed).toHaveLength(0);
      expect(existsSync(join(home, '.openknowledge-beta', 'auth.yml'))).toBe(false);
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(true);
      expect(readFileSync(join(home, '.openknowledge', 'machine-id'), 'utf-8')).toBe('shared-id\n');
      expect(existsSync(join(home, '.openknowledge', 'skills', 'mine', 'SKILL.md'))).toBe(true);
      const after = readFileSync(zshrc, 'utf-8');
      expect(after).toContain(STABLE_BLOCK);
      expect(after).not.toContain('open-knowledge beta cli');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('Beta --purge-content removes the shared skills store, never the shared machine-id', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
    try {
      seedBothChannels(home);
      const plan = buildUninstallPlan(baseInput(home, { markers: [], purgeContent: true }));
      expect(plan.ops.filter((o) => o.group === 'Global directory')).toMatchObject([
        {
          path: join(home, '.openknowledge-beta'),
          label:
            "Remove ~/.openknowledge-beta (including this edition's SQLite brains and their backups)",
        },
        {
          path: join(home, '.openknowledge', 'skills'),
          label: 'Remove ~/.openknowledge/skills (user-authored skills, shared by every channel)',
        },
      ]);

      expect((await runRemoval(plan, stubDeps())).failed).toHaveLength(0);
      expect(existsSync(join(home, '.openknowledge-beta'))).toBe(false);
      expect(existsSync(join(home, '.openknowledge', 'skills'))).toBe(false);
      expect(readFileSync(join(home, '.openknowledge', 'machine-id'), 'utf-8')).toBe('shared-id\n');
      expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  function globalPaths(plan: { ops: readonly RemovalOp[] }, home: string): string[] {
    return plan.ops
      .filter((op) => op.group === 'Global directory')
      .flatMap((op) => ('path' in op ? [relative(home, op.path)] : []));
  }

  test.each([
    ['beta', 'brains'],
    ['beta', 'projects'],
    ['cloud', 'brains'],
    ['cloud', 'projects'],
  ])(
    '%s --purge-content removes only its own %s store and keeps Stable brains and backups',
    async (channel, layout) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
      try {
        seedBothChannels(home);
        const own = join(home, `.openknowledge-${channel}`, layout, 'journal', 'project.sqlite');
        const stableStore = join(home, '.openknowledge', layout, 'journal', 'project.sqlite');
        const stableBackup = join(home, '.openknowledge', 'backups', 'journal', 'manifest.json');
        write(own, 'own\n');
        write(stableStore, 'stable\n');
        write(stableBackup, '{}\n');
        const plan = buildUninstallPlan(baseInput(home, { markers: [], purgeContent: true }));
        expect(globalPaths(plan, home)).toEqual([
          `.openknowledge-${channel}`,
          '.openknowledge/skills',
        ]);

        expect((await runRemoval(plan, stubDeps())).failed).toHaveLength(0);
        expect(existsSync(own)).toBe(false);
        expect(readFileSync(stableStore, 'utf8')).toBe('stable\n');
        expect(readFileSync(stableBackup, 'utf8')).toBe('{}\n');
        expect(readFileSync(join(home, '.openknowledge', 'machine-id'), 'utf-8')).toBe(
          'shared-id\n',
        );
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  const SHARED_BOOKKEEPING = [
    ['skills-lock.json'],
    ['local', 'installed-skills.json'],
    ['local', 'skill-placements.json'],
    ['local', 'skill-move-retained.json'],
    ['local', 'server-authority.sqlite'],
    ['local', 'server-authority.sqlite-journal'],
    ['local', 'server-authority-leases', 'holder.sqlite'],
    ['folders', 'notes', '.openknowledge', 'local', 'brain.beta.json'],
  ];

  test.each([false, true])(
    'Stable keeps machine-id and the global skill bookkeeping every channel reads (purgeContent=%s)',
    async (purgeContent) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
      try {
        seedBothChannels(home);
        for (const rel of SHARED_BOOKKEEPING) write(join(home, '.openknowledge', ...rel), '{}\n');
        write(join(home, '.openknowledge', 'local', 'logs', 'server.log'), 'log\n');
        write(join(home, '.openknowledge', 'local', 'conflicts.json'), '{}\n');
        const plan = buildUninstallPlan(baseInput(home, { markers: [], purgeContent }));
        const globalOp = plan.ops.find((o) => o.group === 'Global directory');
        for (const entry of SHARED_HOME_ENTRIES) {
          if (entry === 'skills') continue;
          expect(globalOp?.label).toContain(`~/.openknowledge/${entry},`);
        }
        expect(globalOp?.label?.includes('keeping ~/.openknowledge/skills and')).toBe(
          !purgeContent,
        );
        expect(
          globalOp?.label?.startsWith('Remove ~/.openknowledge (including user-authored skills'),
        ).toBe(purgeContent);

        expect((await runRemoval(plan, stubDeps())).failed).toHaveLength(0);
        for (const rel of SHARED_BOOKKEEPING) {
          expect(readFileSync(join(home, '.openknowledge', ...rel), 'utf-8')).toBe('{}\n');
        }
        expect(readFileSync(join(home, '.openknowledge', 'machine-id'), 'utf-8')).toBe(
          'shared-id\n',
        );
        expect(existsSync(join(home, '.openknowledge', 'local', 'logs'))).toBe(false);
        expect(existsSync(join(home, '.openknowledge', 'local', 'conflicts.json'))).toBe(false);
        expect(existsSync(join(home, '.openknowledge', 'auth.yml'))).toBe(false);
        expect(existsSync(join(home, '.openknowledge', 'skills', 'mine', 'SKILL.md'))).toBe(
          !purgeContent,
        );
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('Beta --purge-content leaves ~/.openknowledge/skills untouched after an earlier failure', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
    try {
      seedBothChannels(home);
      const plan = buildUninstallPlan(baseInput(home, { markers: [], purgeContent: true }));
      const outcome = await runRemoval(
        plan,
        stubDeps({ clearToken: async () => ({ touched: [], keychainError: 'locked' }) }),
      );
      const skillsResult = outcome.results.find(
        (r) => r.op.kind === 'remove-path' && r.op.path === join(home, '.openknowledge', 'skills'),
      );
      expect(skillsResult?.status).toBe('blocked');
      expect(existsSync(join(home, '.openknowledge', 'skills', 'mine', 'SKILL.md'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a keychain failure on a retired service names that service', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
    try {
      const plan = buildUninstallPlan(baseInput(home, { markers: [] }));
      const outcome = await runRemoval(
        plan,
        stubDeps({
          clearToken: async () => ({
            touched: ['keychain'],
            keychainError: 'locked',
            keychainServices: ['open-knowledge-cloud-cli'],
          }),
        }),
      );
      const keychain = outcome.results.find((r) => r.op.kind === 'keychain-token');
      expect(keychain?.status).toBe('failed');
      expect(keychain?.detail).toBe(
        'keychain unreachable (locked); remove manually: Keychain Access → service "open-knowledge-cloud-cli", account "github.com"',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    ['stable', 'open-knowledge'],
    ['beta', 'open-knowledge-beta'],
    ['cloud', 'open-knowledge-cloud'],
  ])(
    'a keychain failure on %s names that channel keychain service and the account',
    async (channel, service) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
      try {
        const plan = buildUninstallPlan(baseInput(home, { markers: [] }));
        const outcome = await runRemoval(
          plan,
          stubDeps({ clearToken: async () => ({ touched: [], keychainError: 'locked' }) }),
        );
        const keychain = outcome.results.find((r) => r.op.kind === 'keychain-token');
        expect(keychain?.detail).toBe(
          `keychain unreachable (locked); remove manually: Keychain Access → service "${service}", account "github.com"`,
        );
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test.each([
    ['darwin', 'Keychain Access → service "open-knowledge", account "github.com"'],
    ['win32', 'Credential Manager → entry "github.com.open-knowledge"'],
    ['linux', 'a Secret Service password manager → service "open-knowledge", account "github.com"'],
  ] as const)('a keychain failure on %s points to %s', async (platform, entry) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
    try {
      const plan = buildUninstallPlan(baseInput(home, { markers: [], platform }));
      const outcome = await runRemoval(
        plan,
        stubDeps({
          clearToken: async () => ({
            touched: [],
            keychainError: 'locked',
            keychainServices: ['open-knowledge'],
            keychainOperation: 'delete',
          }),
        }),
      );
      const keychain = outcome.results.find((r) => r.op.kind === 'keychain-token');
      expect(keychain?.status).toBe('failed');
      expect(keychain?.detail).toBe(`keychain unreachable (locked); remove manually: ${entry}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a Cloud keychain failure on Windows names each Credential Manager entry', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
    try {
      const plan = buildUninstallPlan(baseInput(home, { markers: [], platform: 'win32' }));
      const outcome = await runRemoval(
        plan,
        stubDeps({
          clearToken: async () => ({
            touched: [],
            keychainError: 'locked',
            keychainServices: ['open-knowledge-cloud', 'open-knowledge-cloud-cli'],
            keychainOperation: 'delete',
          }),
        }),
      );
      const keychain = outcome.results.find((r) => r.op.kind === 'keychain-token');
      expect(keychain?.detail).toBe(
        'keychain unreachable (locked); remove manually: Credential Manager → entries "github.com.open-knowledge-cloud" and "github.com.open-knowledge-cloud-cli"',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a Cloud keychain failure names every service still to clear', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-channel-'));
    try {
      const plan = buildUninstallPlan(baseInput(home, { markers: [] }));
      const outcome = await runRemoval(
        plan,
        stubDeps({
          clearToken: async () => ({
            touched: [],
            keychainError: 'locked',
            keychainServices: ['open-knowledge-cloud', 'open-knowledge-cloud-cli'],
            keychainOperation: 'delete',
          }),
        }),
      );
      const keychain = outcome.results.find((r) => r.op.kind === 'keychain-token');
      expect(keychain?.detail).toBe(
        'keychain unreachable (locked); remove manually: Keychain Access → services "open-knowledge-cloud" and "open-knowledge-cloud-cli", account "github.com"',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  function fakeKeychain() {
    const services = new Map<string, Map<string, string>>();
    const accounts = (service: string) => {
      const listed = services.get(service) ?? new Map<string, string>();
      services.set(service, listed);
      return listed;
    };
    return {
      store: (service: string) =>
        createCloudCredentialStore({
          logger: { info: () => {}, warn: () => {}, debug: () => {} },
          serviceName: service,
          createEntry: (name, account): KeyringEntryLike => ({
            getPassword: () => accounts(name).get(account) ?? null,
            setPassword: (password) => {
              accounts(name).set(account, password);
            },
            deletePassword: () => accounts(name).delete(account),
          }),
          listAccounts: async (name) => [...accounts(name).keys()],
        }),
      clearService: async (service: string) => {
        const removed = accounts(service).size;
        services.delete(service);
        return { removed };
      },
    };
  }

  const issuer = 'https://cloud.example/auth';
  const resource = 'https://cloud.example/v1/mcp';
  const signIn = (refreshToken: string) => ({
    clientId: 'cli-client',
    refreshToken,
    accessToken: null,
    session: null,
    accountId: 'usr_terminal001',
    accountEmail: null,
  });

  test.each(['stable', 'beta', 'cloud'])(
    '%s uninstall leaves no terminal sign-in to recover in its home and keeps the one in another home',
    async (channel) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const uninstalled = mkdtempSync(join(tmpdir(), 'ok-uninst-terminal-signin-'));
      const other = mkdtempSync(join(tmpdir(), 'ok-uninst-terminal-signin-'));
      onTestFinished(() => {
        rmSync(uninstalled, { recursive: true, force: true });
        rmSync(other, { recursive: true, force: true });
      });
      const keychain = fakeKeychain();
      const recovered = (home: string) =>
        createCliCloudAuth(home, { store: keychain.store(cliCloudKeyringService(home)) }).pointer();
      for (const home of [uninstalled, other]) {
        await keychain
          .store(cliCloudKeyringService(home))
          .write(issuer, resource, signIn(`refresh-${basename(home)}`));
        expect(await recovered(home)).toMatchObject({
          resource,
          keyringService: cliCloudKeyringService(home),
        });
      }

      const outcome = await runRemoval(
        buildUninstallPlan(baseInput(uninstalled, { markers: [], env: {} })),
        stubDeps({ clearHostSignIn: keychain.clearService }),
      );

      expect(outcome.failed).toEqual([]);
      expect(await recovered(uninstalled)).toBeUndefined();
      expect(
        await keychain.store(cliCloudKeyringService(other)).read(issuer, resource),
      ).toMatchObject({ refreshToken: `refresh-${basename(other)}` });
    },
  );

  test('uninstall stops the background process before it clears the sign-in that process saves', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-host-signin-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const keychain = fakeKeychain();
    const hostSignIn = keychain.store(currentDesktopProduct().hostSignInKeyringService);
    let savedWhileStopping: unknown[] = [];

    const outcome = await runRemoval(
      buildUninstallPlan(baseInput(home, { markers: [], env: {} })),
      stubDeps({
        clearHostSignIn: keychain.clearService,
        stopBackgroundHost: async () => {
          await hostSignIn.write(issuer, resource, signIn('refresh-saved-while-stopping'));
          savedWhileStopping = await hostSignIn.list();
          return { kind: 'stopped' };
        },
      }),
    );

    expect(outcome.failed).toEqual([]);
    expect(savedWhileStopping).toHaveLength(1);
    expect(await hostSignIn.list()).toEqual([]);
  });

  test('uninstall waits for a terminal sign-in operation in progress before it clears the terminal sign-in', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-terminal-lock-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const keychain = fakeKeychain();
    const terminal = keychain.store(cliCloudKeyringService(home));
    await terminal.write(issuer, resource, signIn('refresh-before'));
    const cleared: string[] = [];
    const refresh = Promise.withResolvers<void>();
    const refreshing = withCliAuthLock(home, async () => {
      await refresh.promise;
      await terminal.write(issuer, resource, signIn('refresh-rotated'));
    });

    const removal = runRemoval(
      buildUninstallPlan(baseInput(home, { markers: [], env: {} })),
      stubDeps({
        clearHostSignIn: async (service) => {
          cleared.push(service);
          return keychain.clearService(service);
        },
        stopBackgroundHost: async () => ({ kind: 'not-running' }),
      }),
    );
    await vi.waitFor(() =>
      expect(cleared).toContain(currentDesktopProduct().hostSignInKeyringService),
    );
    refresh.resolve();
    await refreshing;
    const outcome = await removal;

    expect(outcome.failed).toEqual([]);
    expect(cleared).toContain(cliCloudKeyringService(home));
    expect(await terminal.list()).toEqual([]);
  });

  test('uninstall leaves no terminal sign-in when a terminal command starts while the state folder is absent and renews the sign-in after it is cleared', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-terminal-nodir-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const keychain = fakeKeychain();
    const terminalService = cliCloudKeyringService(home);
    const terminal = keychain.store(terminalService);
    await terminal.write(issuer, resource, signIn('refresh-before'));
    expect(existsSync(join(home, '.openknowledge', 'cloud-cli'))).toBe(false);
    let readByCommand: unknown;
    let command: Promise<void> | undefined;

    const outcome = await runRemoval(
      buildUninstallPlan(baseInput(home, { markers: [], env: {} })),
      stubDeps({
        clearHostSignIn: async (service) => {
          if (service !== terminalService || command) return keychain.clearService(service);
          const read = Promise.withResolvers<void>();
          const refreshed = Promise.withResolvers<void>();
          command = withCliAuthLock(home, async () => {
            const stored = await terminal.read(issuer, resource);
            readByCommand = stored;
            read.resolve();
            await refreshed.promise;
            if (stored)
              await terminal.write(issuer, resource, {
                ...stored,
                refreshToken: 'refresh-renewed',
              });
          });
          await read.promise;
          const cleared = await keychain.clearService(service);
          refreshed.resolve();
          return cleared;
        },
        stopBackgroundHost: async () => ({ kind: 'not-running' }),
      }),
    );
    await command;

    expect(readByCommand).toMatchObject({ refreshToken: 'refresh-before' });
    expect(
      outcome.results.find((result) => result.op.kind === 'terminal-sign-in-credentials')?.status,
    ).toBe('removed');
    expect(await terminal.list()).toEqual([]);
  });

  test('an uninstall that keeps the state folder leaves no terminal account to recover once its sign-in is cleared', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-terminal-pointer-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const keychain = fakeKeychain();
    const terminal = keychain.store(cliCloudKeyringService(home));
    const recovered = () => createCliCloudAuth(home, { store: terminal }).pointer();
    await terminal.write(issuer, resource, signIn('refresh-terminal'));
    expect(await recovered()).toMatchObject({ resource });

    const outcome = await runRemoval(
      buildUninstallPlan(baseInput(home, { markers: [], env: {} })),
      stubDeps({
        clearHostSignIn: async (service) =>
          service === currentDesktopProduct().hostSignInKeyringService
            ? { removed: 0, keychainError: 'locked' }
            : keychain.clearService(service),
        stopBackgroundHost: async () => ({ kind: 'not-running' }),
      }),
    );

    expect(outcome.failed.map((result) => result.op.kind)).toContain('remove-path');
    expect(
      outcome.results.find((result) => result.op.kind === 'terminal-sign-in-credentials')?.status,
    ).toBe('removed');
    expect(existsSync(join(home, '.openknowledge'))).toBe(true);
    expect(await recovered()).toBeUndefined();
  });

  async function seedSignIns(home: string, keychain: ReturnType<typeof fakeKeychain>) {
    const hostSignIn = keychain.store(currentDesktopProduct().hostSignInKeyringService);
    const terminalSignIn = keychain.store(cliCloudKeyringService(home));
    await hostSignIn.write(issuer, resource, signIn('refresh-host'));
    await terminalSignIn.write(issuer, resource, signIn('refresh-terminal'));
    return {
      hostSignIns: () => hostSignIn.list(),
      terminalSignIns: () => terminalSignIn.list(),
    };
  }

  test('a background process that refuses to stop keeps the terminal and desktop sign-ins recoverable for the next uninstall', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-refused-signin-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const keychain = fakeKeychain();
    const seeded = await seedSignIns(home, keychain);
    expect(await seeded.terminalSignIns()).toHaveLength(1);
    expect(await seeded.hostSignIns()).toHaveLength(1);
    const plan = buildUninstallPlan(baseInput(home, { markers: [], env: {} }));

    const outcome = await runRemoval(
      plan,
      stubDeps({
        clearHostSignIn: keychain.clearService,
        stopBackgroundHost: async () => ({
          kind: 'refused',
          pid: 4242,
          cause: 'Some unsaved edits remain.',
        }),
      }),
    );

    expect(await seeded.terminalSignIns()).toHaveLength(1);
    expect(await seeded.hostSignIns()).toHaveLength(1);
    const kept = outcome.results.filter(
      (result) =>
        result.op.kind === 'host-sign-in-credentials' ||
        result.op.kind === 'terminal-sign-in-credentials',
    );
    expect(kept.map((result) => result.op.kind)).toEqual([
      'host-sign-in-credentials',
      'terminal-sign-in-credentials',
      ...[
        ...currentDesktopProduct().retiredSignInKeyringServices,
        ...retiredCliCloudKeyringServices(home),
      ].map(() => 'host-sign-in-credentials'),
    ]);
    for (const result of kept) {
      expect(result.status).toBe('blocked');
      expect(result.detail).toMatch(/kept because the background process was not stopped/);
    }
    expect(removalOutcomeToJson(outcome)).toMatchObject({
      blocked: expect.arrayContaining(
        kept.map((result) =>
          expect.objectContaining({ kind: result.op.kind, detail: result.detail }),
        ),
      ),
    });
    expect(formatRemovalOutcome(outcome)).toMatch(/refused to stop\..*saved sign-ins were kept/);

    const retry = await runRemoval(
      plan,
      stubDeps({
        clearHostSignIn: keychain.clearService,
        stopBackgroundHost: async () => ({ kind: 'not-running' }),
      }),
    );
    expect(retry.failed).toEqual([]);
    expect(await seeded.terminalSignIns()).toEqual([]);
    expect(await seeded.hostSignIns()).toEqual([]);
  });

  test.each<BackgroundHostStop>([
    {
      kind: 'not-asked',
      pid: 4242,
      cause: 'Its discovery record names a different control socket.',
    },
    { kind: 'older', pid: 4242 },
    { kind: 'unanswered', pid: 4242, cause: 'Control socket closed.' },
    { kind: 'still-stopping', pid: 4242, waitedMs: 34_000 },
  ])(
    'a background process uninstall could not see exit ($kind) does not keep the sign-ins',
    async (stop) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-unconfirmed-signin-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const keychain = fakeKeychain();
      const seeded = await seedSignIns(home, keychain);
      expect(await seeded.terminalSignIns()).toHaveLength(1);

      const outcome = await runRemoval(
        buildUninstallPlan(baseInput(home, { markers: [], env: {} })),
        stubDeps({ clearHostSignIn: keychain.clearService, stopBackgroundHost: async () => stop }),
      );

      expect(outcome.failed).toEqual([]);
      expect(await seeded.terminalSignIns()).toEqual([]);
      expect(await seeded.hostSignIns()).toEqual([]);
    },
  );

  test.each<BackgroundHostStop>([
    { kind: 'not-asked', pid: 4242, cause: 'It was still starting.' },
    { kind: 'not-asked', pid: 4242, cause: 'Control socket hello timed out.' },
    { kind: 'other-build', pid: 4242 },
  ])(
    'an OSS uninstall that did not ask a live background process to stop ($kind) keeps the OSS state and sign-ins and gives one reason',
    async (stop) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-oss-not-asked-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const stateRoot = join(home, currentDesktopProduct().userHomeDirName);
      write(join(stateRoot, 'run', 'gateway.lock'), '{}');
      const keychain = fakeKeychain();
      const seeded = await seedSignIns(home, keychain);

      const outcome = await runRemoval(
        buildUninstallPlan(baseInput(home, { markers: [], env: {} })),
        stubDeps({ clearHostSignIn: keychain.clearService, stopBackgroundHost: async () => stop }),
      );

      expect(
        outcome.results.find((result) => result.op.kind === 'stop-background-host'),
      ).toMatchObject({
        status: 'failed',
        detail: expect.stringContaining(
          stop.kind === 'other-build'
            ? `quit that running ${currentDesktopProduct().productName} build first`
            : 'stop that running background process (pid 4242) first',
        ),
      });
      expect(existsSync(join(stateRoot, 'run', 'gateway.lock'))).toBe(true);
      expect(await seeded.terminalSignIns()).toHaveLength(1);
      expect(await seeded.hostSignIns()).toHaveLength(1);
      for (const report of [
        formatRemovalOutcome(outcome),
        JSON.stringify(removalOutcomeToJson(outcome)),
      ]) {
        expect(report).toContain('did not ask the background process (pid 4242) to stop');
        expect(report).not.toContain('refused to stop');
      }
    },
  );

  test('a background process that refuses to stop keeps the global directory, and one uninstall did not see exit does not', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-uninst-background-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const stateRoot = join(home, '.openknowledge');
    const plan = buildUninstallPlan(baseInput(home, { markers: [], env: {} }));
    const run = (stop: BackgroundHostStop) => {
      write(join(stateRoot, 'run', 'gateway.lock'), '{}');
      return runRemoval(plan, stubDeps({ stopBackgroundHost: async () => stop }));
    };
    const background = (outcome: Awaited<ReturnType<typeof runRemoval>>) =>
      outcome.results.find((result) => result.op.kind === 'stop-background-host');

    const refused = await run({ kind: 'refused', pid: 4242, cause: 'Some unsaved edits remain.' });
    expect(background(refused)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('pid 4242'),
    });
    expect(existsSync(join(stateRoot, 'run', 'gateway.lock'))).toBe(true);

    const mayStillRun: BackgroundHostStop[] = [
      {
        kind: 'not-asked',
        pid: 4242,
        cause: 'Its discovery record names a different control socket.',
      },
      { kind: 'older', pid: 4242 },
      { kind: 'unanswered', pid: 4242, cause: 'Control socket closed.' },
    ];
    for (const stop of mayStillRun) {
      const outcome = await run(stop);
      expect(background(outcome)).toMatchObject({
        status: 'skipped',
        detail: expect.stringContaining(stopProcessCommand(4242)),
      });
      expect(outcome.failed).toEqual([]);
      expect(existsSync(join(stateRoot, 'run'))).toBe(false);
    }

    const stillStopping = await run({ kind: 'still-stopping', pid: 4242, waitedMs: 34_000 });
    expect(background(stillStopping)).toMatchObject({
      status: 'skipped',
      detail: expect.stringContaining('pid 4242'),
    });
    expect(stillStopping.failed).toEqual([]);
    expect(existsSync(join(stateRoot, 'run'))).toBe(false);
  });

  test.each([
    ['stable', 'openknowledge-host', ['open-knowledge-host']],
    ['beta', 'openknowledge-beta-host', ['open-knowledge-beta-host']],
    [
      'cloud',
      'openknowledge-cloud-host',
      ['open-knowledge-cloud-app', 'open-knowledge-cloud-host'],
    ],
  ])(
    'uninstall clears %s host sign-in credentials under %s and the hyphenated services earlier versions used, without touching other editions',
    async (channel, service, retired) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const home = mkdtempSync(join(tmpdir(), 'ok-uninst-host-signin-'));
      const cleared: string[] = [];
      try {
        const plan = buildUninstallPlan(baseInput(home, { markers: [] }));
        const op = plan.ops.find((entry) => entry.kind === 'host-sign-in-credentials');
        expect(op).toMatchObject({
          kind: 'host-sign-in-credentials',
          group: 'Credentials',
          service,
        });
        expect(op?.label).not.toContain('Cloud Cloud');
        const outcome = await runRemoval(
          plan,
          stubDeps({
            clearHostSignIn: async (target) => {
              cleared.push(target);
              return { removed: 1 };
            },
          }),
        );
        expect(cleared).toEqual([
          service,
          cliCloudKeyringService(home),
          ...retired,
          ...retiredCliCloudKeyringServices(home),
        ]);
        expect(outcome.results.find((r) => r.op.kind === 'host-sign-in-credentials')?.status).toBe(
          'removed',
        );
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});
