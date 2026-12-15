import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

let sandbox: FolderHostSandbox;
let root: string;

beforeEach(async () => {
  sandbox = await makeFolderHostSandbox({}, 'ok-skill-ownership-startup-');
  root = sandbox.folder;
});

afterEach(async () => {
  await sandbox.close();
});

async function start(): Promise<void> {
  await sandbox.start();
}

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  }).trim();
}

test('the folder host start preserves tracked dangling skill links without a legacy store', async () => {
  git('init', '--quiet', '--initial-branch=main');
  configureTestGitRepository(root);
  writeFileSync(join(root, '.gitignore'), '.openknowledge/\n');
  const target = '../../shared-skills/retired';
  const links = ['.agents/skills/retired', '.codex/skills/retired'];
  for (const editor of ['.agents', '.codex']) {
    mkdirSync(join(root, editor, 'skills'), { recursive: true });
    symlinkSync(target, join(root, editor, 'skills', 'retired'), 'dir');
  }
  git('add', '.');
  git(
    '-c',
    'user.name=Skill test',
    '-c',
    'user.email=skill-test@example.com',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--quiet',
    '-m',
    'Seed tracked skill links',
  );
  expect(git('status', '--porcelain')).toBe('');
  expect(git('ls-files', '--stage')).toContain('120000');
  expect(existsSync(join(root, '.openknowledge', 'skills'))).toBe(false);

  await start();

  expect(git('status', '--porcelain')).toBe('');
  for (const link of links) {
    expect(lstatSync(join(root, link)).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(root, link))).toBe(target);
  }
}, 60_000);

test.each([false, true])(
  'the folder host start preserves untracked dangling links when a same-name legacy skill exists: %s',
  async (legacySkillExists) => {
    const target = '../../shared-skills/retired';
    const link = join(root, '.agents', 'skills', 'retired');
    mkdirSync(join(root, '.agents', 'skills'), { recursive: true });
    symlinkSync(target, link, 'dir');
    if (legacySkillExists) {
      const source = join(root, '.openknowledge', 'skills', 'retired');
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, 'SKILL.md'), '---\nname: retired\n---\n# Legacy skill\n');
    }

    await start();

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(target);
    if (legacySkillExists) {
      expect(
        readFileSync(join(root, '.openknowledge', 'skills', 'retired', 'SKILL.md'), 'utf8'),
      ).toBe('---\nname: retired\n---\n# Legacy skill\n');
    }
  },
  60_000,
);

test('the folder host start leaves a brain skill in the old folder and the editor link into it alone', async () => {
  const source = join(root, '.openknowledge', 'skills', 'legacy');
  const editorSkills = join(root, '.codex', 'skills');
  const content = '---\nname: legacy\n---\n# Legacy skill\n';
  mkdirSync(source, { recursive: true });
  mkdirSync(editorSkills, { recursive: true });
  writeFileSync(join(source, 'SKILL.md'), content);
  symlinkSync('../../.openknowledge/skills/legacy', join(editorSkills, 'legacy'), 'dir');

  await start();

  expect(lstatSync(join(editorSkills, 'legacy')).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(editorSkills, 'legacy', 'SKILL.md'), 'utf8')).toBe(content);
  expect(readFileSync(join(source, 'SKILL.md'), 'utf8')).toBe(content);
}, 60_000);
