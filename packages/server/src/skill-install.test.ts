import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { detectUserSkillHosts, resolveBuiltinSkillHosts } from './skill-install.ts';

const makeTempDir = createTempDirFactory(afterAll);

function freshHome(): string {
  const home = makeTempDir('ok-skill-install-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  return home;
}

afterEach(() => vi.unstubAllEnvs());

function installHost(home: string, hostDir: string): void {
  mkdirSync(join(home, hostDir), { recursive: true });
}

function seedDeclaredRoots(home: string, roots: string[]): void {
  const dir = join(home, '.openknowledge', 'local');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'skill-placements.json'), JSON.stringify({ roots }));
}

describe('detectUserSkillHosts', () => {
  test('reports only the hosts present on disk', () => {
    const home = freshHome();
    expect(detectUserSkillHosts(home)).toEqual([]);
    installHost(home, '.codex');
    expect(detectUserSkillHosts(home).map((h) => h.hostDir)).toEqual(['.codex']);
  });
});

describe('resolveBuiltinSkillHosts', () => {
  test('with no declared roots, resolves only the static hosts present on disk', () => {
    const home = freshHome();
    expect(resolveBuiltinSkillHosts(home)).toEqual([]);
    installHost(home, '.codex');
    expect(resolveBuiltinSkillHosts(home)).toEqual([
      { editor: 'codex', skillsRoot: '.codex/skills', custom: false },
    ]);
  });

  test('includes a declared custom root that exists on disk', () => {
    const home = freshHome();
    seedDeclaredRoots(home, ['.tim/skills']);
    installHost(home, '.tim/skills');
    expect(resolveBuiltinSkillHosts(home)).toContainEqual({
      editor: '.tim/skills',
      skillsRoot: '.tim/skills',
      custom: true,
    });
  });

  test('skips a declared custom root that no longer exists on disk', () => {
    const home = freshHome();
    seedDeclaredRoots(home, ['.tim/skills']);
    expect(resolveBuiltinSkillHosts(home).some((host) => host.custom)).toBe(false);
  });

  test('a declared root duplicating a static host appears once', () => {
    const home = freshHome();
    installHost(home, '.codex');
    seedDeclaredRoots(home, ['.codex/skills']);
    installHost(home, '.codex/skills');
    expect(
      resolveBuiltinSkillHosts(home).filter((host) => host.skillsRoot === '.codex/skills'),
    ).toEqual([{ editor: 'codex', skillsRoot: '.codex/skills', custom: false }]);
  });

  test('an unreadable placements ledger degrades to the static hosts only', () => {
    const home = freshHome();
    installHost(home, '.codex');
    mkdirSync(join(home, '.openknowledge', 'local'), { recursive: true });
    writeFileSync(join(home, '.openknowledge', 'local', 'skill-placements.json'), '{ not json');
    expect(resolveBuiltinSkillHosts(home)).toEqual([
      { editor: 'codex', skillsRoot: '.codex/skills', custom: false },
    ]);
  });
});
