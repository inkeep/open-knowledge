import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { readBrainGit } from './brain-git.ts';
import { createContentFilter, createContentFilterAsync } from './content-filter.ts';
import {
  __setGitLocationsForTests,
  detectGit,
  type GitLocations,
  gitExecutable,
} from './git-preflight.ts';
import { loadPrincipal } from './principal.ts';

const SHIM_NOTE = 'xcode-select: note: No developer tools were found, requesting install.';

const EXCLUDED_BY_GIT = ['global.md', 'secret.md'];

const WITHOUT_GIT = {
  principal: { source: 'synthesized', displayName: 'Local User' },
  excludedByGit: EXCLUDED_BY_GIT,
  excludedByGitAsync: EXCLUDED_BY_GIT,
  projectFiles: 'failed: ENOENT',
};

const WITH_GIT = {
  principal: { source: 'git_config', displayName: 'Shim Test' },
  excludedByGit: EXCLUDED_BY_GIT,
  excludedByGitAsync: EXCLUDED_BY_GIT,
  projectFiles: 'doc.md',
};

describe.skipIf(process.platform === 'win32')(
  'a Mac whose /usr/bin/git is the developer tools shim',
  () => {
    let root = '';
    let realGit = '';
    let brainDir = '';
    let shim = '';
    let shimRuns = '';
    let developerToolsGit = '';
    let localDirs = 0;

    function fixtureGit(args: readonly string[]): void {
      execFileSync(realGit, [...args], {
        cwd: brainDir,
        env: process.env,
        stdio: 'pipe',
      });
    }

    function writeScript(path: string, body: string): void {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `#!/bin/sh\n${body}`, 'utf-8');
      chmodSync(path, 0o755);
      spawnSync(path, ['--version'], { stdio: 'ignore' });
    }

    function forwardToRealGit(path: string): void {
      writeScript(path, `exec '${realGit}' "$@"\n`);
    }

    function runsOfShim(): number {
      return readFileSync(shimRuns, 'utf-8').split('\n').filter(Boolean).length;
    }

    function shimLocations(standard: readonly string[] = []): GitLocations {
      return {
        standard: [...standard, join(root, 'opt', 'homebrew', 'bin', 'git'), shim],
        developerToolShim: { path: shim, developerDirectoryGits: [developerToolsGit] },
      };
    }

    function useNoGitAtAll(): void {
      const emptyBin = join(root, 'empty-bin');
      mkdirSync(emptyBin, { recursive: true });
      vi.stubEnv('PATH', emptyBin);
      __setGitLocationsForTests({
        standard: [join(root, 'opt', 'homebrew', 'bin', 'git')],
        developerToolShim: null,
      });
    }

    function useShimOnPath(locations: GitLocations, ...laterPathDirs: string[]): void {
      vi.stubEnv('PATH', [dirname(shim), ...laterPathDirs].join(delimiter));
      __setGitLocationsForTests(locations);
    }

    function linkInBin(target: string, binName: string): string {
      const link = join(root, binName, 'bin', 'git');
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(target, link);
      return link;
    }

    function usePathOf(locations: GitLocations, ...gits: string[]): void {
      vi.stubEnv('PATH', gits.map((git) => dirname(git)).join(delimiter));
      __setGitLocationsForTests(locations);
    }

    function errorCode(error: unknown): string {
      return error instanceof Error && 'code' in error ? String(error.code) : 'none';
    }

    async function brainStartReads() {
      localDirs += 1;
      const principal = await loadPrincipal(brainDir, join(root, `local-${localDirs}`));
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      const asyncFilter = await createContentFilterAsync({
        projectDir: brainDir,
        contentDir: brainDir,
      });
      const candidates = ['doc.md', 'global.md', 'secret.md'];
      const brainFiles = await readBrainGit(brainDir, ['ls-files'], 10_000).then(
        (stdout) => stdout.trim(),
        (error: unknown) => `failed: ${errorCode(error)}`,
      );
      return {
        principal: { source: principal.source, displayName: principal.displayName },
        excludedByGit: candidates.filter((path) => filter.isExcluded(path)),
        excludedByGitAsync: candidates.filter((path) => asyncFilter.isExcluded(path)),
        projectFiles: brainFiles,
      };
    }

    beforeEach(async () => {
      realGit = gitExecutable();
      root = await mkdtemp(resolve(tmpdir(), 'ok-git-shim-'));
      brainDir = join(root, 'project');
      shim = join(root, 'usr', 'bin', 'git');
      shimRuns = join(root, 'shim-runs');
      developerToolsGit = join(
        root,
        'Library',
        'Developer',
        'CommandLineTools',
        'usr',
        'bin',
        'git',
      );
      localDirs = 0;

      for (const name of Object.keys(process.env)) {
        if (name.startsWith('GIT_')) vi.stubEnv(name, undefined);
      }
      const globalConfig = join(root, 'global-gitconfig');
      writeFileSync(globalConfig, '', 'utf-8');
      vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'));
      mkdirSync(join(root, 'xdg', 'git'), { recursive: true });
      writeFileSync(join(root, 'xdg', 'git', 'ignore'), 'global.md\n', 'utf-8');

      mkdirSync(brainDir, { recursive: true });
      fixtureGit(['init', '-q', '--initial-branch=main']);
      configureTestGitRepository(brainDir, fixtureGit);
      fixtureGit(['config', 'user.name', 'Shim Test']);
      fixtureGit(['config', 'user.email', 'shim-test@example.com']);
      writeFileSync(join(brainDir, '.git', 'info', 'exclude'), 'secret.md\n', 'utf-8');
      writeFileSync(join(brainDir, 'doc.md'), '# doc\n', 'utf-8');
      fixtureGit(['add', 'doc.md']);
      fixtureGit(['commit', '-q', '-m', 'seed']);

      writeScript(
        shim,
        [
          `echo "$*" >> '${shimRuns}'`,
          `if [ -x '${developerToolsGit}' ]; then exec '${developerToolsGit}' "$@"; fi`,
          `echo '${SHIM_NOTE}' >&2`,
          'exit 1',
          '',
        ].join('\n'),
      );
      writeFileSync(shimRuns, '', 'utf-8');
    });

    afterEach(async () => {
      __setGitLocationsForTests(null);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    test('with no developer tools, the git check reports Git as not installed and never runs the shim', () => {
      useNoGitAtAll();
      const withoutGit = detectGit();
      expect(withoutGit.ok).toBe(false);

      useShimOnPath(shimLocations());

      expect(detectGit()).toEqual(withoutGit);
      expect(runsOfShim()).toBe(0);
    });

    test("with no developer tools, a brain's start reads run no shim and see what they see without Git", async () => {
      useNoGitAtAll();
      expect(await brainStartReads()).toEqual(WITHOUT_GIT);

      useShimOnPath(shimLocations());
      expect(await brainStartReads()).toEqual(WITHOUT_GIT);
      expect(runsOfShim()).toBe(0);
    });

    test('with developer tools behind it, the shim is the git that runs', async () => {
      forwardToRealGit(developerToolsGit);
      useShimOnPath(shimLocations());

      expect(gitExecutable()).toBe(shim);
      expect(detectGit()).toMatchObject({ ok: true, resolvedPath: shim, source: 'PATH' });
      expect(await brainStartReads()).toEqual(WITH_GIT);
      expect(runsOfShim()).toBeGreaterThan(0);
    });

    test('with no developer tools, a git on PATH that links to the shim is treated as no Git and never run', async () => {
      useNoGitAtAll();
      const withoutGit = detectGit();
      expect(await brainStartReads()).toEqual(WITHOUT_GIT);

      usePathOf(shimLocations(), linkInBin(shim, 'linked'));

      expect(detectGit()).toEqual(withoutGit);
      expect(await brainStartReads()).toEqual(WITHOUT_GIT);
      expect(runsOfShim()).toBe(0);
    });

    test('with no developer tools, a first standard location that links to the shim is treated as no Git and never run', async () => {
      useNoGitAtAll();
      const withoutGit = detectGit();
      expect(await brainStartReads()).toEqual(WITHOUT_GIT);

      useShimOnPath(shimLocations([linkInBin(shim, 'linked')]));

      expect(detectGit()).toEqual(withoutGit);
      expect(await brainStartReads()).toEqual(WITHOUT_GIT);
      expect(runsOfShim()).toBe(0);
    });

    test('with no developer tools, a link to an installed git runs past an earlier link to the shim', async () => {
      const installed = join(root, 'installed', 'bin', 'git');
      forwardToRealGit(installed);
      const installedLink = linkInBin(installed, 'brew');
      usePathOf(shimLocations(), linkInBin(shim, 'linked'), installedLink);

      expect(gitExecutable()).toBe(installedLink);
      expect(detectGit()).toMatchObject({ ok: true, resolvedPath: installedLink, source: 'PATH' });
      expect(await brainStartReads()).toEqual(WITH_GIT);
      expect(runsOfShim()).toBe(0);
    });

    test.each([
      ['later on PATH', 'path'],
      ['at a standard location', 'standard'],
    ] as const)(
      'with no developer tools, a git installed %s runs instead of the shim',
      async (_placement, placement) => {
        const installed = join(root, 'installed', 'bin', 'git');
        forwardToRealGit(installed);
        if (placement === 'path') useShimOnPath(shimLocations(), dirname(installed));
        else useShimOnPath(shimLocations([installed]));

        expect(gitExecutable()).toBe(installed);
        expect(detectGit()).toMatchObject({ ok: true, resolvedPath: installed });
        expect(await brainStartReads()).toEqual(WITH_GIT);
        expect(runsOfShim()).toBe(0);
      },
    );
  },
);

describe.runIf(process.platform === 'darwin')('this Mac and its own developer tools', () => {
  afterEach(() => vi.unstubAllEnvs());

  test('/usr/bin/git is the git that runs while xcode-select reports developer tools', (ctx) => {
    const selected = spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf-8' });
    ctx.skip(selected.status !== 0, 'xcode-select reports no developer directory on this Mac');
    expect(existsSync(join(selected.stdout.trim(), 'usr', 'bin', 'git'))).toBe(true);

    vi.stubEnv('PATH', '/usr/bin');
    expect(gitExecutable()).toBe('/usr/bin/git');
    expect(detectGit()).toMatchObject({ ok: true, resolvedPath: '/usr/bin/git', source: 'PATH' });
  });
});
