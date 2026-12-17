import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { discoverySkillBaseHash } from '../../../cli/src/integrations/discovery-skill-index.ts';
import { prepareFirstRunSkills } from './mcp-wiring.ts';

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
beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('OK_BUNDLED_SKILLS_DIR', join(import.meta.dirname, '../../../server/assets/skills'));
});

afterEach(() => {
  vi.unstubAllEnvs();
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

function run(home: string) {
  return prepareFirstRunSkills(home).applyConsent(['discovery']);
}

function disclosure(home: string) {
  return prepareFirstRunSkills(home).descriptors[0];
}

describe('first-run Skill installation', () => {
  test('preparing setup never writes, and only a detected tool gets a copy on Finish', () => {
    const home = homeWith('.claude');
    const setup = prepareFirstRunSkills(home);
    expect(readdirSync(home)).toEqual(['.claude']);
    expect(readdirSync(join(home, '.claude'))).toEqual([]);
    expect(setup.applyConsent(['discovery'])).toEqual({ ok: true, kept: [] });
    expect(existsSync(copyAt(home, '.claude/skills'))).toBe(true);
    expect(existsSync(join(home, '.cursor'))).toBe(false);
    expect(existsSync(join(home, '.agents'))).toBe(false);
  });

  test('leaves an existing stamped copy and its extra files untouched', () => {
    const home = homeWith('.claude');
    const dir = join(home, '.claude/skills', NAME);
    const before = seedFolder(dir, CLOUD_SKILL_MD);
    expect(run(home)).toEqual({ ok: true, kept: [] });
    expect(folderText(dir)).toEqual(before);
    expect(readdirSync(dir).sort()).toEqual(['SKILL.md', 'references']);
  });

  test('a current copy replaces a retired one and preserves an unstamped one', () => {
    const home = homeWith('.claude');
    const retired = join(home, '.claude/skills/open-knowledge');
    mkdirSync(retired, { recursive: true });
    const source = CLOUD_SKILL_MD.replace('name: openknowledge', 'name: open-knowledge');
    writeFileSync(
      join(retired, 'SKILL.md'),
      source.replace(
        'metadata:',
        `metadata:\n  openknowledge-base-hash: ${discoverySkillBaseHash(source)}`,
      ),
    );
    const team = join(home, '.agents/skills/open-knowledge');
    const before = seedFolder(team, STABLE_SKILL_MD);
    expect(run(home)).toEqual({ ok: true, kept: [] });
    expect(existsSync(copyAt(home, '.claude/skills'))).toBe(true);
    expect(existsSync(retired)).toBe(false);
    expect(folderText(team)).toEqual(before);
  });

  test('writes one copy per root the detected tools need, and none they would read twice', () => {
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

    run(home);

    expect(existsSync(copyAt(home, '.claude/skills'))).toBe(true);
    expect(existsSync(copyAt(home, '.agents/skills'))).toBe(true);
    expect(existsSync(copyAt(home, '.gemini/config/skills'))).toBe(true);
    for (const root of STABLE_AND_LEGACY_ROOTS) {
      expect(existsSync(copyAt(home, root)), root).toBe(false);
    }
  });

  test('gives Copilot and Pi each their own root when no shared root serves them', () => {
    const home = homeWith('.copilot', '.pi');

    run(home);

    expect(existsSync(copyAt(home, '.copilot/skills'))).toBe(true);
    expect(existsSync(copyAt(home, '.pi/agent/skills'))).toBe(true);
    expect(existsSync(copyAt(home, '.agents/skills'))).toBe(false);
  });

  test('puts the OpenCode copy under XDG_CONFIG_HOME when it is set', () => {
    const home = homeWith();
    const xdg = tempDir('ok-cloud-reclaim-xdg-');
    mkdirSync(join(xdg, 'opencode'), { recursive: true });

    vi.stubEnv('XDG_CONFIG_HOME', xdg);
    run(home);

    expect(existsSync(join(xdg, 'opencode', 'skills', NAME, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(home, '.config'))).toBe(false);
  });
});

describe('the Cloud discovery skill and copies Cloud did not write', () => {
  test('an edited older discovery copy is preserved and skipped', () => {
    const home = homeWith('.claude');
    const dir = join(home, '.claude/skills', NAME);
    mkdirSync(dir, { recursive: true });
    const edited = `${LEGACY_DISCOVERY_SKILL_MD}\nEdited by user\n`;
    writeFileSync(join(dir, 'SKILL.md'), edited);

    const result = run(home);

    expect(result).toEqual({ ok: true, kept: [] });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(edited);
  });

  test('an older discovery copy with added files is preserved', () => {
    const home = homeWith('.claude');
    const dir = join(home, '.claude/skills', NAME);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), LEGACY_DISCOVERY_SKILL_MD);
    writeFileSync(join(dir, 'notes.md'), 'keep this');

    const result = run(home);

    expect(result).toEqual({ ok: true, kept: [] });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(LEGACY_DISCOVERY_SKILL_MD);
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('keep this');
  });

  test('a Stable copy in Claude’s root is left byte-identical and Cursor and Codex still get Cloud’s copy', () => {
    const home = homeWith('.claude', '.cursor', '.codex');
    const stable = join(home, '.claude/skills', NAME);
    const before = seedFolder(stable, STABLE_SKILL_MD);

    const result = run(home);

    expect(folderText(stable)).toEqual(before);
    expect(readFileSync(copyAt(home, '.agents/skills'), 'utf8')).toContain(
      'openknowledge-channel: cloud',
    );
    expect(result).toEqual({ ok: true, kept: [] });
    expect(disclosure(home)).toMatchObject({
      installed: true,
      paths: [`~/.agents/skills/${NAME}`],
      skipped: [{ root: '~/.claude/skills', reason: 'name-taken' }],
    });
  });

  test('a shared installation does not hide a hand-installed copy in a tool’s own folder', () => {
    const home = homeWith('.codex', '.cursor');
    const hand = join(home, '.cursor/skills', NAME);
    const before = seedFolder(hand, STABLE_SKILL_MD);
    expect(run(home)).toEqual({ ok: true, kept: [] });
    const reopened = prepareFirstRunSkills(home);
    expect(reopened.descriptors[0]).toMatchObject({
      paths: ['~/.agents/skills/openknowledge'],
      skipped: [{ root: '~/.cursor/skills', reason: 'name-taken' }],
    });
    expect(reopened.applyConsent([])).toEqual({ ok: true, kept: [] });
    expect(folderText(hand)).toEqual(before);
    expect(existsSync(copyAt(home, '.agents/skills'))).toBe(false);
  });

  test('skips and names an existing folder without a SKILL.md, leaves it untouched and finishes', () => {
    const home = homeWith('.claude');
    const dir = join(home, '.claude/skills', NAME);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'notes.md'), 'user notes');
    expect(disclosure(home)).toMatchObject({
      paths: [],
      skipped: [{ root: '~/.claude/skills', reason: 'name-taken' }],
    });
    expect(run(home)).toEqual({ ok: true, kept: [] });
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('user notes');
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(false);
  });

  test.each(['directory', 'oversized'] as const)(
    'preserves an existing %s skill entry without reporting it installed',
    (kind) => {
      const home = homeWith('.claude');
      const dir = join(home, '.claude/skills', NAME);
      mkdirSync(dir, { recursive: true });
      const entry = join(dir, 'SKILL.md');
      if (kind === 'directory') mkdirSync(entry);
      else writeFileSync(entry, CLOUD_SKILL_MD + 'x'.repeat(65_536));
      const before = lstatSync(entry);
      expect(disclosure(home)?.installed).toBe(false);
      expect(run(home)).toEqual({ ok: true, kept: [] });
      expect(lstatSync(entry).ino).toBe(before.ino);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'does not block on or replace a FIFO skill entry',
    () => {
      const home = homeWith('.claude');
      const dir = join(home, '.claude/skills', NAME);
      mkdirSync(dir, { recursive: true });
      const entry = join(dir, 'SKILL.md');
      execFileSync('mkfifo', [entry]);
      expect(disclosure(home)?.installed).toBe(false);
      expect(run(home)).toEqual({ ok: true, kept: [] });
      expect(lstatSync(entry).isFIFO()).toBe(true);
    },
  );

  test('preserves an unreadable skill folder and reports failure', () => {
    const home = homeWith('.claude');
    const blocked = join(home, '.claude/skills');
    writeFileSync(blocked, 'keep this');
    const setup = prepareFirstRunSkills(home);
    expect(setup.applyConsent(['discovery'])).toMatchObject({
      ok: false,
      error: expect.stringContaining(blocked),
    });
    expect(readFileSync(blocked, 'utf8')).toBe('keep this');
    rmSync(blocked);
    expect(setup.applyConsent(['discovery'])).toEqual({ ok: true, kept: [] });
    expect(setup.descriptors[0]?.paths).toEqual(['~/.claude/skills/openknowledge']);
    expect(existsSync(copyAt(home, '.claude/skills'))).toBe(true);
  });
});

describe('reporting a consented discovery skill install', () => {
  test('an install that lands a Cloud copy is reported as done', () => {
    const home = homeWith('.claude');

    expect(run(home)).toEqual({ ok: true, kept: [] });
  });

  test('a hand-installed copy alone is disclosed but does not count as installed', () => {
    const home = homeWith('.claude');
    const dir = join(home, '.claude/skills', NAME);
    const before = seedFolder(dir, STABLE_SKILL_MD);
    expect(disclosure(home)).toMatchObject({
      installed: false,
      paths: [],
      skipped: [{ root: '~/.claude/skills', reason: 'name-taken' }],
    });
    expect(run(home)).toEqual({ ok: true, kept: [] });
    expect(folderText(dir)).toEqual(before);
  });

  test('setup succeeds for Codex and leaves a hand-installed Claude skill untouched', () => {
    const home = homeWith('.claude', '.codex');
    const dir = join(home, '.claude/skills', NAME);
    const before = seedFolder(dir, STABLE_SKILL_MD);

    const result = run(home);

    expect(folderText(dir)).toEqual(before);
    expect(readFileSync(copyAt(home, '.agents/skills'), 'utf8')).toContain(
      'openknowledge-channel: cloud',
    );
    expect(result).toEqual({ ok: true, kept: [] });
  });

  test('setup skips a linked Codex root outside home and installs for Claude', () => {
    const home = homeWith('.claude', '.codex', '.agents');
    const elsewhere = tempDir('ok-shared-skills-');
    symlinkSync(elsewhere, join(home, '.agents/skills'), 'junction');
    const before = disclosure(home);
    const result = run(home);

    expect(result).toEqual({ ok: true, kept: [] });
    expect(existsSync(copyAt(home, '.claude/skills'))).toBe(true);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(before).toMatchObject({
      paths: ['~/.claude/skills/openknowledge'],
      skipped: [{ root: '~/.agents/skills', reason: 'folder-linked' }],
    });
  });

  test('a successful tool does not hide another tool write failure', () => {
    const home = homeWith('.claude', '.codex');
    seedFolder(join(home, '.claude/skills', NAME), CLOUD_SKILL_MD);
    writeFileSync(join(home, '.agents'), 'occupied');

    const result = run(home);

    expect(disclosure(home)?.installed).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(join('.agents', 'skills')),
    });
  });

  test('unticking removes both copies OpenClaw reads, including its old tool folder', () => {
    const home = homeWith('.openclaw');
    expect(run(home)).toEqual({ ok: true, kept: [] });
    const shared = join(home, '.agents/skills', NAME);
    const legacy = join(home, '.openclaw/skills', NAME);
    cpSync(shared, legacy, { recursive: true });
    const setup = prepareFirstRunSkills(home);
    expect(setup.descriptors[0]?.paths).toEqual([
      '~/.agents/skills/openknowledge',
      '~/.openclaw/skills/openknowledge',
    ]);
    expect(setup.applyConsent([])).toEqual({ ok: true, kept: [] });
    expect(existsSync(shared)).toBe(false);
    expect(existsSync(legacy)).toBe(false);
  });

  test('ticking again after an untick in the same setup installs the copy it removed', () => {
    const home = homeWith('.claude');
    expect(run(home)).toEqual({ ok: true, kept: [] });
    const setup = prepareFirstRunSkills(home);
    expect(setup.applyConsent([])).toEqual({ ok: true, kept: [] });
    expect(existsSync(copyAt(home, '.claude/skills'))).toBe(false);
    expect(setup.applyConsent(['discovery'])).toEqual({ ok: true, kept: [] });
    expect(existsSync(copyAt(home, '.claude/skills'))).toBe(true);
  });

  test('nothing ticked leaves a fresh machine alone', () => {
    const home = homeWith('.claude');
    expect(prepareFirstRunSkills(home).applyConsent([])).toEqual({ ok: true, kept: [] });
    expect(readdirSync(join(home, '.claude'))).toEqual([]);
    expect(existsSync(join(home, '.agents'))).toBe(false);
  });
});

describe('the running product names in the installed skill', () => {
  test('OSS discloses, installs and removes openknowledge-oss beside a hand-installed openknowledge', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    const home = homeWith('.claude');
    const hand = join(home, '.claude/skills/openknowledge');
    const before = seedFolder(hand, STABLE_SKILL_MD);
    const setup = prepareFirstRunSkills(home);
    expect(setup.descriptors).toEqual([
      {
        id: 'discovery',
        name: 'openknowledge-oss',
        installed: false,
        paths: ['~/.claude/skills/openknowledge-oss'],
        skipped: [],
      },
    ]);
    expect(setup.applyConsent(['discovery'])).toEqual({ ok: true, kept: [] });
    const installed = join(home, '.claude/skills/openknowledge-oss/SKILL.md');
    expect(readFileSync(installed, 'utf8')).toContain('name: openknowledge-oss');
    expect(prepareFirstRunSkills(home).applyConsent([])).toEqual({ ok: true, kept: [] });
    expect(existsSync(installed)).toBe(false);
    expect(folderText(hand)).toEqual(before);
  });

  test('the installed skill names the running product command and app, not the Cloud ones', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const home = homeWith('.claude');
    expect(run(home)).toEqual({ ok: true, kept: [] });
    const text = readFileSync(copyAt(home, '.claude/skills'), 'utf8');
    expect(text).not.toContain('openknowledge-cloud');
    expect(text).toContain('openknowledge-beta --brain <scope/name> skills list');
    expect(text).toContain('OpenKnowledge Beta app under Settings');
    expect(disclosure(home)?.installed).toBe(true);
  });
});

describe('the Cloud discovery skill disclosure', () => {
  test('names the roots the fan-out writes and turns installed once a tool reads a copy', () => {
    const home = homeWith('.claude', '.codex', '.cursor');

    expect(disclosure(home)).toMatchObject({
      installed: false,
      paths: [`~/.claude/skills/${NAME}`, `~/.agents/skills/${NAME}`],
    });

    run(home);

    expect(disclosure(home)).toMatchObject({
      installed: true,
      paths: [`~/.claude/skills/${NAME}`, `~/.agents/skills/${NAME}`],
    });
  });
});
