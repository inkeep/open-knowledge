import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readInstalledSkills, recordSkillInstall } from './installed-skills-marker.ts';
import { genuineInPlaceNames, migrateStoreSkillsInPlace } from './skill-migrate.ts';
import { recordSkillPlacement } from './skill-placements.ts';

let root: string;
let skillsRoot: string;

function makeStore(name: string, body = '# Steps'): string {
  const dir = join(skillsRoot, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Use when testing.\n---\n${body}`,
  );
  return dir;
}

function linkProjection(editorRel: string, name: string): string {
  const hostRoot = join(root, editorRel);
  mkdirSync(hostRoot, { recursive: true });
  const link = join(hostRoot, name);
  symlinkSync(relative(hostRoot, join(skillsRoot, name)), link, 'dir');
  return link;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-migrate-'));
  skillsRoot = join(root, '.openknowledge', 'skills');
  mkdirSync(skillsRoot, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('migrateStoreSkillsInPlace', () => {
  test('moves a projected skill to its top-precedence host; other links become copies', async () => {
    makeStore('foo', '# Body');
    linkProjection('.claude/skills', 'foo');
    linkProjection('.codex/skills', 'foo');
    await recordSkillInstall(root, 'foo', {
      hosts: ['claude', 'codex'],
      scope: 'project',
      scripts: false,
      installedAt: new Date().toISOString(),
    });

    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });
    expect(r.migrated).toContainEqual({ name: 'foo', to: '.claude/skills/foo' });
    const canonical = join(root, '.claude/skills/foo');
    expect(lstatSync(canonical).isDirectory()).toBe(true);
    expect(lstatSync(canonical).isSymbolicLink()).toBe(false);
    expect(existsSync(join(skillsRoot, 'foo'))).toBe(false);
    const codex = join(root, '.codex/skills/foo');
    expect(lstatSync(codex).isDirectory()).toBe(true);
    expect(lstatSync(codex).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(codex, 'SKILL.md'), 'utf-8')).toContain('# Body');
    expect(readInstalledSkills(root).skills.foo).toBeUndefined();
  });

  test('an unprojected skill moves into .agents/skills when no agent folder exists', async () => {
    makeStore('draft', '# D');
    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });
    expect(r.migrated).toEqual([{ name: 'draft', to: '.agents/skills/draft' }]);
    expect(readFileSync(join(root, '.agents', 'skills', 'draft', 'SKILL.md'), 'utf-8')).toContain(
      '# D',
    );
    expect(existsSync(join(root, '.claude'))).toBe(false);
    expect(existsSync(join(skillsRoot, 'draft'))).toBe(false);
  });

  test('a brain with .claude and no .claude/skills gets the skill in .agents/skills, never a new .claude/skills', async () => {
    makeStore('legacy', '# L');
    mkdirSync(join(root, '.claude'), { recursive: true });

    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });

    expect(r.migrated).toEqual([{ name: 'legacy', to: '.agents/skills/legacy' }]);
    expect(existsSync(join(root, '.agents', 'skills', 'legacy', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(root, '.claude', 'skills'))).toBe(false);
  });

  test('an existing .agents skills root is an ordinary usable migration host', async () => {
    makeStore('adopted', '# A');
    mkdirSync(join(root, '.agents', 'skills'), { recursive: true });

    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });

    expect(r.migrated).toContainEqual({ name: 'adopted', to: '.agents/skills/adopted' });
    expect(existsSync(join(root, '.agents', 'skills', 'adopted', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(root, '.claude'))).toBe(false);
  });

  test('a same-hash real copy at a host becomes the canonical; store dir removed', async () => {
    const store = makeStore('dup', '# Same');
    const hostDir = join(root, '.claude/skills/dup');
    mkdirSync(join(root, '.claude/skills'), { recursive: true });
    mkdirSync(hostDir, { recursive: true });
    writeFileSync(join(hostDir, 'SKILL.md'), readFileSync(join(store, 'SKILL.md')));

    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });
    expect(r.migrated).toContainEqual({ name: 'dup', to: '.claude/skills/dup' });
    expect(existsSync(join(skillsRoot, 'dup'))).toBe(false);
    expect(readFileSync(join(hostDir, 'SKILL.md'), 'utf-8')).toContain('# Same');
  });

  test('a differing real dir at the only existing host skips without fabricating a fallback', async () => {
    makeStore('clash', '# Store version');
    const hub = join(root, '.agents/skills/clash');
    mkdirSync(hub, { recursive: true });
    writeFileSync(join(hub, 'SKILL.md'), '---\nname: clash\ndescription: other.\n---\n# DIFFERENT');

    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });
    expect(r.migrated).toEqual([]);
    expect(r.skipped).toContainEqual({
      name: 'clash',
      reason: expect.stringContaining('target-occupied:.agents/skills'),
    });
    expect(existsSync(join(root, '.claude'))).toBe(false);
    expect(readFileSync(join(skillsRoot, 'clash', 'SKILL.md'), 'utf-8')).toContain(
      '# Store version',
    );
    expect(readFileSync(join(hub, 'SKILL.md'), 'utf-8')).toContain('# DIFFERENT');
  });

  test('a different skill in another agent folder is left alone and the store skill lands in .agents/skills', async () => {
    makeStore('crowded', '# Store version');
    const claude = join(root, '.claude/skills/crowded');
    mkdirSync(claude, { recursive: true });
    writeFileSync(
      join(claude, 'SKILL.md'),
      '---\nname: crowded\ndescription: theirs.\n---\n# DIFFERENT',
    );
    mkdirSync(join(root, '.cursor/skills'), { recursive: true });

    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });

    expect(r.migrated).toEqual([{ name: 'crowded', to: '.agents/skills/crowded' }]);
    expect(existsSync(join(root, '.cursor/skills/crowded'))).toBe(false);
    expect(readFileSync(join(root, '.agents', 'skills', 'crowded', 'SKILL.md'), 'utf-8')).toContain(
      '# Store version',
    );
    expect(readFileSync(join(claude, 'SKILL.md'), 'utf-8')).toContain('# DIFFERENT');
  });

  test('a different skill already in .agents/skills keeps the store skill where it is', async () => {
    makeStore('crowded', '# Store version');
    const agents = join(root, '.agents/skills/crowded');
    mkdirSync(agents, { recursive: true });
    writeFileSync(
      join(agents, 'SKILL.md'),
      '---\nname: crowded\ndescription: theirs.\n---\n# DIFFERENT',
    );

    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });

    expect(r.migrated).toEqual([]);
    expect(r.skipped).toContainEqual({
      name: 'crowded',
      reason: 'target-occupied:.agents/skills (different)',
    });
    expect(readFileSync(join(skillsRoot, 'crowded', 'SKILL.md'), 'utf-8')).toContain(
      '# Store version',
    );
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toContain('# DIFFERENT');
  });

  test('a foreign symlink at a host is never touched (D7)', async () => {
    makeStore('linked', '# L');
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, 'SKILL.md'), '---\nname: linked\ndescription: x.\n---\n# E');
    mkdirSync(join(root, '.claude/skills'), { recursive: true });
    symlinkSync(elsewhere, join(root, '.claude/skills/linked'), 'dir');

    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });
    expect(r.migrated).toEqual([{ name: 'linked', to: '.agents/skills/linked' }]);
    expect(lstatSync(join(root, '.claude/skills/linked')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(elsewhere, 'SKILL.md'), 'utf-8')).toContain('# E');
  });

  test('GLOBAL roots: a user-home store skill migrates against user editor dirs', async () => {
    const { USER_HOST_ROOTS_BY_PRECEDENCE } = await import('./skill-migrate.ts');
    const store = makeStore('worldly', '# G');
    const piDir = join(root, '.pi/agent/skills/worldly');
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, 'SKILL.md'), readFileSync(join(store, 'SKILL.md')));

    const r = await migrateStoreSkillsInPlace({
      projectDir: root,
      skillsRoot,
      hostRoots: USER_HOST_ROOTS_BY_PRECEDENCE,
    });
    expect(r.migrated).toContainEqual({ name: 'worldly', to: '.pi/agent/skills/worldly' });
    expect(existsSync(join(skillsRoot, 'worldly'))).toBe(false);
    expect(readFileSync(join(piDir, 'SKILL.md'), 'utf-8')).toContain('# G');
  });

  test('GLOBAL roots: residue lands in ~/.agents/skills and no other user agent folder gets a skills folder', async () => {
    const { USER_HOST_ROOTS_BY_PRECEDENCE } = await import('./skill-migrate.ts');
    makeStore('global-residue', '# G');
    mkdirSync(join(root, '.claude'), { recursive: true });

    const r = await migrateStoreSkillsInPlace({
      projectDir: root,
      skillsRoot,
      hostRoots: USER_HOST_ROOTS_BY_PRECEDENCE,
    });

    expect(r.migrated).toEqual([{ name: 'global-residue', to: '.agents/skills/global-residue' }]);
    expect(existsSync(join(root, '.agents', 'skills', 'global-residue', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(root, '.claude', 'skills'))).toBe(false);
  });

  test('a placement of an in-place skill (inPlaceNames) is never migrated', async () => {
    makeStore('placed', '# P');
    const r = await migrateStoreSkillsInPlace({
      projectDir: root,
      skillsRoot,
      inPlaceNames: async () => new Set(['placed']),
    });
    expect(r.migrated).toEqual([]);
    expect(existsSync(join(skillsRoot, 'placed', 'SKILL.md'))).toBe(true);
  });

  test('idempotent — an empty store is a no-op', async () => {
    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });
    expect(r.migrated).toEqual([]);
    expect(r.skipped).toEqual([]);
  });

  test('scans in-place skills only when the store holds a skill to classify', async () => {
    let scans = 0;
    const inPlaceNames = async () => {
      scans += 1;
      return new Set<string>(['placed']);
    };
    await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot, inPlaceNames });
    rmSync(skillsRoot, { recursive: true, force: true });
    await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot, inPlaceNames });
    expect(scans).toBe(0);

    makeStore('placed', '# P');
    makeStore('other', '# O');
    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot, inPlaceNames });
    expect(scans).toBe(1);
    expect(r.skipped).toContainEqual({ name: 'placed', reason: 'placement-of-in-place' });
  });

  test('a failed in-place scan migrates nothing', async () => {
    makeStore('placed', '# P');
    makeStore('other', '# O');
    mkdirSync(join(root, '.claude', 'skills'), { recursive: true });
    const r = await migrateStoreSkillsInPlace({
      projectDir: root,
      skillsRoot,
      inPlaceNames: async () => {
        throw new Error('scan failed');
      },
    });
    expect(r.migrated).toEqual([]);
    expect(r.skipped.map((s) => s.reason)).toEqual(['error', 'error']);
    expect(existsSync(join(skillsRoot, 'placed', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(skillsRoot, 'other', 'SKILL.md'))).toBe(true);
  });
});

describe('genuineInPlaceNames', () => {
  beforeEach(() => {
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
  });
  afterEach(() => vi.unstubAllEnvs());

  test('a symlink projection INTO the store is excluded (so the drain migrates it)', () => {
    makeStore('proj');
    linkProjection('.claude/skills', 'proj');
    const names = genuineInPlaceNames(root, [{ name: 'proj', dir: '.claude/skills/proj' }]);
    expect(names.has('proj')).toBe(false);
  });

  test('a GENUINE real in-place dir is included (drain must never clobber it)', () => {
    const realDir = join(root, '.agents/skills/real-one');
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(realDir, 'SKILL.md'), '---\nname: real-one\ndescription: d\n---\n# R');
    const names = genuineInPlaceNames(root, [{ name: 'real-one', dir: '.agents/skills/real-one' }]);
    expect(names.has('real-one')).toBe(true);
  });
});

describe('migrateStoreSkillsInPlace — a deliberate placement is not residue', () => {
  test('a skill RECORDED at `.openknowledge/skills` stays put; unrecorded residue still drains', async () => {
    makeStore('chosen', '# Chosen');
    makeStore('residue', '# Residue');
    mkdirSync(join(root, '.claude', 'skills'), { recursive: true });
    await recordSkillPlacement(root, 'chosen', {
      path: '.openknowledge/skills/chosen',
      mode: 'copy',
    });

    const r = await migrateStoreSkillsInPlace({ projectDir: root, skillsRoot });

    expect(existsSync(join(skillsRoot, 'chosen', 'SKILL.md'))).toBe(true);
    expect(r.skipped).toContainEqual({ name: 'chosen', reason: 'recorded-placement' });

    expect(existsSync(join(skillsRoot, 'residue'))).toBe(false);
    expect(r.migrated.map((m) => m.name)).toEqual(['residue']);
  });
});
