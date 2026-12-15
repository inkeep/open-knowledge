import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverGitCoverage } from './discovery.ts';
import { createGitFixture, type GitFixture } from './git-fixture.test-helper.ts';
import type { TrustedGit } from './git-read.ts';
import { confirmBranchSelection, type GitBindingPolicy } from './policy.ts';
import { type GitWatchTarget, gitWatchTargets } from './watch-targets.ts';

describe('gitWatchTargets', () => {
  let fixture: GitFixture;
  let git: TrustedGit;

  beforeEach(async () => {
    fixture = createGitFixture('ok-git-watch-');
    git = await fixture.trustedGit();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  const discover = (root: string) => discoverGitCoverage(root, { git: { kind: 'available', git } });

  const fingerprint = (path: string): string => {
    try {
      const info = lstatSync(path, { bigint: true });
      if (info.isDirectory()) return `dir:${info.mtimeNs}`;
      return createHash('sha256').update(readFileSync(path)).digest('hex');
    } catch {
      return 'absent';
    }
  };

  const changedTargets = (targets: readonly GitWatchTarget[], mutate: () => void) => {
    const before = targets.map((target) => fingerprint(target.path));
    mutate();
    return targets.filter((target, index) => fingerprint(target.path) !== before[index]);
  };

  const workspace = async () => {
    const root = fixture.path('workspace');
    const main = fixture.initRepo(join(root, 'main'));
    const linked = join(root, 'linked');
    fixture.git(main, ['worktree', 'add', '-q', '-b', 'side', linked]);
    const discovery = await discover(root);
    const confirmed = confirmBranchSelection(discovery, [
      { coverageRoot: 'main', branchRef: 'refs/heads/main' },
      { coverageRoot: 'linked', branchRef: 'refs/heads/side' },
    ]);
    if (confirmed.kind !== 'confirmed') throw new Error('expected a policy');
    const policy: GitBindingPolicy = confirmed.policy;
    return {
      root,
      main,
      linked,
      discovery,
      policy,
      targets: gitWatchTargets(root, policy, discovery),
    };
  };

  it('lists per-worktree HEADs, shared refs and the pointers that tie them together', async () => {
    const { root, main, linked, targets } = await workspace();
    const roles = new Map(targets.map((target) => [target.path, target.role]));
    const linkedGitDir = join(main, '.git', 'worktrees', 'linked');
    expect(roles.get(join(root, '.git'))).toBe('git-entry');
    expect(roles.get(join(dirname(root), '.git'))).toBe('git-entry');
    expect(roles.get(join(main, '.git', 'HEAD'))).toBe('head');
    expect(roles.get(join(linkedGitDir, 'HEAD'))).toBe('head');
    expect(roles.get(join(linkedGitDir, 'gitdir'))).toBe('worktree-link');
    expect(roles.get(join(linkedGitDir, 'commondir'))).toBe('worktree-link');
    expect(roles.get(join(linked, '.git'))).toBe('git-entry');
    expect(roles.get(join(main, '.git', 'packed-refs'))).toBe('packed-refs');
    expect(roles.get(join(main, '.git', 'refs', 'heads', 'main'))).toBe('branch-ref');
    expect(roles.get(join(main, '.git', 'refs', 'heads', 'side'))).toBe('branch-ref');
    expect(roles.get(join(main, '.git', 'config'))).toBe('config');
    expect(roles.get(join(main, '.gitmodules'))).toBe('gitmodules');
    expect(roles.get(join(main, '.git', 'index'))).toBe('index');
  });

  it('covers the files a branch switch, a ref deletion and packing change', async () => {
    const { main, linked, targets } = await workspace();
    const linkedHead = join(main, '.git', 'worktrees', 'linked', 'HEAD');

    const switched = changedTargets(targets, () =>
      fixture.git(linked, ['switch', '-q', '-c', 'elsewhere']),
    );
    expect(switched.map((target) => target.path)).toContain(linkedHead);

    const deleted = changedTargets(targets, () =>
      fixture.git(main, ['branch', '-q', '-D', 'side']),
    );
    expect(deleted).toContainEqual({
      path: join(main, '.git', 'refs', 'heads', 'side'),
      role: 'branch-ref',
    });

    const packed = changedTargets(targets, () =>
      fixture.git(main, ['pack-refs', '--all', '--prune']),
    );
    expect(packed).toEqual(
      expect.arrayContaining([
        { path: join(main, '.git', 'refs', 'heads', 'main'), role: 'branch-ref' },
        { path: join(main, '.git', 'packed-refs'), role: 'packed-refs' },
      ]),
    );
  });

  it('includes the superproject metadata for a root inside a submodule', async () => {
    const source = fixture.initRepo(fixture.path('source'));
    const parent = fixture.initRepo(fixture.path('parent'));
    fixture.git(parent, ['submodule', 'add', '-q', source, 'sm']);
    fixture.commit(parent, 'sm');
    const root = join(parent, 'sm');
    const discovery = await discover(root);
    const paths = gitWatchTargets(root, null, discovery).map((target) => target.path);
    expect(paths).toContain(join(parent, '.gitmodules'));
    expect(paths).toContain(join(parent, '.git', 'index'));
    expect(paths).toContain(join(parent, '.git', 'modules', 'sm', 'HEAD'));

    const deinitialized = changedTargets(gitWatchTargets(root, null, discovery), () =>
      fixture.git(parent, ['submodule', 'deinit', '-q', '-f', 'sm']),
    );
    expect(deinitialized.map((target) => target.path)).toContain(join(root, '.git'));
  });
});
