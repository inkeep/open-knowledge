import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverGitCoverage } from './discovery.ts';
import { observeGitCoverageFromFiles } from './file-discovery.ts';
import {
  createGitFixture,
  type GitFixture,
  gitSupportsReftable,
  installMarkerScript,
  snapshotTree,
} from './git-fixture.test-helper.ts';
import { gitInvocationPrefix, resolveTrustedGit, type TrustedGit } from './git-read.ts';

const CANARY_HOOKS = [
  'pre-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'post-checkout',
  'post-index-change',
  'reference-transaction',
  'pre-auto-gc',
  'fsmonitor-watchman',
] as const;

describe.skipIf(process.platform === 'win32')('read-only Git coverage inspection', () => {
  let fixture: GitFixture;
  let git: TrustedGit;
  let markers: string;

  beforeEach(async () => {
    fixture = createGitFixture();
    git = await fixture.trustedGit();
    markers = fixture.path('markers');
    mkdirSync(markers);
  });

  afterEach(() => {
    fixture.cleanup();
  });

  const marker = (name: string) => join(markers, name);
  const firedMarkers = () => readdirSync(markers).sort();

  const installHookCanaries = (hooksDir: string, markerName: string) => {
    for (const hook of CANARY_HOOKS) installMarkerScript(join(hooksDir, hook), marker(markerName));
  };

  const installFsmonitorCanary = (repo: string, markerName: string) => {
    const script = fixture.path('scripts', `${markerName}.sh`);
    installMarkerScript(script, marker(markerName));
    fixture.git(repo, ['config', 'core.fsmonitor', script]);
  };

  const installRemoteCanary = (repo: string) => {
    fixture.git(repo, ['remote', 'add', 'origin', `ext::sh -c touch% ${marker('root-network')}`]);
    fixture.git(repo, ['config', 'protocol.ext.allow', 'always']);
  };

  it('changes no file and runs no hook, fsmonitor or remote helper across every discovery shape', async () => {
    const source = fixture.initRepo(fixture.path('source'));
    const root = fixture.initRepo(fixture.path('root'));
    fixture.write(join(root, '.gitignore'), 'trees/\nvendor/\n');
    fixture.commit(root, 'ignore');
    fixture.git(root, ['submodule', 'add', '-q', source, 'mods/live']);
    fixture.git(root, ['submodule', 'add', '-q', source, 'mods/gone']);
    fixture.commit(root, 'submodules');
    fixture.git(root, ['submodule', 'deinit', '-q', '-f', 'mods/gone']);
    const linked = join(root, 'trees', 'side');
    fixture.git(root, ['worktree', 'add', '-q', '-b', 'side', linked]);
    const tool = fixture.initRepo(join(root, 'vendor', 'tool'));
    fixture.git(root, ['pack-refs', '--all']);

    installHookCanaries(join(root, '.git', 'hooks'), 'root-hooks');
    installFsmonitorCanary(root, 'root-fsmonitor');
    installFsmonitorCanary(join(root, 'mods', 'live'), 'submodule-fsmonitor');
    installRemoteCanary(root);
    const childHooks = fixture.path('child-hooks');
    installHookCanaries(childHooks, 'child-hookspath');
    fixture.git(tool, ['config', 'core.hooksPath', childHooks]);
    installFsmonitorCanary(tool, 'child-fsmonitor');

    mkdirSync(join(root, 'docs'));
    const roots = [
      root,
      join(root, 'docs'),
      join(root, 'mods', 'live'),
      join(root, 'mods', 'gone'),
      linked,
      tool,
    ];
    const before = snapshotTree(fixture.base);
    const results = [];
    for (const bound of roots) {
      results.push(await discoverGitCoverage(bound, { git: { kind: 'available', git } }));
    }
    const after = snapshotTree(fixture.base);

    expect(
      results.map((result) => result.associations.length > 0 || result.submodules.length > 0),
    ).toEqual(roots.map(() => true));
    expect(before.size).toBeGreaterThan(50);
    expect(after).toEqual(before);
    expect(firedMarkers()).toEqual([]);

    fixture.git(root, ['ls-files']);
    fixture.git(join(root, 'mods', 'live'), ['ls-files']);
    fixture.git(tool, ['ls-files']);
    fixture.git(root, ['commit', '-q', '--allow-empty', '-m', 'control']);
    fixture.git(tool, ['commit', '-q', '--allow-empty', '-m', 'control']);
    expect(() => fixture.git(root, ['ls-remote', 'origin'])).toThrow();
    expect(firedMarkers()).toEqual([
      'child-fsmonitor',
      'child-hookspath',
      'root-fsmonitor',
      'root-hooks',
      'root-network',
      'submodule-fsmonitor',
    ]);
  });

  it.for([true, false])(
    'keeps reftable branch inspection passive (committed: %s)',
    (committed, context) => {
      if (!gitSupportsReftable(fixture)) context.skip('git predates reftable support');
      const root = fixture.path('reftable');
      fixture.git(fixture.base, ['init', '-q', '--ref-format=reftable', '-b', 'topic', root]);
      if (committed) fixture.commit(root, 'first', { 'note.md': 'one' });
      const hooks = fixture.path('hooks');
      installHookCanaries(hooks, 'hooks');
      installFsmonitorCanary(root, 'fsmonitor');
      installRemoteCanary(root);
      fixture.git(root, ['config', 'core.hooksPath', hooks]);
      const pager = fixture.path('scripts', 'pager');
      installMarkerScript(pager, marker('pager'));
      fixture.git(root, ['config', 'core.pager', pager]);
      const before = snapshotTree(root);
      const { discovery } = observeGitCoverageFromFiles(root, []);
      expect(discovery.associations).toMatchObject([
        {
          refStorage: 'reftable',
          head: { kind: 'branch', ref: 'refs/heads/topic', resolved: committed },
        },
      ]);
      expect(snapshotTree(root)).toEqual(before);
      expect(firedMarkers()).toEqual([]);
    },
  );

  it('suppresses hooks, hooksPath and fsmonitor for a command that would run them', () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const pathed = fixture.initRepo(fixture.path('pathed'));
    installHookCanaries(join(repo, '.git', 'hooks'), 'repo-hooks');
    installFsmonitorCanary(repo, 'repo-fsmonitor');
    const configured = fixture.path('configured-hooks');
    installHookCanaries(configured, 'pathed-hooks');
    fixture.git(pathed, ['config', 'core.hooksPath', configured]);

    const commitThroughPrefix = (dir: string) =>
      execFileSync(
        git.executable,
        [...gitInvocationPrefix(git, { dir }), 'commit', '-q', '--allow-empty', '-m', 'prefixed'],
        { cwd: git.cwd, env: git.env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    commitThroughPrefix(repo);
    commitThroughPrefix(pathed);
    expect(firedMarkers()).toEqual([]);

    fixture.git(repo, ['commit', '-q', '--allow-empty', '-m', 'control']);
    fixture.git(pathed, ['commit', '-q', '--allow-empty', '-m', 'control']);
    expect(firedMarkers()).toEqual(['pathed-hooks', 'repo-fsmonitor', 'repo-hooks']);
  });

  it('ignores inherited repository-location and config overrides', async () => {
    const target = fixture.initRepo(fixture.path('target'), { branch: 'target-branch' });
    const decoy = fixture.initRepo(fixture.path('decoy'), { branch: 'decoy-branch' });
    const script = fixture.path('scripts', 'env-fsmonitor.sh');
    installMarkerScript(script, marker('env-fsmonitor'));
    const hostile: NodeJS.ProcessEnv = {
      ...fixture.productEnv(),
      GIT_DIR: join(decoy, '.git'),
      GIT_WORK_TREE: decoy,
      GIT_COMMON_DIR: join(decoy, '.git'),
      GIT_INDEX_FILE: join(decoy, '.git', 'index'),
      GIT_OBJECT_DIRECTORY: join(decoy, '.git', 'objects'),
      GIT_NAMESPACE: 'decoy',
      GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='${script}'`,
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: script,
    };
    const resolution = await resolveTrustedGit({ env: hostile });
    expect(resolution.kind).toBe('available');
    if (resolution.kind !== 'available') return;
    expect(
      Object.keys(resolution.git.env)
        .filter((key) => key.startsWith('GIT_'))
        .sort(),
    ).toEqual([
      'GIT_ALLOW_PROTOCOL',
      'GIT_NO_LAZY_FETCH',
      'GIT_OPTIONAL_LOCKS',
      'GIT_PAGER',
      'GIT_TERMINAL_PROMPT',
    ]);
    expect(resolution.git.env.GIT_ALLOW_PROTOCOL).toBe('');
    const discovery = await discoverGitCoverage(target, { git: resolution });
    expect(discovery.associations).toMatchObject([
      { worktreeRoot: target, head: { kind: 'branch', ref: 'refs/heads/target-branch' } },
    ]);
    expect(firedMarkers()).toEqual([]);

    const redirected = execFileSync('git', ['-C', target, 'symbolic-ref', 'HEAD'], {
      env: hostile,
      encoding: 'utf8',
    });
    expect(redirected.trim()).toBe('refs/heads/decoy-branch');
    execFileSync('git', ['-C', target, 'ls-files'], { env: hostile, stdio: 'ignore' });
    expect(firedMarkers()).toEqual(['env-fsmonitor']);
  });

  it('leaves the index byte-identical after reading gitlinks from a dirty, stat-stale worktree', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    fixture.commit(repo, 'files', { 'a.md': 'a', 'b.md': 'b' });
    fixture.write(join(repo, 'a.md'), 'changed');
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(repo, 'b.md'), later, later);
    const index = join(repo, '.git', 'index');
    const before = readFileSync(index);
    await discoverGitCoverage(repo, { git: { kind: 'available', git } });
    expect(readFileSync(index).equals(before)).toBe(true);
    expect(existsSync(join(repo, '.git', 'index.lock'))).toBe(false);
    fixture.git(repo, ['status', '--porcelain']);
    expect(readFileSync(index).equals(before)).toBe(false);
  });
});
