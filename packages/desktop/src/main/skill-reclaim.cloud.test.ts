import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  cloudUserBundleDisclosure,
  reconcileUserGlobalSkillBundles,
  userSkillInstallOutcome,
} from './skill-reclaim.ts';

const EXE = '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge';
const NAME = 'openknowledge';

const STABLE_AND_LEGACY_ROOTS = [
  '.cursor/skills',
  '.codex/skills',
  '.copilot/skills',
  '.opencode/skills',
  '.config/opencode/skills',
  '.pi/agent/skills',
  '.gemini/skills',
  '.lmstudio/skills',
];

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

const CLOUD_SKILL_MD = `---\nname: ${NAME}\nmetadata:\n  openknowledge-channel: cloud\n---\n# body\n`;
const STABLE_SKILL_MD = `---\nname: ${NAME}\nmetadata:\n  author: "Inkeep"\n---\n# Stable\n`;
const LEGACY_DISCOVERY_SKILL_MD = readFileSync(
  new URL('./test-fixtures/discovery-0.81.4.md', import.meta.url),
  'utf8',
);

function bundleDir(skillMd = CLOUD_SKILL_MD): string {
  const dir = tempDir('ok-cloud-reclaim-bundle-');
  writeFileSync(join(dir, 'SKILL.md'), skillMd);
  return dir;
}

function seedFolder(dir: string, skillMd: string): Record<string, string> {
  mkdirSync(join(dir, 'references'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillMd);
  writeFileSync(join(dir, 'references', 'notes.md'), 'kept\n');
  return { skill: skillMd, notes: 'kept\n' };
}

function folderText(dir: string): Record<string, string> {
  return {
    skill: readFileSync(join(dir, 'SKILL.md'), 'utf8'),
    notes: readFileSync(join(dir, 'references', 'notes.md'), 'utf8'),
  };
}

function homeWith(...hostDirs: string[]): string {
  const home = tempDir('ok-cloud-reclaim-home-');
  for (const hostDir of hostDirs) mkdirSync(join(home, hostDir), { recursive: true });
  return home;
}

function copyAt(base: string, root: string): string {
  return join(base, root, NAME, 'SKILL.md');
}

function run(
  home: string,
  env: Record<string, string | undefined> = {},
  writeBundleDecision: (
    home: string,
    name: string,
    enabled: boolean,
  ) => Promise<void> = async () => {},
  readBundleDecision: () => Promise<boolean | null> = async () => true,
  fs?: Parameters<typeof reconcileUserGlobalSkillBundles>[0]['fs'],
  shippedSkillMd = CLOUD_SKILL_MD,
) {
  return reconcileUserGlobalSkillBundles({
    home,
    isPackaged: true,
    platform: 'darwin',
    executablePath: EXE,
    env,
    fs,
    deps: {
      userGlobalBundles: [{ id: 'discovery', name: NAME }],
      resolveBundledSkillDir: () => bundleDir(shippedSkillMd),
      readServerPackageVersion: async () => '9.9.9',
      writeTargetVersion: async () => {},
      recordSkillInstallEvent: async () => {},
      readBundleDecision,
      writeBundleDecision,
      removeBundleFromDisk: () => [],
    },
    logger: { event: () => {}, warn: () => {} },
  });
}

const installedIn = (home: string) => (name: string) =>
  cloudUserBundleDisclosure(home, name, { env: {} }).installed;

describe('the Cloud discovery skill fan-out', () => {
  test('writes one copy per root the detected tools need, and none they would read twice', async () => {
    const home = homeWith(
      '.claude',
      '.cursor',
      '.codex',
      '.copilot',
      '.config/opencode',
      '.pi',
      '.gemini',
      '.openclaw',
      '.lmstudio',
    );

    await run(home);

    expect(existsSync(copyAt(home, '.claude/skills'))).toBe(true);
    expect(existsSync(copyAt(home, '.agents/skills'))).toBe(true);
    expect(existsSync(copyAt(home, '.gemini/config/skills'))).toBe(true);
    for (const root of STABLE_AND_LEGACY_ROOTS) {
      expect(existsSync(copyAt(home, root)), root).toBe(false);
    }
  });

  test('gives Copilot and Pi each their own root when no shared root serves them', async () => {
    const home = homeWith('.copilot', '.pi');

    await run(home);

    expect(existsSync(copyAt(home, '.copilot/skills'))).toBe(true);
    expect(existsSync(copyAt(home, '.pi/agent/skills'))).toBe(true);
    expect(existsSync(copyAt(home, '.agents/skills'))).toBe(false);
  });

  test('puts the OpenCode copy under XDG_CONFIG_HOME when it is set', async () => {
    const home = homeWith();
    const xdg = tempDir('ok-cloud-reclaim-xdg-');
    mkdirSync(join(xdg, 'opencode'), { recursive: true });

    await run(home, { XDG_CONFIG_HOME: xdg });

    expect(existsSync(join(xdg, 'opencode', 'skills', NAME, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(home, '.config'))).toBe(false);
  });
});

describe('the Cloud discovery skill and copies Cloud did not write', () => {
  test('an edited older discovery copy is preserved and blocks its host', async () => {
    const home = homeWith('.claude');
    const dir = join(home, '.claude/skills', NAME);
    mkdirSync(dir, { recursive: true });
    const edited = `${LEGACY_DISCOVERY_SKILL_MD}\nEdited by user\n`;
    writeFileSync(join(dir, 'SKILL.md'), edited);

    const result = await run(home);

    expect(userSkillInstallOutcome(result, [NAME], installedIn(home))).toMatchObject({ ok: false });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(edited);
  });

  test('an older discovery copy with added files is preserved', async () => {
    const home = homeWith('.claude');
    const dir = join(home, '.claude/skills', NAME);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), LEGACY_DISCOVERY_SKILL_MD);
    writeFileSync(join(dir, 'notes.md'), 'keep this');

    const result = await run(home);

    expect(userSkillInstallOutcome(result, [NAME], installedIn(home))).toMatchObject({ ok: false });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(LEGACY_DISCOVERY_SKILL_MD);
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('keep this');
  });

  test('a Stable copy in Claude’s root is left byte-identical and Cursor and Codex still get Cloud’s copy', async () => {
    const home = homeWith('.claude', '.cursor', '.codex');
    const stable = join(home, '.claude/skills', NAME);
    const before = seedFolder(stable, STABLE_SKILL_MD);

    const result = await run(home);

    expect(folderText(stable)).toEqual(before);
    expect(readFileSync(copyAt(home, '.agents/skills'), 'utf8')).toBe(CLOUD_SKILL_MD);
    expect(result.status === 'done' && result.entries).toContainEqual(
      expect.objectContaining({ editorId: 'claude', path: stable, status: 'skipped-foreign' }),
    );
    expect(cloudUserBundleDisclosure(home, NAME, { env: {} })).toEqual({
      installed: true,
      paths: [`~/.agents/skills/${NAME}`],
    });
  });

  test('preserves an existing folder without a SKILL.md', async () => {
    const home = homeWith('.claude');
    const dir = join(home, '.claude/skills', NAME);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'notes.md'), 'user notes');
    expect(userSkillInstallOutcome(await run(home), [NAME], installedIn(home))).toMatchObject({
      ok: false,
    });
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('user notes');
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(false);
  });

  test.each(['directory', 'oversized'] as const)(
    'preserves an existing %s skill entry without reporting it installed',
    async (kind) => {
      const home = homeWith('.claude');
      const dir = join(home, '.claude/skills', NAME);
      mkdirSync(dir, { recursive: true });
      const entry = join(dir, 'SKILL.md');
      if (kind === 'directory') mkdirSync(entry);
      else writeFileSync(entry, CLOUD_SKILL_MD + 'x'.repeat(65_536));
      const before = lstatSync(entry);
      expect(cloudUserBundleDisclosure(home, NAME, { env: {} }).installed).toBe(false);
      expect(userSkillInstallOutcome(await run(home), [NAME], installedIn(home))).toMatchObject({
        ok: false,
      });
      expect(lstatSync(entry).ino).toBe(before.ino);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'does not block on or replace a FIFO skill entry',
    async () => {
      const home = homeWith('.claude');
      const dir = join(home, '.claude/skills', NAME);
      mkdirSync(dir, { recursive: true });
      const entry = join(dir, 'SKILL.md');
      execFileSync('mkfifo', [entry]);
      expect(cloudUserBundleDisclosure(home, NAME, { env: {} }).installed).toBe(false);
      expect(userSkillInstallOutcome(await run(home), [NAME], installedIn(home))).toMatchObject({
        ok: false,
      });
      expect(lstatSync(entry).isFIFO()).toBe(true);
    },
  );

  test('preserves an unreadable skill folder and reports failure', async () => {
    const home = homeWith('.claude');
    const dir = join(home, '.claude/skills', NAME);
    const before = seedFolder(dir, STABLE_SKILL_MD);
    const fs = {
      existsSync,
      isDirectory: (path: string) => statSync(path).isDirectory(),
      lstatSync,
      readdirSync,
      readFileSync: (path: string) => {
        if (path === join(dir, 'SKILL.md'))
          throw Object.assign(new Error('ownership denied'), { code: 'EACCES' });
        return readFileSync(path);
      },
      writeFileSync,
      mkdirSync,
      rmSync,
    };
    expect(cloudUserBundleDisclosure(home, NAME, { env: {}, fs }).installed).toBe(false);
    const result = await run(
      home,
      {},
      async () => {},
      async () => true,
      fs,
    );
    expect(userSkillInstallOutcome(result, [NAME], installedIn(home))).toMatchObject({
      ok: false,
      error: expect.stringContaining('Could not read'),
    });
    expect(folderText(dir)).toEqual(before);
  });

  test('a Stable copy alone does not count as installed and records no Cloud decision', async () => {
    const home = homeWith('.claude');
    seedFolder(join(home, '.claude/skills', NAME), STABLE_SKILL_MD);
    const decisions: boolean[] = [];

    await run(
      home,
      {},
      async (_home, _name, enabled) => {
        decisions.push(enabled);
      },
      async () => null,
    );

    expect(cloudUserBundleDisclosure(home, NAME, { env: {} }).installed).toBe(false);
    expect(decisions).toEqual([]);
  });
});

describe('reporting a consented discovery skill install', () => {
  test('an install that lands a Cloud copy is reported as done', async () => {
    const home = homeWith('.claude');

    expect(userSkillInstallOutcome(await run(home), [NAME], installedIn(home))).toEqual({
      ok: true,
    });
  });

  test('an install that only finds a Stable copy is reported as not installed', async () => {
    const home = homeWith('.claude');
    seedFolder(join(home, '.claude/skills', NAME), STABLE_SKILL_MD);

    expect(userSkillInstallOutcome(await run(home), [NAME], installedIn(home))).toEqual({
      ok: false,
      error: `Couldn't install ${NAME}: ${join(home, '.claude/skills', NAME)} (not written by OpenKnowledge).`,
    });
  });

  test('a Cloud copy in one tool does not hide a foreign copy blocking another tool', async () => {
    const home = homeWith('.claude', '.codex');
    seedFolder(join(home, '.claude/skills', NAME), STABLE_SKILL_MD);

    const result = userSkillInstallOutcome(await run(home), [NAME], installedIn(home));

    expect(installedIn(home)(NAME)).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(join('.claude', 'skills')),
    });
  });

  test('a successful tool does not hide another tool write failure', async () => {
    const home = homeWith('.claude', '.codex');
    seedFolder(join(home, '.claude/skills', NAME), CLOUD_SKILL_MD);
    writeFileSync(join(home, '.agents'), 'occupied');

    const result = userSkillInstallOutcome(await run(home), [NAME], installedIn(home));

    expect(installedIn(home)(NAME)).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(join('.agents', 'skills')),
    });
  });

  test('a skipped install is reported with its reason', () => {
    expect(
      userSkillInstallOutcome({ status: 'skipped', reason: 'bundle-missing' }, [NAME], () => true),
    ).toEqual({ ok: false, error: `Couldn't install ${NAME} (bundle-missing).` });
  });

  test('nothing ticked is not a failure', () => {
    expect(
      userSkillInstallOutcome(
        { status: 'skipped', reason: 'all-bundles-declined' },
        [],
        () => false,
      ),
    ).toEqual({ ok: true });
  });
});

describe('the running product names in the installed skill', () => {
  test('the installed skill names the running product command and app, not the Cloud ones', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    try {
      const home = homeWith('.claude');
      const shipped = `${CLOUD_SKILL_MD}Run \`openknowledge-cloud --brain <scope/name> skills list\`, or add it in the OpenKnowledge Cloud app under Settings.\n`;

      await run(
        home,
        {},
        async () => {},
        async () => true,
        undefined,
        shipped,
      );

      const text = readFileSync(copyAt(home, '.claude/skills'), 'utf8');
      expect(text).not.toContain('openknowledge-cloud');
      expect(text).toContain('Run `openknowledge-beta --brain <scope/name> skills list`');
      expect(text).toContain('add it in the OpenKnowledge Beta app under Settings');
      expect(cloudUserBundleDisclosure(home, NAME, { env: {} }).installed).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('the Cloud discovery skill disclosure', () => {
  test('names the roots the fan-out writes and turns installed once a tool reads a copy', async () => {
    const home = homeWith('.claude', '.codex', '.cursor');
    const env = { XDG_CONFIG_HOME: '' };

    expect(cloudUserBundleDisclosure(home, NAME, { env })).toEqual({
      installed: false,
      paths: [`~/.claude/skills/${NAME}`, `~/.agents/skills/${NAME}`],
    });

    await run(home, env);

    expect(cloudUserBundleDisclosure(home, NAME, { env })).toEqual({
      installed: true,
      paths: [`~/.claude/skills/${NAME}`, `~/.agents/skills/${NAME}`],
    });
  });
});
