import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  AppMajorReadError,
  addedChangesets,
  appMajors,
  breakingBump,
  isV1BetaLaunchWindow,
} from './app-majors.mjs';
import { gitCleanEnv } from './git-clean-env.mjs';
import { OK_ROOT_PATH, preMovePath } from './pre-move-path.mjs';

describe('the app major a change is held to', () => {
  const changeset = (name, type) => ({ releases: [{ name, type }] });
  const declaresBreakAt = (releasedMajor, added) => appMajors(releasedMajor, added).declaresBreak;

  test.each([0, 1, 2])('the launch exception is confined to v1 (released %i)', (major) => {
    expect(isV1BetaLaunchWindow(major, true)).toBe(major === 1);
    expect(isV1BetaLaunchWindow(major, false)).toBe(false);
    expect(breakingBump(major)).toBe(major === 0 ? 'minor' : 'major');
  });

  test('a minor alongside a patch does not raise the app major or declare a break', () => {
    const added = [
      changeset('@inkeep/openknowledge', 'minor'),
      changeset('@inkeep/openknowledge', 'patch'),
    ];
    expect(appMajors(1, added)).toEqual({ baseMajor: 1, headMajor: 1, declaresBreak: false });
  });

  test('while the newest stable release is 0.x, a break is refused unless the change adds a minor changeset', () => {
    expect(declaresBreakAt(0, [])).toBe(false);
    expect(declaresBreakAt(0, [changeset('@inkeep/openknowledge', 'patch')])).toBe(false);
    expect(declaresBreakAt(0, [changeset('@inkeep/openknowledge', 'minor')])).toBe(true);
  });

  test('from the first 1.x stable release, a break is refused unless the change adds a major changeset', () => {
    expect(declaresBreakAt(1, [])).toBe(false);
    expect(declaresBreakAt(1, [changeset('@inkeep/open-knowledge-desktop', 'minor')])).toBe(false);
  });

  test('a change that adds a major changeset starts the next major and may break, as the release scripts number it', () => {
    for (const name of ['@inkeep/openknowledge-server', '@inkeep/openknowledge-plugin']) {
      expect(appMajors(1, [changeset(name, 'major')])).toEqual({
        baseMajor: 1,
        headMajor: 2,
        declaresBreak: true,
      });
    }
  });

  describe('the changesets a change adds', () => {
    const repos = [];
    afterEach(() => {
      for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    function repoWithBase(files) {
      const root = mkdtempSync(join(tmpdir(), 'ok-app-majors-changesets-'));
      repos.push(root);
      const git = (...args) => {
        const run = spawnSync('git', args, { cwd: root, env: gitCleanEnv(), encoding: 'utf8' });
        expect(run.status, run.stderr).toBe(0);
        return run.stdout.trim();
      };
      git('init', '-q');
      mkdirSync(join(root, '.changeset'));
      for (const [file, content] of Object.entries(files))
        writeFileSync(join(root, '.changeset', file), content);
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base');
      return { root, base: git('rev-parse', 'HEAD') };
    }
    const body = (type) => `---\n'@inkeep/openknowledge': ${type}\n---\n\nA change.\n`;

    test('a major changeset already on the base does not count as one this change adds', () => {
      const { root, base } = repoWithBase({
        'pending-major.md': body('major'),
        'README.md': '# x',
      });
      writeFileSync(join(root, '.changeset', 'this-change.md'), body('patch'));
      writeFileSync(join(root, '.changeset', 'pending-major.md'), `${body('major')}Edited.\n`);

      const added = addedChangesets(base, { root, env: gitCleanEnv() });

      expect(added.map(({ releases }) => releases)).toEqual([
        [{ name: '@inkeep/openknowledge', type: 'patch' }],
      ]);
      expect(appMajors(1, added)).toEqual({ baseMajor: 1, headMajor: 1, declaresBreak: false });
    });

    test('a major changeset this change adds starts the next major', () => {
      const { root, base } = repoWithBase({ 'older.md': body('patch') });
      writeFileSync(join(root, '.changeset', 'this-change.md'), body('major'));

      expect(appMajors(1, addedChangesets(base, { root, env: gitCleanEnv() }))).toEqual({
        baseMajor: 1,
        headMajor: 2,
        declaresBreak: true,
      });
    });

    test('a private changeset declares no break, since no Cloud build is numbered from it', () => {
      const { root, base } = repoWithBase({ 'README.md': '# x' });
      const privateSuffix = '.private.md';
      writeFileSync(join(root, '.changeset', `this-change${privateSuffix}`), body('minor'));

      expect(appMajors(0, addedChangesets(base, { root, env: gitCleanEnv() }))).toEqual({
        baseMajor: 0,
        headMajor: 0,
        declaresBreak: false,
      });
    });

    test('a changeset already on a base from before the folder move does not count as one this change adds', () => {
      const top = mkdtempSync(join(tmpdir(), 'ok-app-majors-moved-'));
      repos.push(top);
      const git = (...args) => {
        const run = spawnSync('git', args, { cwd: top, env: gitCleanEnv(), encoding: 'utf8' });
        expect(run.status, run.stderr).toBe(0);
        return run.stdout.trim();
      };
      git('init', '-q');
      const earlier = join(top, preMovePath(OK_ROOT_PATH), '.changeset');
      mkdirSync(earlier, { recursive: true });
      writeFileSync(join(earlier, 'pending-major.md'), body('major'));
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base');
      const base = git('rev-parse', 'HEAD');
      const root = join(top, OK_ROOT_PATH);
      mkdirSync(join(root, '.changeset'), { recursive: true });
      writeFileSync(join(root, '.changeset', 'pending-major.md'), body('major'));
      writeFileSync(join(root, '.changeset', 'this-change.md'), body('patch'));

      const added = addedChangesets(base, { root, env: gitCleanEnv() });

      expect(added.map(({ releases }) => releases)).toEqual([
        [{ name: '@inkeep/openknowledge', type: 'patch' }],
      ]);
    });

    test('a changeset Changesets cannot read fails the gate and names its file', () => {
      const { root, base } = repoWithBase({ 'README.md': '# x' });
      writeFileSync(join(root, '.changeset', 'broken.md'), '---\nnot: [valid\n---\n');

      expect(() => addedChangesets(base, { root, env: gitCleanEnv() })).toThrow(
        expect.objectContaining({
          constructor: AppMajorReadError,
          message: expect.stringMatching(/^Changesets cannot read \.changeset\/broken\.md: /),
        }),
      );
    });
  });
});
