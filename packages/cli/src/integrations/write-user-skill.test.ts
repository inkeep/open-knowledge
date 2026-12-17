import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS, openKnowledgeSkillTextFor } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { discoverySkillBaseHash, refreshDiscoverySkillIndex } from './discovery-skill-index.ts';
import { removeUserSkill, writeUserSkill } from './write-user-skill.ts';

function renderedCopy(text: string): string {
  return text.replace(
    'metadata:\n',
    `metadata:\n  openknowledge-base-hash: ${discoverySkillBaseHash(text)}\n`,
  );
}

const DISCOVERY_DIR = 'openknowledge';
const OPENKNOWLEDGE_WRITTEN_SKILL_MD =
  '---\nname: openknowledge\nmetadata:\n  openknowledge-channel: cloud\n---\n# body\n';

const skillsDir = join(import.meta.dirname, '../../../server/assets/skills');

function writtenBy(product: keyof typeof DESKTOP_PRODUCTS): string {
  return openKnowledgeSkillTextFor(
    readFileSync(join(skillsDir, 'discovery', 'SKILL.md'), 'utf8'),
    DESKTOP_PRODUCTS[product],
  );
}

function seedSkill(dir: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
}

describe('writeUserSkill', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ok-write-user-skill-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test('installs the discovery bundle into the agent own skills root', () => {
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });

    const result = writeUserSkill('claude', home);

    expect(result.action).toBe('written');
    expect(existsSync(join(home, '.claude', 'skills', DISCOVERY_DIR, 'SKILL.md'))).toBe(true);
  });

  test('replaces the copy an earlier build wrote under the retired name and keeps an unstamped one', () => {
    mkdirSync(join(home, '.cursor', 'skills'), { recursive: true });
    const retired = join(home, '.cursor', 'skills', 'open-knowledge');
    seedSkill(
      retired,
      renderedCopy(
        '---\nname: open-knowledge\nmetadata:\n  openknowledge-channel: cloud\n---\n# body\n',
      ),
    );
    const teamSkill = join(home, '.agents', 'skills', 'open-knowledge');
    seedSkill(teamSkill, '---\nname: open-knowledge\ndescription: team\n---\n# ours\n');

    expect(writeUserSkill('cursor', home).action).toBe('written');

    const installed = join(home, '.cursor', 'skills', DISCOVERY_DIR, 'SKILL.md');
    expect(readFileSync(installed, 'utf8')).toMatch(/^---\nname: openknowledge\n/);
    expect(existsSync(retired)).toBe(false);
    expect(existsSync(join(teamSkill, 'SKILL.md'))).toBe(true);
  });

  test('reports skipped-unsupported for an agent with no user skills root', () => {
    const result = writeUserSkill('claude-desktop', home);
    expect(result.action).toBe('skipped-unsupported');
    expect(result.path).toBe('');
  });

  describe('a skills root shared with another agent', () => {
    function seedSharedRoot(): void {
      mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
      mkdirSync(join(home, '.codex'), { recursive: true });
      mkdirSync(join(home, '.agents'), { recursive: true });
      symlinkSync(join(home, '.claude', 'skills'), join(home, '.agents', 'skills'), 'dir');
    }

    test('writes through the link, which is what a shared folder means', () => {
      seedSharedRoot();

      const result = writeUserSkill('codex', home);

      expect(result.action).toBe('written');
      expect(existsSync(join(home, '.claude', 'skills', DISCOVERY_DIR))).toBe(true);
    });

    test('writes from either side — sharing is not directional', () => {
      seedSharedRoot();

      const result = writeUserSkill('claude', home);

      expect(result.action).toBe('written');
      expect(existsSync(join(home, '.agents', 'skills', DISCOVERY_DIR))).toBe(true);
    });

    test('still installs through an alias no other agent reads', () => {
      mkdirSync(join(home, '.vendor', 'skills'), { recursive: true });
      mkdirSync(join(home, '.codex'), { recursive: true });
      mkdirSync(join(home, '.agents'), { recursive: true });
      symlinkSync(join(home, '.vendor', 'skills'), join(home, '.agents', 'skills'), 'dir');

      const result = writeUserSkill('codex', home);

      expect(result.action).toBe('written');
      expect(existsSync(join(home, '.vendor', 'skills', DISCOVERY_DIR, 'SKILL.md'))).toBe(true);
    });
  });

  test('a blocked destination reports failed with a non-empty message', () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'skills'), 'not a directory');

    const result = writeUserSkill('claude', home);

    expect(result.action).toBe('failed');
    expect(result.error).toBeTruthy();
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'installs on a retry after a write that failed partway through the bundle',
    () => {
      mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
      const bundles = join(home, 'bundles');
      cpSync(join(skillsDir, 'discovery'), join(bundles, 'discovery'), { recursive: true });
      vi.stubEnv('OK_BUNDLED_SKILLS_DIR', bundles);
      onTestFinished(() => vi.unstubAllEnvs());
      const source = join(bundles, 'discovery', 'SKILL.md');
      chmodSync(source, 0o000);
      const failed = writeUserSkill('claude', home);
      chmodSync(source, 0o644);
      expect(failed.action).toBe('failed');

      expect(writeUserSkill('claude', home).action).toBe('written');
      expect(existsSync(join(home, '.claude', 'skills', DISCOVERY_DIR, 'SKILL.md'))).toBe(true);
    },
  );
});

describe('user Skill copies across editions', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ok-present-anywhere-'));
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    vi.stubEnv('OK_BUNDLED_SKILLS_DIR', skillsDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  test.for([
    { owner: 'stable', peer: 'oss', dir: 'openknowledge' },
    { owner: 'oss', peer: 'stable', dir: 'openknowledge-oss' },
  ] as const)(
    'keeps an edited $owner discovery copy across OSS and Stable installs and teardown',
    ({ owner, peer, dir }) => {
      const skills = join(home, '.claude', 'skills');
      mkdirSync(skills, { recursive: true });
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', owner);
      const original = writeUserSkill('claude', home);
      expect(original.action).toBe('written');
      const file = join(skills, dir, 'SKILL.md');
      const edited = readFileSync(file, 'utf8') + '\nMy local note.\n';
      writeFileSync(file, edited);
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', peer);
      const installed = writeUserSkill('claude', home);
      expect(installed.action).toBe('written');
      expect(readFileSync(file, 'utf8')).toBe(edited);
      expect(removeUserSkill('claude', home).action).toBe('removed');
      expect(existsSync(installed.path)).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(edited);
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', owner);
      expect(refreshDiscoverySkillIndex({ home, catalog: { kind: 'signed-out' } })).toEqual([
        { path: file, action: 'conflict' },
      ]);
      expect(removeUserSkill('claude', home).action).toBe('kept-changed');
      expect(writeUserSkill('claude', home).action).toBe('failed');
      expect(readFileSync(file, 'utf8')).toBe(edited);
    },
  );

  test('Cursor refuses an OSS skill alias to a Stable copy in the Claude root', () => {
    mkdirSync(join(home, '.cursor'));
    const skills = join(home, '.claude', 'skills');
    const stable = join(skills, 'openknowledge');
    const original = writtenBy('stable');
    seedSkill(stable, original);
    symlinkSync(stable, join(skills, 'openknowledge-oss'), 'junction');
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');

    const result = writeUserSkill('cursor', home);

    expect(result.action).toBe('failed');
    expect(result.error).toBeTruthy();
    expect(readFileSync(join(stable, 'SKILL.md'), 'utf8')).toBe(original);
    expect(existsSync(join(home, '.cursor', 'skills', 'openknowledge-oss'))).toBe(false);
  });

  test('Cursor reuses the matching OSS skill in a shared Claude skills root', () => {
    mkdirSync(join(home, '.cursor'));
    mkdirSync(join(home, '.claude'));
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    const installed = writeUserSkill('claude', home);
    expect(installed.action).toBe('written');
    const original = readFileSync(installed.path, 'utf8');

    expect(writeUserSkill('cursor', home)).toMatchObject({
      action: 'skipped-present',
      path: installed.path,
    });
    expect(readFileSync(installed.path, 'utf8')).toBe(original);
    expect(existsSync(join(home, '.cursor', 'skills', 'openknowledge-oss'))).toBe(false);
  });

  test('OSS leaves retired vendor discovery copies beside their installed successor', () => {
    const skills = join(home, '.claude', 'skills');
    seedSkill(join(skills, 'openknowledge'), writtenBy('stable'));
    const retired = join(skills, 'open-knowledge');
    const earlier = renderedCopy(OPENKNOWLEDGE_WRITTEN_SKILL_MD);
    seedSkill(retired, earlier);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    expect(writeUserSkill('claude', home).action).toBe('written');
    expect(readFileSync(join(retired, 'SKILL.md'), 'utf8')).toBe(earlier);
  });
});

describe('a user skills folder aliased outside the home directory', () => {
  let root: string;
  let home: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ok-user-skill-escape-'));
    home = join(root, 'home');
    outside = join(root, 'elsewhere', 'skills');
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(join(home, '.agents'), { recursive: true });
    seedSkill(join(outside, DISCOVERY_DIR), OPENKNOWLEDGE_WRITTEN_SKILL_MD);
    symlinkSync(outside, join(home, '.agents', 'skills'), 'dir');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('is not removed through the alias', () => {
    const result = removeUserSkill('codex', home);

    expect(result.action).toBe('failed');
    expect(result.error).toContain('outside');
    expect(existsSync(join(outside, DISCOVERY_DIR, 'SKILL.md'))).toBe(true);
  });

  test('is not written through the alias either', () => {
    const result = writeUserSkill('codex', home);

    expect(result.action).toBe('failed');
    expect(result.error).toContain('outside');
    expect(readFileSync(join(outside, DISCOVERY_DIR, 'SKILL.md'), 'utf8')).toBe(
      OPENKNOWLEDGE_WRITTEN_SKILL_MD,
    );
  });
});

describe('removeUserSkill when an AI tool turns the skill off', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ok-remove-user-skill-'));
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    vi.stubEnv('OK_BUNDLED_SKILLS_DIR', skillsDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  test.for([
    { copy: 'a copy with an edited body', text: `${writtenBy('stable')}\nAlways cite sources.\n` },
    { copy: 'a copy OpenKnowledge Beta wrote', text: writtenBy('beta') },
  ])('keeps $copy', ({ text }) => {
    const dir = join(home, '.claude', 'skills', DISCOVERY_DIR);
    seedSkill(dir, text);

    expect(removeUserSkill('claude', home).action).toBe('kept-changed');
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(text);
  });

  test('removes the unchanged copy this app wrote', () => {
    const dir = join(home, '.claude', 'skills', DISCOVERY_DIR);
    seedSkill(dir, writtenBy('stable'));

    expect(removeUserSkill('claude', home).action).toBe('removed');
    expect(existsSync(dir)).toBe(false);
  });
});
