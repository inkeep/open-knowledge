import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { judgeBrainFile } from './brain-file-admission.ts';

function scratchBrain() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-brain-file-admission-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'brain');
  const file = (relative: string, content = '# Title\n'): string => {
    const path = join(folder, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  };
  file('.openknowledge/config.yml', '');
  return { root, folder, file };
}

function unansweringGitOnPath(root: string): { readonly invocations: () => readonly string[] } {
  const binDir = join(root, 'unanswering-git-bin');
  const log = join(root, 'git-invocations.log');
  mkdirSync(binDir);
  const shim = join(binDir, 'git');
  writeFileSync(
    shim,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$(dirname "$0")/../git-invocations.log"\nexit 128\n`,
  );
  chmodSync(shim, 0o755);
  vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH ?? ''}`);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  return {
    invocations: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
        : [],
  };
}

describe.skipIf(process.platform === 'win32')(
  'judging a file in a brain folder while git does not answer',
  () => {
    test('a file the brain always skips is ignored as built-in without consulting git', async () => {
      const brain = scratchBrain();
      const worktreeFile = brain.file('.worktrees/feature/docs/sequence.md');
      const dependency = brain.file('node_modules/pkg/readme.md');
      const served = brain.file('notes/idea.md');
      const git = unansweringGitOnPath(brain.root);

      await expect(judgeBrainFile(brain.folder, served)).resolves.toEqual({ kind: 'not-ignored' });
      expect(git.invocations()).not.toEqual([]);
      const consultedForServed = git.invocations().length;

      await expect(judgeBrainFile(brain.folder, worktreeFile)).resolves.toEqual({
        kind: 'ignored',
        by: 'built-in',
      });
      await expect(judgeBrainFile(brain.folder, dependency)).resolves.toEqual({
        kind: 'ignored',
        by: 'built-in',
      });
      expect(git.invocations().slice(consultedForServed)).toEqual([]);
    });

    test('a skill kept in place under .claude/skills is still served', async () => {
      const brain = scratchBrain();
      const skill = brain.file(
        '.claude/skills/example/SKILL.md',
        '---\nname: example\ndescription: Example\n---\n',
      );
      unansweringGitOnPath(brain.root);

      await expect(judgeBrainFile(brain.folder, skill)).resolves.toEqual({ kind: 'not-ignored' });
    });

    test('a build folder under a Git-ignored folder is ignored as built-in without consulting git', async () => {
      const brain = scratchBrain();
      brain.file('.gitignore', 'drafts/\n');
      const built = brain.file('drafts/dist/notes.md');
      const served = brain.file('notes/idea.md');
      const git = unansweringGitOnPath(brain.root);

      await expect(judgeBrainFile(brain.folder, served)).resolves.toEqual({ kind: 'not-ignored' });
      expect(git.invocations()).not.toEqual([]);
      const consultedForServed = git.invocations().length;

      await expect(judgeBrainFile(brain.folder, built)).resolves.toEqual({
        kind: 'ignored',
        by: 'built-in',
      });
      expect(git.invocations().slice(consultedForServed)).toEqual([]);
    });

    test('a skill kept in place that only a .gitignore rule leaves out is ignored by a Git rule', async () => {
      const brain = scratchBrain();
      brain.file('.gitignore', '.claude/skills/example/\n');
      const skill = brain.file(
        '.claude/skills/example/SKILL.md',
        '---\nname: example\ndescription: Example\n---\n',
      );
      unansweringGitOnPath(brain.root);

      await expect(judgeBrainFile(brain.folder, skill)).resolves.toEqual({
        kind: 'ignored',
        by: 'git-rule',
      });
    });
  },
);
