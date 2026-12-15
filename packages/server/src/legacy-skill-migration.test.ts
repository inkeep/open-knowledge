import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENTS_SKILLS_ROOT } from '@inkeep/openknowledge-core';
import { afterEach, expect, test } from 'vitest';
import { migrateLegacySkillFolders } from './legacy-skill-migration.ts';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function homeAndOutside(): { home: string; outside: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-legacy-migration-')));
  roots.push(root);
  const home = join(root, 'home');
  const outside = join(root, 'outside');
  mkdirSync(home);
  mkdirSync(outside);
  return { home, outside };
}

const quiet = { info: () => {}, warn: () => {} };

function writeSkill(base: string, rel: string, body: string): void {
  const dir = join(base, rel);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${rel.split('/').pop()}\ndescription: test skill\n---\n\n${body}\n`,
  );
}

test('a home with ~/.claude and no ~/.claude/skills gets its old Global skills in ~/.agents/skills', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-legacy-migration-')));
  roots.push(home);
  writeSkill(home, '.openknowledge/skills/gamma', '# Gamma');
  mkdirSync(join(home, '.claude'));

  await migrateLegacySkillFolders({ home, log: { info: () => {}, warn: () => {} } });

  expect({
    agents: existsSync(join(home, AGENTS_SKILLS_ROOT, 'gamma/SKILL.md')),
    claudeSkills: existsSync(join(home, '.claude/skills')),
    top: readdirSync(home).sort(),
  }).toEqual({
    agents: true,
    claudeSkills: false,
    top: ['.agents', '.claude', '.openknowledge'],
  });
});

test('an old Global skills folder linked outside the home is left alone', async () => {
  const { home, outside } = homeAndOutside();
  writeSkill(outside, 'skills/gamma', '# Gamma');
  mkdirSync(join(home, '.openknowledge'));
  symlinkSync(join(outside, 'skills'), join(home, '.openknowledge/skills'));

  await migrateLegacySkillFolders({ home, log: quiet });

  expect({
    outside: existsSync(join(outside, 'skills/gamma/SKILL.md')),
    agents: existsSync(join(home, AGENTS_SKILLS_ROOT, 'gamma')),
  }).toEqual({ outside: true, agents: false });
});

test('a Global skill is never moved into an agent folder linked outside the home', async () => {
  const { home, outside } = homeAndOutside();
  writeSkill(home, '.openknowledge/skills/gamma', '# Gamma');
  mkdirSync(join(outside, 'agents'));
  symlinkSync(join(outside, 'agents'), join(home, '.agents'));

  await migrateLegacySkillFolders({ home, log: quiet });

  expect({
    old: existsSync(join(home, '.openknowledge/skills/gamma/SKILL.md')),
    outside: readdirSync(join(outside, 'agents')),
  }).toEqual({ old: true, outside: [] });
});
