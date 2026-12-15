import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { BrainOperationRefusal } from './brain-request-refusal.ts';
import { openExternalSkill } from './external-skill-open.ts';
import { externalSkillDir, unregisterExternalSkill } from './external-skill-registry.ts';

let root: string;
let brainDir: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-external-skill-open-')));
  brainDir = join(root, 'project');
  mkdirSync(brainDir);
});

afterEach(async () => {
  unregisterExternalSkill('handy');
  await rm(root, { recursive: true, force: true });
});

function skillAt(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: handy\ndescription: Handy.\n---\n# Handy\n');
  return dir;
}

function project(held: readonly string[] = []) {
  const asked: string[] = [];
  return {
    asked,
    contentDir: brainDir,
    documentId: (relPath: string) => {
      asked.push(relPath);
      return held.includes(relPath) ? `id-of:${relPath}` : undefined;
    },
  };
}

test('a skill outside the brain opens as its external skill document', () => {
  const path = skillAt(join(root, 'home', '.claude', 'skills', 'handy'));
  const inside = project();

  expect(openExternalSkill({ name: 'handy', path }, inside)).toEqual({
    path: join(path, 'SKILL.md'),
    id: null,
  });
  expect(externalSkillDir('handy')).toBe(path);
  expect(inside.asked).toEqual([]);
});

test("a skill inside the brain opens the brain's own SKILL.md document", () => {
  const path = skillAt(join(brainDir, '.claude', 'skills', 'handy'));

  expect(
    openExternalSkill({ name: 'handy', path }, project(['.claude/skills/handy/SKILL.md'])),
  ).toEqual({
    path: '.claude/skills/handy/SKILL.md',
    id: 'id-of:.claude/skills/handy/SKILL.md',
  });
  expect(externalSkillDir('handy')).toBeNull();
});

test('a skill inside the brain that the brain does not hold is refused, and nothing is registered', () => {
  const path = skillAt(join(brainDir, 'ignored', 'handy'));

  const refused = (() => {
    try {
      openExternalSkill({ name: 'handy', path }, project());
    } catch (error) {
      return error;
    }
    return undefined;
  })();
  expect(refused).toMatchObject({
    message:
      "This skill is inside the brain, but the brain's ignore rules leave its SKILL.md out, so it can only be previewed. To edit it here, remove it from .gitignore.",
  });
  expect(refused).toBeInstanceOf(BrainOperationRefusal);
  expect(refused instanceof BrainOperationRefusal && refused.failureClass()).toEqual({
    status: 400,
    type: 'urn:openknowledge:error:excluded-from-brain',
  });
  expect(externalSkillDir('handy')).toBeNull();
  expect(openExternalSkill({ name: 'handy', path })).toEqual({
    path: join(path, 'SKILL.md'),
    id: null,
  });
});

test('a path that leads into the brain through a link is looked up at its place in the brain', () => {
  skillAt(join(brainDir, 'skills', 'handy'));
  symlinkSync(join(brainDir, 'skills'), join(root, 'linked'));
  const inside = project(['skills/handy/SKILL.md']);

  expect(openExternalSkill({ name: 'handy', path: join(root, 'linked', 'handy') }, inside)).toEqual(
    { path: 'skills/handy/SKILL.md', id: 'id-of:skills/handy/SKILL.md' },
  );
  expect(inside.asked).toEqual(['skills/handy/SKILL.md']);
  expect(externalSkillDir('handy')).toBeNull();
});

test('a missing directory, a directory without SKILL.md and a bad name are refused', () => {
  const empty = join(root, 'empty');
  mkdirSync(empty);

  expect(() => openExternalSkill({ name: 'handy', path: join(root, 'missing') })).toThrow(
    expect.objectContaining({
      code: 'NOT_FOUND',
      message: 'Skill directory not found.',
    }),
  );
  expect(() => openExternalSkill({ name: 'handy', path: empty })).toThrow(
    expect.objectContaining({
      code: 'BAD_REQUEST',
      message: 'Not a skill directory (no SKILL.md).',
    }),
  );
  expect(() =>
    openExternalSkill({ name: 'Not A Name', path: skillAt(join(root, 'other')) }),
  ).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
  expect(externalSkillDir('handy')).toBeNull();
});
