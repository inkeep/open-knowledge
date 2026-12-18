import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createMachineSkillCatalog } from './machine-skill-catalog.ts';
import { skillCopyFixture, skillHash } from './skill-copy-fixture.test-helper.ts';
import { forgetSkillCopyPlacements, recordSkillPlacement } from './skill-placements.ts';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const skillMd = (note: string) => `---\nname: synced\ndescription: ${note}.\n---\n# ${note}\n`;

test('a second mutation cannot sync a restored fork before its placement is detached', async () => {
  const home = skillCopyFixture();
  const first = createMachineSkillCatalog(home);
  const second = createMachineSkillCatalog(home);
  const path = '.claude/skills/synced';
  const source = join(home, '.agents/skills/synced');
  const copy = join(home, path);
  const file = join(copy, 'SKILL.md');
  mkdirSync(source, { recursive: true });
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(source, 'SKILL.md'), skillMd('Preferred'));
  writeFileSync(file, skillMd('Upstream'));
  await recordSkillPlacement(home, 'synced', { path, mode: 'copy', hash: skillHash(copy) });
  writeFileSync(file, skillMd('Local edit'));

  let observed: Promise<string> | undefined;
  await first.changing(async () => {
    writeFileSync(file, skillMd('Upstream'));
    observed = second.changing(() => readFileSync(file, 'utf8'));
    await forgetSkillCopyPlacements(home, 'synced', [path]);
  });
  expect(await observed).toBe(skillMd('Upstream'));
});

test('a same-size edit inside one timestamp tick still reaches a recorded copy', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-machine-catalog-'));
  homes.push(home);
  for (const root of ['.claude/skills/synced', '.cursor/skills/synced']) {
    mkdirSync(join(home, root), { recursive: true });
    writeFileSync(join(home, root, 'SKILL.md'), skillMd('synced'));
  }
  const source = join(home, '.claude/skills/synced/SKILL.md');
  const tick = new Date('2026-01-01T00:00:00Z');
  utimesSync(source, tick, tick);
  const catalog = createMachineSkillCatalog(home);

  await catalog.changing(() => {
    writeFileSync(source, skillMd('Before'));
    utimesSync(source, tick, tick);
  });

  expect(readFileSync(join(home, '.cursor/skills/synced/SKILL.md'), 'utf-8')).toBe(
    skillMd('Before'),
  );
});
