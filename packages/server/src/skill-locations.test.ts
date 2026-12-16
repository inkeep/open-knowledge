import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENKNOWLEDGE_DIR, OPENKNOWLEDGE_PLUGINS_REPO } from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { type PluginUpstream, parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { BrainOperationRefusal } from './brain-request-refusal.ts';
import { getLogger } from './logger.ts';
import { createSkillLocations, requireSkillName } from './skill-locations.ts';

let root: string;
let home: string;
let contentDir: string;
let brainDir: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-locations-')));
  home = join(root, 'home');
  brainDir = join(root, 'project');
  contentDir = join(brainDir, 'docs');
  mkdirSync(home, { recursive: true });
  mkdirSync(contentDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function seedSkill(dir: string, name: string, body = `# ${name}\n`): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} skill.\n---\n${body}`,
  );
  return dir;
}

function locations(plugins: Map<string, PluginUpstream> = new Map()) {
  const identities: string[] = [];
  const api = createSkillLocations({
    contentDir,
    projectDir: brainDir,
    skillsHome: home,
    pluginSkillsByName: (identity) => {
      identities.push(identity);
      return plugins;
    },
    log: getLogger('skill-locations-test'),
  });
  return { api, identities };
}

describe('createSkillLocations global scope', () => {
  test('resolves an in-place home skill to its native host folder', () => {
    const dir = seedSkill(join(home, '.claude', 'skills', 'alpha'), 'alpha');
    const { api } = locations();
    expect(api.resolveSkillDirForRead('global', 'alpha')).toBe(dir);
    expect(api.effectiveSkillRoot('global', 'alpha')).toEqual({
      root: join(home, '.claude', 'skills'),
      dirRel: '.claude/skills/alpha',
      realDir: dir,
    });
    expect(api.localSkillHash(join(home, '.claude', 'skills'), 'alpha')).toBe(
      parseSkillDir(dir)?.contentHash,
    );
    expect(api.skillRelPath(join(dir, 'SKILL.md'), 'global')).toBe('.claude/skills/alpha/SKILL.md');
  });

  test('falls back to the legacy store under the home .ok folder', () => {
    const dir = seedSkill(join(home, OPENKNOWLEDGE_DIR, 'skills', 'beta'), 'beta');
    const { api } = locations();
    expect(api.resolveSkillsRoot('global')).toBe(join(home, OPENKNOWLEDGE_DIR, 'skills'));
    expect(api.resolveSkillDirForRead('global', 'beta')).toBe(dir);
    expect(api.effectiveSkillRoot('global', 'beta').dirRel).toBe(
      `${OPENKNOWLEDGE_DIR}/skills/beta`,
    );
  });

  test('reports an absent skill at the legacy store with no real folder', () => {
    const { api } = locations();
    expect(api.resolveSkillDirForRead('global', 'missing')).toBeNull();
    expect(api.effectiveSkillRoot('global', 'missing')).toEqual({
      root: join(home, OPENKNOWLEDGE_DIR, 'skills'),
      dirRel: `${OPENKNOWLEDGE_DIR}/skills/missing`,
      realDir: null,
    });
    expect(api.localSkillHash(join(home, OPENKNOWLEDGE_DIR, 'skills'), 'missing')).toBeUndefined();
  });

  test('a host filter only answers the host that holds the skill', () => {
    const dir = seedSkill(join(home, '.claude', 'skills', 'alpha'), 'alpha');
    const { api } = locations();
    expect(api.resolveSkillDirForRead('global', 'alpha', 'claude')).toBe(dir);
    expect(api.resolveSkillDirForRead('global', 'alpha', 'agents')).toBeNull();
  });

  test('installs global skills under the home and brain skills under the brain', () => {
    const { api } = locations();
    expect(api.skillInstallBase('global')).toBe(home);
    expect(api.skillInstallBase('project')).toBe(brainDir);
  });
});

describe('createSkillLocations brain scope', () => {
  test('resolves an in-place project skill and its document folder', () => {
    const dir = seedSkill(join(contentDir, '.claude', 'skills', 'gamma'), 'gamma');
    const { api } = locations();
    expect(api.resolveSkillDirForRead('project', 'gamma')).toBe(dir);
    expect(api.projectSkillDirRel('gamma')).toBe('.claude/skills/gamma');
    expect(api.skillRelPath(dir, 'project')).toBe('.claude/skills/gamma');
    expect(api.effectiveSkillRoot('project', 'gamma').root).toBe(
      join(contentDir, '.claude', 'skills'),
    );
  });

  test('resolves a legacy-store project skill and names the store for an absent one', () => {
    const dir = seedSkill(
      join(brainStateRoot(contentDir), OPENKNOWLEDGE_DIR, 'skills', 'delta'),
      'delta',
    );
    const { api } = locations();
    expect(api.resolveSkillDirForRead('project', 'delta')).toBe(dir);
    expect(api.effectiveSkillRoot('project', 'delta').dirRel).toBe(
      `${OPENKNOWLEDGE_DIR}/skills/delta`,
    );
    expect(api.skillRelPath(join(dir, 'SKILL.md'), 'project')).toBe(
      `${OPENKNOWLEDGE_DIR}/skills/delta/SKILL.md`,
    );
    expect(api.projectSkillDirRel('delta')).toBe(`${OPENKNOWLEDGE_DIR}/skills/delta`);
    expect(api.projectSkillDirRel('absent')).toBe(`${OPENKNOWLEDGE_DIR}/skills/absent`);
    expect(api.resolveSkillDirForRead('project', 'absent')).toBeNull();
  });
});

describe('createSkillLocations lock-entry synthesis', () => {
  test('synthesizes a built-in entry from the installed runtime skill', () => {
    const dir = seedSkill(join(home, '.claude', 'skills', 'openknowledge'), 'openknowledge');
    const { api } = locations();
    const entry = api.synthBuiltinLockEntry(home, 'openknowledge', 'global');
    expect(entry).toMatchObject({
      source: OPENKNOWLEDGE_PLUGINS_REPO,
      skill: 'openknowledge',
      contentHash: parseSkillDir(dir)?.contentHash,
      autoUpdate: false,
    });
    expect(api.resolveBuiltinSkillDir(home, 'openknowledge', 'global')).toMatchObject({
      dir,
      hosts: ['claude'],
      relPath: '.claude/skills/openknowledge/SKILL.md',
    });
  });

  test('synthesizes nothing for a user skill or an uninstalled built-in', () => {
    seedSkill(join(home, '.claude', 'skills', 'alpha'), 'alpha');
    const { api } = locations();
    expect(api.synthBuiltinLockEntry(home, 'alpha', 'global')).toBeNull();
    expect(api.synthBuiltinLockEntry(home, 'openknowledge', 'global')).toBeNull();
  });

  test('synthesizes a plugin entry pointing at the plugin bundle', () => {
    const pluginHome = seedSkill(join(root, 'plugins', 'reviewer'), 'reviewer');
    const upstream: PluginUpstream = {
      source: 'acme/plugins',
      plugin: 'acme',
      marketplace: 'acme-market',
      provider: 'claude',
      contentHash: 'plugin-hash',
      home: pluginHome,
    };
    const { api, identities } = locations(new Map([['reviewer', upstream]]));
    expect(api.synthPluginLockEntry('reviewer', 'project-identity')).toMatchObject({
      source: pluginHome,
      skill: 'reviewer',
      contentHash: 'plugin-hash',
      autoUpdate: false,
    });
    expect(identities).toEqual(['project-identity']);
    expect(api.synthPluginLockEntry('reviewer', 'project-identity', pluginHome)).toBeNull();
    expect(api.synthPluginLockEntry('other', 'project-identity')).toBeNull();
  });
});

function refusalOf(run: () => void): BrainOperationRefusal {
  try {
    run();
  } catch (error) {
    if (error instanceof BrainOperationRefusal) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('skill name guards', () => {
  test('requireSkillName refuses malformed names with a 400', () => {
    expect(refusalOf(() => requireSkillName('Bad Name'))).toMatchObject({ code: 'BAD_REQUEST' });
    expect(() => requireSkillName('good-name')).not.toThrow();
  });
});
