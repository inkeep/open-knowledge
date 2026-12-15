import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { recordSkillInstall } from './installed-skills-marker.ts';
import { createMachineSkillCatalog } from './machine-skill-catalog.ts';
import { createMachineSkillOperations } from './machine-skill-operations.ts';
import { readonlySkill, skillCopyFixture, skillHash } from './skill-copy-fixture.test-helper.ts';
import { projectInPlaceSkill, skillProjectionRoots } from './skill-projection.ts';

test('reports every retained staging entry and removes empty staging folders after disposal fails', async (context) => {
  context.skip(process.platform !== 'darwin', 'Requires macOS user immutable file flags.');
  const root = skillCopyFixture();
  onTestFinished(() => {
    execFileSync('/usr/bin/chflags', ['-R', '-P', 'nouchg', root], { env: {} });
  });
  const source = readonlySkill(root, '.agents/skills');
  const visible = readonlySkill(root, '.claude/skills', 'visible');
  const untouchedFiles = [source, visible].flatMap((dir) =>
    ['SKILL.md', 'references/guide.md', 'run.sh'].map((rel) => {
      const path = join(dir, rel);
      return { path, bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
    }),
  );
  const untouchedDirectories = [source, visible].flatMap((dir) =>
    [dir, join(dir, 'references')].map((path) => ({
      path,
      mode: statSync(path).mode & 0o777,
    })),
  );
  const catalog = createMachineSkillCatalog(root);
  const operations = createMachineSkillOperations(catalog);
  await catalog.changing(() =>
    projectInPlaceSkill({
      canonicalAbs: source,
      canonicalHash: skillHash(source),
      canonicalRootRel: '.agents/skills',
      name: 'readonly-source',
      cwd: root,
      targets: ['claude'],
      mode: 'copy',
      roots: skillProjectionRoots('global'),
    }),
  );
  await recordSkillInstall(root, 'readonly-source', {
    scope: 'global',
    hosts: ['agents', 'claude'],
    scripts: false,
    installedAt: new Date().toISOString(),
  });
  const copy = join(root, '.claude/skills/readonly-source');
  const retainedFile = join(copy, 'SKILL.md');
  const original = readFileSync(join(source, 'SKILL.md'));
  expect(readFileSync(retainedFile)).toEqual(original);
  expect(operations.findDir('readonly-source', 'claude')).toBe('.claude/skills/readonly-source');
  expect(
    operations
      .scan()
      .map((skill) => skill.name)
      .sort(),
  ).toEqual(['readonly-source', 'visible']);
  const hostRoot = dirname(copy);
  const beforeEntries = new Set(readdirSync(hostRoot));
  execFileSync('/usr/bin/chflags', ['uchg', retainedFile], { env: {} });
  expect(() => unlinkSync(retainedFile)).toThrow(expect.objectContaining({ code: 'EPERM' }));

  const deletion = await operations.deleteSkill('readonly-source', 'claude');

  assert.ok(!deletion.ok);
  expect(deletion.status).toBe(500);
  assert.ok(deletion.detail);
  expect(existsSync(copy)).toBe(false);
  expect(operations.findDir('readonly-source', 'claude')).toBeNull();
  expect(
    operations
      .scan()
      .map((skill) => skill.name)
      .sort(),
  ).toEqual(['readonly-source', 'visible']);
  const remainingEntries = readdirSync(hostRoot)
    .filter((name) => !beforeEntries.has(name))
    .map((name) => join(hostRoot, name));
  const recovery = remainingEntries.find((path) => existsSync(join(path, 'SKILL.md')));
  assert.ok(recovery);
  expect(readFileSync(join(recovery, 'SKILL.md'))).toEqual(original);
  const match = deletion.detail.match(
    /Staged backup disposal failed at (.+)\. The skill was removed/,
  );
  assert.ok(match);
  const reportedPaths = match[1];
  assert.ok(reportedPaths);
  expect.soft(reportedPaths.split(', ').sort()).toEqual(remainingEntries.toSorted());
  expect
    .soft(
      remainingEntries.filter(
        (path) => statSync(path).isDirectory() && readdirSync(path).length === 0,
      ),
    )
    .toEqual([]);
  for (const { path, bytes, mode } of untouchedFiles) {
    expect(readFileSync(path)).toEqual(bytes);
    expect(statSync(path).mode & 0o777).toBe(mode);
  }
  for (const { path, mode } of untouchedDirectories) {
    expect(statSync(path).mode & 0o777).toBe(mode);
  }
});
