import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DiscoverGitCoverageOptions, discoverGitCoverage } from './discovery.ts';
import {
  createGitFixture,
  type GitFixture,
  gitSupportsReftable,
} from './git-fixture.test-helper.ts';
import type { TrustedGit, TrustedGitResolution } from './git-read.ts';
import { evaluateGitEligibility } from './policy.ts';

describe('discoverGitCoverage', () => {
  let fixture: GitFixture;
  let git: TrustedGit;

  beforeEach(async () => {
    fixture = createGitFixture();
    git = await fixture.trustedGit();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  const discover = (root: string, options: DiscoverGitCoverageOptions = {}) =>
    discoverGitCoverage(root, { git: { kind: 'available', git }, ...options });

  it('reports a folder with no Git anywhere as complete with zero associations without resolving Git', async () => {
    const root = fixture.path('plain');
    fixture.write(join(root, 'notes', 'a.md'), 'a');
    let resolutions = 0;
    const discovery = await discoverGitCoverage(root, {
      git: async () => {
        resolutions++;
        return { kind: 'available', git };
      },
    });
    expect(discovery).toMatchObject({
      complete: true,
      associations: [],
      submodules: [],
      issues: [],
    });
    expect(resolutions).toBe(0);
    expect(evaluateGitEligibility(null, discovery)).toEqual({
      kind: 'eligible',
      updatedPolicy: null,
    });
  });

  it('resolves Git when a .git entry exists, the positive control for the lazy resolution above', async () => {
    const root = fixture.initRepo(fixture.path('repo'));
    let resolutions = 0;
    const discovery = await discoverGitCoverage(root, {
      git: async () => {
        resolutions++;
        return { kind: 'available', git };
      },
    });
    expect(resolutions).toBe(1);
    expect(discovery.associations).toHaveLength(1);
  });

  it('discovers the enclosing repository of a bound subfolder', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const root = join(repo, 'docs', 'notes');
    fixture.commit(repo, 'docs', { 'docs/notes/a.md': 'a' });
    const discovery = await discover(root);
    expect(discovery.complete).toBe(true);
    expect(discovery.associations).toHaveLength(1);
    expect(discovery.associations[0]).toMatchObject({
      coverageRoot: '',
      relation: 'enclosing',
      layout: 'main',
      worktreeRoot: repo,
      gitDir: join(repo, '.git'),
      commonDir: join(repo, '.git'),
      refStorage: 'files',
      head: { kind: 'branch', ref: 'refs/heads/main', resolved: true },
      localBranches: ['refs/heads/main'],
    });
  });

  it('matches a case-aliased binding root to the repository by filesystem identity', async (context) => {
    const repo = fixture.initRepo(fixture.path('CasedRepo'));
    fixture.commit(repo, 'docs', { 'docs/a.md': 'a' });
    const alias = fixture.path('casedrepo', 'docs');
    if (!existsSync(alias)) context.skip('the temp filesystem is case-sensitive');
    const discovery = await discover(alias);
    expect(discovery.complete).toBe(true);
    expect(discovery.associations.map((a) => [a.coverageRoot, a.relation])).toEqual([
      ['', 'enclosing'],
    ]);
  });

  it('reports a bound repository root with relation root', async () => {
    const repo = fixture.initRepo(fixture.path('repo'), { branch: 'trunk' });
    const discovery = await discover(repo);
    expect(discovery.associations.map((a) => [a.coverageRoot, a.relation, a.head])).toEqual([
      ['', 'root', { kind: 'branch', ref: 'refs/heads/trunk', resolved: true }],
    ]);
  });

  it('discovers several independent child repositories under a plain parent', async () => {
    const root = fixture.path('workspace');
    fixture.write(join(root, 'loose.md'), 'loose');
    fixture.initRepo(join(root, 'alpha'));
    fixture.initRepo(join(root, 'nested', 'beta'), { branch: 'develop' });
    const discovery = await discover(root);
    expect(discovery.complete).toBe(true);
    expect(discovery.associations.map((a) => [a.coverageRoot, a.relation, a.head])).toEqual([
      ['alpha', 'child', { kind: 'branch', ref: 'refs/heads/main', resolved: true }],
      ['nested/beta', 'child', { kind: 'branch', ref: 'refs/heads/develop', resolved: true }],
    ]);
    expect(discovery.submodules).toEqual([]);
  });

  it('identifies linked worktrees separately while they share a common directory', async () => {
    const root = fixture.path('workspace');
    const main = fixture.initRepo(join(root, 'main'));
    fixture.git(main, ['worktree', 'add', '-q', '-b', 'one', join(root, 'wt-one')]);
    fixture.git(main, ['worktree', 'add', '-q', '-b', 'two', join(root, 'wt-two')]);
    const discovery = await discover(root);
    expect(discovery.complete).toBe(true);
    const byRoot = new Map(discovery.associations.map((a) => [a.coverageRoot, a]));
    expect([...byRoot.keys()]).toEqual(['main', 'wt-one', 'wt-two']);
    const one = byRoot.get('wt-one');
    const two = byRoot.get('wt-two');
    const mainAssociation = byRoot.get('main');
    expect(one?.layout).toBe('linked-worktree');
    expect(two?.layout).toBe('linked-worktree');
    expect(mainAssociation?.layout).toBe('main');
    expect(one?.commonDir).toBe(join(main, '.git'));
    expect(two?.commonDir).toBe(join(main, '.git'));
    expect(one?.gitDir).not.toBe(two?.gitDir);
    expect(one?.identity.gitDir).not.toEqual(two?.identity.gitDir);
    expect(one?.identity.commonDir).toEqual(two?.identity.commonDir);
    expect(one?.head).toEqual({ kind: 'branch', ref: 'refs/heads/one', resolved: true });
    expect(two?.head).toEqual({ kind: 'branch', ref: 'refs/heads/two', resolved: true });
    expect(discovery.submodules).toEqual([]);
  });

  it('reads branches stored only in packed-refs', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    fixture.git(repo, ['branch', 'feature']);
    fixture.git(repo, ['pack-refs', '--all', '--prune']);
    fixture.git(repo, ['switch', '-q', 'feature']);
    const discovery = await discover(repo);
    expect(discovery.associations[0]?.head).toEqual({
      kind: 'branch',
      ref: 'refs/heads/feature',
      resolved: true,
    });
    expect(discovery.associations[0]?.localBranches).toEqual([
      'refs/heads/feature',
      'refs/heads/main',
    ]);
  });

  it('reports detached and unborn HEAD states', async () => {
    const root = fixture.path('workspace');
    const detached = fixture.initRepo(join(root, 'detached'));
    fixture.git(detached, ['switch', '-q', '--detach']);
    fixture.initRepo(join(root, 'unborn'), { commit: false });
    const discovery = await discover(root);
    expect(discovery.associations.map((a) => [a.coverageRoot, a.head])).toEqual([
      ['detached', { kind: 'detached' }],
      ['unborn', { kind: 'branch', ref: 'refs/heads/main', resolved: false }],
    ]);
  });

  it('treats a dangling branch ref and a non-branch symbolic HEAD as unreadable', async () => {
    const root = fixture.path('workspace');
    const dangling = fixture.initRepo(join(root, 'dangling'));
    writeFileSync(join(dangling, '.git', 'refs', 'heads', 'main'), `${'1'.repeat(40)}\n`);
    const tagged = fixture.initRepo(join(root, 'tagged'));
    fixture.git(tagged, ['tag', 'v1']);
    writeFileSync(join(tagged, '.git', 'HEAD'), 'ref: refs/tags/v1\n');
    const discovery = await discover(root);
    expect(
      discovery.associations.map((a) => [
        a.coverageRoot,
        a.head.kind,
        'reason' in a.head ? a.head.reason : null,
      ]),
    ).toEqual([
      ['dangling', 'unreadable', 'ref-not-commit'],
      ['tagged', 'unreadable', 'non-branch-symbolic-ref'],
    ]);
  });

  it('holds a repository whose HEAD Git rejects instead of treating it as a plain folder', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    writeFileSync(join(repo, '.git', 'HEAD'), 'garbage\n');
    const discovery = await discover(join(repo));
    expect(discovery.complete).toBe(false);
    expect(discovery.issues.map((issue) => [issue.reason, issue.absPath])).toEqual([
      ['metadata-malformed', join(repo, '.git')],
    ]);
    const verdict = evaluateGitEligibility(null, discovery);
    expect(verdict.kind).toBe('held');
  });

  it('holds a child whose .git pointer is malformed', async () => {
    const root = fixture.path('workspace');
    fixture.write(join(root, 'child', '.git'), 'not a pointer\n');
    const discovery = await discover(root);
    expect(discovery.complete).toBe(false);
    expect(discovery.issues.map((issue) => issue.reason)).toEqual(['metadata-malformed']);
  });

  it('reports Git unavailable for a Git-managed folder without converting it to plain', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const unavailable: TrustedGitResolution = {
      kind: 'unavailable',
      reason: 'not-found',
      detail: null,
    };
    const discovery = await discoverGitCoverage(repo, { git: unavailable });
    expect(discovery.complete).toBe(false);
    expect(discovery.associations).toEqual([]);
    expect(discovery.issues.map((issue) => [issue.reason, issue.detail])).toEqual([
      ['git-unavailable', 'not-found'],
    ]);
    const verdict = evaluateGitEligibility(null, discovery);
    expect(verdict).toMatchObject({
      kind: 'held',
      reasons: [{ kind: 'unverified', cause: 'git-unavailable' }],
    });
  });

  it('keeps a plain folder eligible when Git is unavailable', async () => {
    const root = fixture.path('plain');
    fixture.write(join(root, 'a.md'), 'a');
    const discovery = await discoverGitCoverage(root, {
      git: { kind: 'unavailable', reason: 'not-found', detail: null },
    });
    expect(evaluateGitEligibility(null, discovery)).toEqual({
      kind: 'eligible',
      updatedPolicy: null,
    });
  });

  it('turns an exceeded output limit into an incomplete result', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const discovery = await discover(repo, { limits: { maxOutputBytes: 8 } });
    expect(discovery.complete).toBe(false);
    expect(discovery.issues.some((issue) => issue.reason === 'limit-exceeded')).toBe(true);
    expect(evaluateGitEligibility(null, discovery).kind).toBe('held');
  });

  it('turns an exceeded traversal limit into an incomplete result, never a plain folder', async () => {
    const root = fixture.path('plain');
    for (const dir of ['a', 'b', 'c', 'd']) fixture.write(join(root, dir, 'x.md'), 'x');
    const limited = await discover(root, { limits: { maxDirectories: 3 } });
    expect(limited.complete).toBe(false);
    expect(limited.issues).toEqual([
      { reason: 'limit-exceeded', absPath: join(root, 'c'), detail: 'directory count' },
    ]);
    expect(evaluateGitEligibility(null, limited).kind).toBe('held');
    const unlimited = await discover(root);
    expect(unlimited.complete).toBe(true);
  });

  it('turns an exceeded repository count into an incomplete result', async () => {
    const root = fixture.path('workspace');
    fixture.initRepo(join(root, 'a'));
    fixture.initRepo(join(root, 'b'));
    const discovery = await discover(root, { limits: { maxRepositories: 1 } });
    expect(discovery.complete).toBe(false);
    expect(discovery.issues.map((issue) => [issue.reason, issue.detail])).toEqual([
      ['limit-exceeded', 'repository count'],
    ]);
  });

  it('stops at an aborted signal with an incomplete result', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const controller = new AbortController();
    controller.abort();
    const discovery = await discover(repo, { signal: controller.signal });
    expect(discovery.complete).toBe(false);
    expect(discovery.issues.map((issue) => issue.reason)).toEqual(['aborted']);
  });

  it('never descends into .git directories or follows directory symlinks', async () => {
    const root = fixture.path('workspace');
    const outside = fixture.initRepo(fixture.path('outside'));
    mkdirSync(root, { recursive: true });
    fixture.write(join(root, 'a.md'), 'a');
    symlinkSync(outside, join(root, 'linked'), 'dir');
    const repo = fixture.initRepo(join(root, 'repo'));
    fixture.initRepo(join(repo, '.git', 'smuggled'));
    const discovery = await discover(root);
    expect(discovery.complete).toBe(true);
    expect(discovery.associations.map((a) => a.coverageRoot)).toEqual(['repo']);
  });

  it('skips repositories inside excluded directories and lists the excluded directories', async () => {
    const root = fixture.path('workspace');
    fixture.initRepo(join(root, 'kept'));
    fixture.initRepo(join(root, 'archive', 'old'));
    const discovery = await discover(root, { isDirExcluded: (rel) => rel === 'archive' });
    expect(discovery.associations.map((a) => a.coverageRoot)).toEqual(['kept']);
    expect(discovery.excludedDirectories).toEqual(['archive']);
  });

  describe('submodules', () => {
    let parent: string;

    beforeEach(() => {
      const source = fixture.initRepo(fixture.path('source'));
      parent = fixture.initRepo(fixture.path('parent'));
      fixture.git(parent, ['submodule', 'add', '-q', source, 'mods/sm']);
      fixture.commit(parent, 'add submodule');
    });

    it('detects an initialized submodule from parent metadata and does not offer it as an association', async () => {
      const discovery = await discover(parent);
      expect(discovery.complete).toBe(true);
      expect(discovery.associations.map((a) => a.coverageRoot)).toEqual(['']);
      expect(discovery.submodules).toEqual([
        {
          path: 'mods/sm',
          containsRoot: false,
          parentWorktreeRoot: parent,
          parentGitDir: join(parent, '.git'),
          pathInParent: 'mods/sm',
          state: 'initialized',
          indexGitlink: true,
          treeGitlink: true,
          declared: true,
        },
      ]);
      expect(evaluateGitEligibility(null, discovery)).toMatchObject({
        kind: 'held',
        reasons: [
          { kind: 'submodule-unsupported' },
          { kind: 'selection-required', cause: 'no-policy' },
        ],
      });
    });

    it('detects a deinitialized submodule that has no .git entry left', async () => {
      fixture.git(parent, ['submodule', 'deinit', '-q', '-f', 'mods/sm']);
      const discovery = await discover(parent);
      expect(discovery.complete).toBe(true);
      expect(discovery.submodules.map((s) => [s.path, s.state])).toEqual([
        ['mods/sm', 'uninitialized'],
      ]);
    });

    it('refuses a binding root inside an initialized submodule', async () => {
      const discovery = await discover(join(parent, 'mods', 'sm'));
      expect(discovery.complete).toBe(true);
      expect(discovery.submodules).toMatchObject([
        {
          path: '',
          containsRoot: true,
          parentWorktreeRoot: parent,
          pathInParent: 'mods/sm',
          state: 'initialized',
        },
      ]);
      expect(evaluateGitEligibility(null, discovery).kind).toBe('held');
    });

    it('refuses a binding root inside a deinitialized submodule directory', async () => {
      fixture.git(parent, ['submodule', 'deinit', '-q', '-f', 'mods/sm']);
      const root = join(parent, 'mods', 'sm', 'inner');
      mkdirSync(root, { recursive: true });
      const discovery = await discover(root);
      expect(discovery.submodules).toMatchObject([
        { path: '', containsRoot: true, pathInParent: 'mods/sm', state: 'uninitialized' },
      ]);
      expect(discovery.associations.map((a) => a.relation)).toEqual(['enclosing']);
    });

    it('does not block on a completely excluded submodule', async () => {
      const discovery = await discover(parent, { isDirExcluded: (rel) => rel === 'mods' });
      expect(discovery.complete).toBe(true);
      expect(discovery.submodules).toEqual([]);
      expect(discovery.associations.map((a) => a.coverageRoot)).toEqual(['']);
    });

    it('reports a declaration without any gitlink as ambiguous', async () => {
      fixture.git(parent, ['rm', '-q', '--cached', 'mods/sm']);
      rmSync(join(parent, 'mods', 'sm'), { recursive: true, force: true });
      fixture.git(parent, ['commit', '-q', '-m', 'drop gitlink, keep declaration']);
      const discovery = await discover(parent);
      expect(discovery.complete).toBe(true);
      expect(discovery.submodules).toMatchObject([
        {
          path: 'mods/sm',
          state: 'ambiguous',
          indexGitlink: false,
          treeGitlink: false,
          declared: true,
        },
      ]);
      expect(evaluateGitEligibility(null, discovery)).toMatchObject({
        kind: 'held',
        reasons: [
          { kind: 'submodule-unsupported', finding: { state: 'ambiguous' } },
          { kind: 'selection-required', cause: 'no-policy' },
        ],
      });
    });

    it('reports a gitlink without a declaration as unverified coverage', async () => {
      const embedded = fixture.initRepo(join(parent, 'embedded'));
      fixture.git(parent, ['add', 'embedded']);
      fixture.git(parent, ['commit', '-q', '-m', 'embed']);
      const discovery = await discover(parent);
      expect(discovery.complete).toBe(false);
      expect(discovery.issues).toEqual([
        {
          reason: 'submodule-metadata-disagreement',
          absPath: embedded,
          detail: 'gitlink without a .gitmodules declaration',
        },
      ]);
    });

    it('treats an untracked nested repository as an independent child, not a submodule', async () => {
      fixture.write(join(parent, '.gitignore'), 'vendor/\n');
      fixture.commit(parent, 'ignore vendor');
      fixture.initRepo(join(parent, 'vendor', 'tool'));
      const discovery = await discover(parent);
      expect(discovery.complete).toBe(true);
      expect(discovery.associations.map((a) => [a.coverageRoot, a.relation])).toEqual([
        ['', 'root'],
        ['vendor/tool', 'child'],
      ]);
      expect(discovery.submodules.map((s) => s.path)).toEqual(['mods/sm']);
    });

    it('treats a linked worktree inside the parent as a worktree, not a submodule', async () => {
      fixture.write(join(parent, '.gitignore'), 'trees/\n');
      fixture.commit(parent, 'ignore trees');
      fixture.git(parent, ['worktree', 'add', '-q', '-b', 'side', join(parent, 'trees', 'side')]);
      const discovery = await discover(parent, { isDirExcluded: (rel) => rel === 'mods' });
      expect(discovery.complete).toBe(true);
      expect(discovery.associations.map((a) => [a.coverageRoot, a.layout])).toEqual([
        ['', 'main'],
        ['trees/side', 'linked-worktree'],
      ]);
    });
  });

  it('records a moved-away repository as absent from a complete fresh discovery', async () => {
    const root = fixture.path('workspace');
    const child = fixture.initRepo(join(root, 'child'));
    renameSync(child, fixture.path('elsewhere'));
    const discovery = await discover(root);
    expect(discovery).toMatchObject({ complete: true, associations: [] });
  });

  it('reads a reftable repository through Git', async (context) => {
    if (!gitSupportsReftable(fixture)) {
      context.skip(`git ${git.version} predates reftable support (needs 2.45)`);
    }
    const repo = fixture.path('reftable');
    mkdirSync(repo);
    fixture.git(repo, ['init', '-q', '--ref-format=reftable', '-b', 'main']);
    fixture.commit(repo, 'initial', { 'a.md': 'a' });
    const discovery = await discover(repo);
    expect(discovery.associations[0]).toMatchObject({
      refStorage: 'reftable',
      head: { kind: 'branch', ref: 'refs/heads/main', resolved: true },
    });
  });
});
