import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createGitFixture,
  type GitFixture,
  installMarkerScript,
} from './git-fixture.test-helper.ts';
import { type GitReadLimits, resolveTrustedGit, runGitRead, type TrustedGit } from './git-read.ts';

const GENEROUS: GitReadLimits = { timeoutMs: 30_000, maxOutputBytes: 1024 * 1024 };

describe('resolveTrustedGit', () => {
  let fixture: GitFixture;

  beforeEach(() => {
    fixture = createGitFixture('ok-git-read-');
  });

  afterEach(() => {
    fixture.cleanup();
  });

  it('resolves an absolute executable that meets the minimum version', async () => {
    const resolution = await resolveTrustedGit({ env: fixture.productEnv() });
    expect(resolution.kind).toBe('available');
    if (resolution.kind !== 'available') return;
    expect(isAbsolute(resolution.git.executable)).toBe(true);
    expect(resolution.git.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(resolution.git.env).toMatchObject({
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1',
      LANG: 'C',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'never runs a git found through a relative PATH entry, while an absolute entry to it is probed',
    async () => {
      const bin = fixture.path('bin');
      const probedMarker = fixture.path('fake-git-ran');
      installMarkerScript(join(bin, 'git'), probedMarker);

      const relative = await resolveTrustedGit({
        env: { PATH: 'bin' },
        augmentPath: false,
        fallbackCandidates: [],
      });
      expect(relative).toEqual({ kind: 'unavailable', reason: 'not-found', detail: null });
      expect(existsSync(probedMarker)).toBe(false);

      const absolute = await resolveTrustedGit({
        env: { PATH: bin },
        augmentPath: false,
        fallbackCandidates: [],
      });
      expect(absolute).toMatchObject({ kind: 'unavailable', reason: 'probe-failed' });
      expect(existsSync(probedMarker)).toBe(true);
    },
  );

  it('reports a git below the minimum version as too old', async () => {
    const resolution = await resolveTrustedGit({
      env: fixture.productEnv(),
      minVersion: '999.0.0',
    });
    expect(resolution).toMatchObject({ kind: 'unavailable', reason: 'too-old' });
  });

  it('reports not-found when no candidate exists', async () => {
    const resolution = await resolveTrustedGit({
      env: { PATH: '' },
      augmentPath: false,
      fallbackCandidates: [],
    });
    expect(resolution).toEqual({ kind: 'unavailable', reason: 'not-found', detail: null });
  });
});

describe.skipIf(process.platform === 'win32')(
  'resolveTrustedGit on a Mac whose /usr/bin/git is the developer tools shim',
  () => {
    let fixture: GitFixture;
    let shim: string;
    let shimRuns: string;
    let developerToolsGit: string;

    function writeScript(path: string, body: string): void {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `#!/bin/sh\n${body}`, { mode: 0o755 });
    }

    function runsOfShim(): number {
      return readFileSync(shimRuns, 'utf-8').split('\n').filter(Boolean).length;
    }

    function resolveWithShimOnPath() {
      return resolveTrustedGit({
        env: { PATH: dirname(shim) },
        augmentPath: false,
        fallbackCandidates: [shim],
        developerToolShim: { path: shim, developerDirectoryGits: [developerToolsGit] },
      });
    }

    beforeEach(() => {
      fixture = createGitFixture('ok-git-read-shim-');
      shim = fixture.path(join('usr', 'bin', 'git'));
      shimRuns = fixture.path('shim-runs');
      developerToolsGit = fixture.path(
        join('Library', 'Developer', 'CommandLineTools', 'usr', 'bin', 'git'),
      );
      writeScript(
        shim,
        [
          `echo "$*" >> '${shimRuns}'`,
          `if [ -x '${developerToolsGit}' ]; then exec '${developerToolsGit}' "$@"; fi`,
          "echo 'xcode-select: note: No developer tools were found, requesting install.' >&2",
          'exit 1',
          '',
        ].join('\n'),
      );
      writeFileSync(shimRuns, '');
    });

    afterEach(() => {
      fixture.cleanup();
    });

    it('with no developer tools, answers as where no Git is installed and never runs the shim', async () => {
      const withoutGit = await resolveTrustedGit({
        env: { PATH: '' },
        augmentPath: false,
        fallbackCandidates: [],
        developerToolShim: null,
      });
      expect(withoutGit).toEqual({ kind: 'unavailable', reason: 'not-found', detail: null });

      expect(await resolveWithShimOnPath()).toEqual(withoutGit);
      expect(runsOfShim()).toBe(0);
    });

    it('with developer tools behind it, trusts the shim as before', async () => {
      const realGit = (await fixture.trustedGit()).executable;
      writeScript(developerToolsGit, `exec '${realGit}' "$@"\n`);

      const resolution = await resolveWithShimOnPath();

      expect(resolution).toMatchObject({ kind: 'available', git: { executable: shim } });
      expect(runsOfShim()).toBeGreaterThan(0);
    });
  },
);

describe('runGitRead', () => {
  let fixture: GitFixture;
  let git: TrustedGit;
  let repo: string;

  beforeEach(async () => {
    fixture = createGitFixture('ok-git-read-');
    git = await fixture.trustedGit();
    repo = fixture.initRepo(fixture.path('repo'));
  });

  afterEach(() => {
    fixture.cleanup();
  });

  it.skipIf(process.platform === 'win32')(
    'reports a command that outlives its timeout as a timeout limit',
    async () => {
      const fifo = fixture.path('blocking.gitmodules');
      execFileSync('mkfifo', [fifo]);
      const blocked = await runGitRead(
        git,
        { kind: 'gitmodules-file', dir: repo, file: fifo },
        { timeoutMs: 300, maxOutputBytes: 1024 },
      );
      expect(blocked).toEqual({ kind: 'limit', limit: 'timeout' });

      const regular = fixture.path('regular.gitmodules');
      writeFileSync(regular, '[submodule "x"]\n\tpath = x\n');
      const read = await runGitRead(
        git,
        { kind: 'gitmodules-file', dir: repo, file: regular },
        GENEROUS,
      );
      expect(read).toMatchObject({ kind: 'exited', code: 0 });
    },
  );

  it('reports output beyond the byte budget as an output limit', async () => {
    const limited = await runGitRead(
      git,
      { kind: 'local-branches', dir: repo },
      {
        timeoutMs: 30_000,
        maxOutputBytes: 4,
      },
    );
    expect(limited).toEqual({ kind: 'limit', limit: 'output' });
    const full = await runGitRead(git, { kind: 'local-branches', dir: repo }, GENEROUS);
    expect(full.kind === 'exited' && full.stdout.toString('utf8')).toBe('refs/heads/main\n');
  });

  it('reports an aborted signal without waiting for the command', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runGitRead(git, { kind: 'locate', dir: repo }, GENEROUS, {
      signal: controller.signal,
    });
    expect(result).toEqual({ kind: 'aborted' });
  });

  it('refuses unsafe operands before spawning anything', async () => {
    const requests = [
      { kind: 'verify-ref', dir: repo, ref: '--upload-pack=touch', peel: 'none' },
      { kind: 'verify-ref', dir: repo, ref: 'refs/heads/main^{tree}', peel: 'none' },
      { kind: 'verify-index-path', dir: repo, path: '../outside' },
      { kind: 'index-entries', dir: repo, paths: ['/abs'] },
      { kind: 'gitmodules-blob', dir: repo, oid: 'HEAD' },
      { kind: 'gitmodules-file', dir: repo, file: 'relative/.gitmodules' },
      { kind: 'locate', dir: 'relative/dir' },
    ] as const;
    for (const request of requests) {
      expect(await runGitRead(git, request, GENEROUS)).toMatchObject({ kind: 'invalid-request' });
    }
  });

  it('applies a ceiling so a plain directory inside a repository is not attributed to it', async () => {
    const plain = join(repo, 'plain');
    fixture.write(join(plain, 'a.md'), 'a');
    const withCeiling = await runGitRead(git, { kind: 'locate', dir: plain }, GENEROUS, {
      ceiling: repo,
    });
    expect(withCeiling).toMatchObject({ kind: 'exited', code: 128 });
    const withoutCeiling = await runGitRead(git, { kind: 'locate', dir: plain }, GENEROUS);
    expect(withoutCeiling).toMatchObject({ kind: 'exited', code: 0 });
  });
});
