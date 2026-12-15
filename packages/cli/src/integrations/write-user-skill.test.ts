import {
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
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { discoverySkillBaseHash } from './discovery-skill-index.ts';
import { removeUserSkill, userSkillPresentAnywhere, writeUserSkill } from './write-user-skill.ts';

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
});

describe('userSkillPresentAnywhere', () => {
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

  test('false on an empty home', () => {
    expect(userSkillPresentAnywhere(home)).toBe(false);
  });

  test('true when the vendor-neutral hub holds it', () => {
    seedSkill(join(home, '.agents', 'skills', DISCOVERY_DIR), writtenBy('stable'));

    expect(userSkillPresentAnywhere(home)).toBe(true);
  });

  test('true when a single editor root holds it', () => {
    seedSkill(join(home, '.cursor', 'skills', DISCOVERY_DIR), writtenBy('stable'));

    expect(userSkillPresentAnywhere(home)).toBe(true);
  });

  test.for([
    { copy: 'an edited copy', text: `${writtenBy('stable')}\nAlways cite sources.\n` },
    { copy: 'a copy OpenKnowledge Beta wrote', text: writtenBy('beta') },
  ])('false when the only copy left is $copy', ({ text }) => {
    seedSkill(join(home, '.claude', 'skills', DISCOVERY_DIR), text);

    expect(userSkillPresentAnywhere(home)).toBe(false);
  });

  test('false when the only copy is one OpenKnowledge did not write', () => {
    seedSkill(join(home, '.claude', 'skills', DISCOVERY_DIR), '# my own skill\n');

    expect(userSkillPresentAnywhere(home)).toBe(false);
  });

  test('false when a host dir exists but carries no bundle', () => {
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });

    expect(userSkillPresentAnywhere(home)).toBe(false);
  });

  test('the last removal empties it', () => {
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
    writeUserSkill('claude', home);
    expect(userSkillPresentAnywhere(home)).toBe(true);

    rmSync(join(home, '.claude', 'skills', DISCOVERY_DIR), { recursive: true, force: true });

    expect(userSkillPresentAnywhere(home)).toBe(false);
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
