import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type DiscoverGitCoverageOptions,
  discoverGitCoverage,
  type GitCoverageDiscovery,
} from './discovery.ts';
import { createGitFixture, type GitFixture } from './git-fixture.test-helper.ts';
import type { TrustedGit } from './git-read.ts';
import {
  confirmBranchSelection,
  evaluateGitEligibility,
  type GitAssociationPolicy,
  type GitAssociationProposal,
  type GitBindingPolicy,
  type GitBranchSelection,
  type GitHoldReason,
  type GitSelectionBlocker,
  type GitSelectionProblem,
  parseGitBindingPolicy,
  proposeBranchSelection,
} from './policy.ts';

describe('git binding policy', () => {
  let fixture: GitFixture;
  let git: TrustedGit;
  let ids: number;

  beforeEach(async () => {
    fixture = createGitFixture();
    git = await fixture.trustedGit();
    ids = 0;
  });

  afterEach(() => {
    fixture.cleanup();
  });

  const discover = (root: string, options: DiscoverGitCoverageOptions = {}) =>
    discoverGitCoverage(root, { git: { kind: 'available', git }, ...options });

  const confirm = (
    discovery: GitCoverageDiscovery,
    selections: readonly GitBranchSelection[],
    previous: GitBindingPolicy | null = null,
  ): GitBindingPolicy => {
    const result = confirmBranchSelection(discovery, selections, {
      previous,
      newAssociationId: () => `association-${++ids}`,
    });
    if (result.kind !== 'confirmed') throw new Error(JSON.stringify(result.problems));
    return result.policy;
  };

  const confirmSuggested = (discovery: GitCoverageDiscovery): GitBindingPolicy => {
    const proposal = proposeBranchSelection(discovery);
    expect(proposal.confirmable).toBe(true);
    return confirm(
      discovery,
      proposal.associations.map((association) => ({
        coverageRoot: association.coverageRoot,
        branchRef: association.suggestedRef ?? '',
      })),
    );
  };

  it('holds a Git-managed binding without a policy until the branch is confirmed', async () => {
    const repo = fixture.initRepo(fixture.path('repo'), { branch: 'trunk' });
    const discovery = await discover(repo);
    expect(evaluateGitEligibility(null, discovery)).toEqual({
      kind: 'held',
      reasons: [{ kind: 'selection-required', cause: 'no-policy', coverageRoot: null }],
      updatedPolicy: null,
    });
    const proposal = proposeBranchSelection(discovery);
    expect(proposal.associations.map((a) => a.suggestedRef)).toEqual(['refs/heads/trunk']);
    const policy = confirmSuggested(discovery);
    expect(policy).toMatchObject({
      version: 1,
      revision: 1,
      associations: [
        {
          id: 'association-1',
          coverageRoot: '',
          branchRef: 'refs/heads/trunk',
          hasResolvedCommit: true,
          worktreeRoot: repo,
        },
      ],
    });
    expect(evaluateGitEligibility(policy, await discover(repo))).toEqual({
      kind: 'eligible',
      updatedPolicy: null,
    });
  });

  it('holds a switch to another branch at the same commit and stays eligible after a new commit', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const policy = confirmSuggested(await discover(repo));

    fixture.commit(repo, 'more', { 'b.md': 'b' });
    expect((await discover(repo)).associations[0]?.head).toMatchObject({ resolved: true });
    expect(evaluateGitEligibility(policy, await discover(repo)).kind).toBe('eligible');

    fixture.git(repo, ['switch', '-q', '-c', 'twin']);
    const switched = await discover(repo);
    expect(fixture.git(repo, ['rev-parse', 'main']).trim()).toBe(
      fixture.git(repo, ['rev-parse', 'twin']).trim(),
    );
    const mismatch: GitHoldReason = {
      kind: 'branch-mismatch',
      coverageRoot: '',
      expectedRef: 'refs/heads/main',
      actualRef: 'refs/heads/twin',
    };
    expect(evaluateGitEligibility(policy, switched)).toEqual({
      kind: 'held',
      reasons: [mismatch],
      updatedPolicy: null,
    });

    fixture.git(repo, ['switch', '-q', 'main']);
    expect(evaluateGitEligibility(policy, await discover(repo)).kind).toBe('eligible');
  });

  it('holds a detached HEAD even at the selected commit', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const policy = confirmSuggested(await discover(repo));
    fixture.git(repo, ['switch', '-q', '--detach', 'main']);
    expect(evaluateGitEligibility(policy, await discover(repo))).toMatchObject({
      kind: 'held',
      reasons: [{ kind: 'detached', coverageRoot: '', expectedRef: 'refs/heads/main' }],
    });
  });

  it('offers nothing to select on a detached repository, and a selection of any branch is rejected', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    fixture.git(repo, ['switch', '-q', '--detach']);
    const discovery = await discover(repo);
    const detachedBlocker: GitSelectionBlocker = { kind: 'detached', coverageRoot: '' };
    const detachedProposal: GitAssociationProposal = {
      coverageRoot: '',
      relation: 'root',
      layout: 'main',
      worktreeRoot: repo,
      head: { kind: 'detached' },
      suggestedRef: null,
      selectableRefs: [],
    };
    expect(proposeBranchSelection(discovery)).toEqual({
      confirmable: true,
      blockers: [detachedBlocker],
      associations: [detachedProposal],
    });
    expect(
      confirmBranchSelection(discovery, [{ coverageRoot: '', branchRef: 'refs/heads/main' }]),
    ).toEqual({
      kind: 'rejected',
      problems: [{ kind: 'ref-not-found', coverageRoot: '', branchRef: 'refs/heads/main' }],
    });
  });

  it.each([
    ['a no-break space', 'docs draft'],
    ['an ideographic space', 'docs　draft'],
  ])('confirms a checked-out branch whose name holds %s', async (_label, name) => {
    const repo = fixture.initRepo(fixture.path('repo'));
    fixture.git(repo, ['checkout', '-q', '-b', name]);
    const discovery = await discover(repo);
    expect(proposeBranchSelection(discovery).associations[0]?.selectableRefs).toEqual([
      `refs/heads/${name}`,
    ]);
    expect(
      confirmBranchSelection(discovery, [{ coverageRoot: '', branchRef: `refs/heads/${name}` }]),
    ).toMatchObject({
      kind: 'confirmed',
      policy: { associations: [{ coverageRoot: '', branchRef: `refs/heads/${name}` }] },
    });
  });

  it('offers only the checked-out branch, so a branch that is not checked out is rejected', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    fixture.git(repo, ['branch', 'notes']);
    const discovery = await discover(repo);
    expect(proposeBranchSelection(discovery).associations[0]?.selectableRefs).toEqual([
      'refs/heads/main',
    ]);
    expect(
      confirmBranchSelection(discovery, [{ coverageRoot: '', branchRef: 'refs/heads/notes' }]),
    ).toEqual({
      kind: 'rejected',
      problems: [{ kind: 'ref-not-found', coverageRoot: '', branchRef: 'refs/heads/notes' }],
    });
    const policy = confirm(discovery, [{ coverageRoot: '', branchRef: 'refs/heads/main' }]);
    fixture.git(repo, ['switch', '-q', 'notes']);
    expect(evaluateGitEligibility(policy, await discover(repo))).toMatchObject({
      kind: 'held',
      reasons: [
        { kind: 'branch-mismatch', expectedRef: 'refs/heads/main', actualRef: 'refs/heads/notes' },
      ],
    });
  });

  it('allows an initial unborn branch, records its first commit, then holds when the established ref disappears', async () => {
    const repo = fixture.initRepo(fixture.path('repo'), { commit: false });
    const unborn = await discover(repo);
    expect(unborn.associations[0]?.head).toEqual({
      kind: 'branch',
      ref: 'refs/heads/main',
      resolved: false,
    });
    const initial = confirmSuggested(unborn);
    expect(initial.associations[0]?.hasResolvedCommit).toBe(false);
    expect(evaluateGitEligibility(initial, unborn)).toEqual({
      kind: 'eligible',
      updatedPolicy: null,
    });

    fixture.commit(repo, 'first', { 'a.md': 'a' });
    const established = evaluateGitEligibility(initial, await discover(repo));
    expect(established.kind).toBe('eligible');
    const updated = established.updatedPolicy;
    expect(updated?.associations[0]?.hasResolvedCommit).toBe(true);
    expect(updated?.revision).toBe(initial.revision);
    if (updated === null) return;

    fixture.git(repo, ['update-ref', '-d', 'refs/heads/main']);
    const deleted = await discover(repo);
    expect(deleted.associations[0]?.head).toEqual({
      kind: 'branch',
      ref: 'refs/heads/main',
      resolved: false,
    });
    expect(evaluateGitEligibility(updated, deleted)).toEqual({
      kind: 'held',
      reasons: [
        { kind: 'established-ref-missing', coverageRoot: '', expectedRef: 'refs/heads/main' },
      ],
      updatedPolicy: null,
    });
    expect(evaluateGitEligibility(initial, deleted).kind).toBe('eligible');
  });

  it('rejects selections that do not cover exactly the discovered associations', async () => {
    const root = fixture.path('workspace');
    fixture.initRepo(join(root, 'a'));
    fixture.initRepo(join(root, 'b'));
    const discovery = await discover(root);
    const result = confirmBranchSelection(discovery, [
      { coverageRoot: 'a', branchRef: 'refs/heads/main' },
      { coverageRoot: 'a', branchRef: 'refs/heads/main' },
      { coverageRoot: 'c', branchRef: 'refs/heads/main' },
    ]);
    const coverageProblems: GitSelectionProblem[] = [
      { kind: 'duplicate-selection', coverageRoot: 'a' },
      { kind: 'unknown-coverage', coverageRoot: 'c' },
      { kind: 'missing-selection', coverageRoot: 'b' },
    ];
    expect(result).toEqual({ kind: 'rejected', problems: coverageProblems });
    expect(
      confirmBranchSelection(discovery, [
        { coverageRoot: 'a', branchRef: 'main' },
        { coverageRoot: 'b', branchRef: 'refs/heads/absent' },
      ]),
    ).toEqual({
      kind: 'rejected',
      problems: [
        { kind: 'invalid-ref', coverageRoot: 'a', branchRef: 'main' },
        { kind: 'ref-not-found', coverageRoot: 'b', branchRef: 'refs/heads/absent' },
      ],
    });
  });

  it('refuses confirmation while a submodule intersects coverage', async () => {
    const source = fixture.initRepo(fixture.path('source'));
    const parent = fixture.initRepo(fixture.path('parent'));
    fixture.git(parent, ['submodule', 'add', '-q', source, 'sm']);
    fixture.commit(parent, 'sm');
    const discovery = await discover(parent);
    const proposal = proposeBranchSelection(discovery);
    expect(proposal.confirmable).toBe(false);
    expect(proposal.blockers.map((blocker) => blocker.kind)).toEqual(['submodule']);
    expect(
      confirmBranchSelection(discovery, [{ coverageRoot: '', branchRef: 'refs/heads/main' }]),
    ).toMatchObject({
      kind: 'rejected',
      problems: [{ kind: 'blocked', blocker: { kind: 'submodule' } }],
    });
  });

  it('holds every repository when any one of several switches, and resumes only when all return', async () => {
    const root = fixture.path('workspace');
    const a = fixture.initRepo(join(root, 'a'));
    const b = fixture.initRepo(join(root, 'b'));
    fixture.write(join(root, 'outside-any-repo.md'), 'loose');
    const policy = confirmSuggested(await discover(root));

    fixture.git(a, ['switch', '-q', '-c', 'other']);
    fixture.git(b, ['switch', '-q', '-c', 'other']);
    expect(evaluateGitEligibility(policy, await discover(root))).toMatchObject({
      kind: 'held',
      reasons: [
        { kind: 'branch-mismatch', coverageRoot: 'a' },
        { kind: 'branch-mismatch', coverageRoot: 'b' },
      ],
    });
    fixture.git(a, ['switch', '-q', 'main']);
    expect(evaluateGitEligibility(policy, await discover(root))).toMatchObject({
      kind: 'held',
      reasons: [{ kind: 'branch-mismatch', coverageRoot: 'b' }],
    });
    fixture.git(b, ['switch', '-q', 'main']);
    expect(evaluateGitEligibility(policy, await discover(root)).kind).toBe('eligible');
  });

  it('holds a linked worktree switch while its main worktree is unchanged', async () => {
    const root = fixture.path('workspace');
    const main = fixture.initRepo(join(root, 'main'));
    const linked = join(root, 'linked');
    fixture.git(main, ['worktree', 'add', '-q', '-b', 'side', linked]);
    const policy = confirmSuggested(await discover(root));
    fixture.git(linked, ['switch', '-q', '-c', 'side-two']);
    expect(evaluateGitEligibility(policy, await discover(root))).toMatchObject({
      kind: 'held',
      reasons: [
        { kind: 'branch-mismatch', coverageRoot: 'linked', actualRef: 'refs/heads/side-two' },
      ],
    });
  });

  it('requires selection for a new child repository', async () => {
    const root = fixture.path('workspace');
    fixture.initRepo(join(root, 'a'));
    const policy = confirmSuggested(await discover(root));
    fixture.initRepo(join(root, 'fresh'), { commit: false });
    expect(evaluateGitEligibility(policy, await discover(root))).toEqual({
      kind: 'held',
      reasons: [{ kind: 'selection-required', cause: 'new-coverage', coverageRoot: 'fresh' }],
      updatedPolicy: null,
    });
  });

  it('requires selection for a different repository at the same path and reuses ids on reconfirmation', async () => {
    const root = fixture.path('workspace');
    const child = fixture.initRepo(join(root, 'child'));
    fixture.initRepo(join(root, 'other'));
    const policy = confirmSuggested(await discover(root));
    renameSync(child, fixture.path('retired-child'));
    fixture.initRepo(child);
    const replaced = await discover(root);
    expect(evaluateGitEligibility(policy, replaced)).toEqual({
      kind: 'held',
      reasons: [{ kind: 'selection-required', cause: 'replaced-coverage', coverageRoot: 'child' }],
      updatedPolicy: null,
    });
    const reconfirmed = confirm(
      replaced,
      [
        { coverageRoot: 'child', branchRef: 'refs/heads/main' },
        { coverageRoot: 'other', branchRef: 'refs/heads/main' },
      ],
      policy,
    );
    expect(reconfirmed.revision).toBe(policy.revision + 1);
    const idOf = (p: GitBindingPolicy, root: string) =>
      p.associations.find((association) => association.coverageRoot === root)?.id;
    expect(idOf(reconfirmed, 'other')).toBe(idOf(policy, 'other'));
    expect(idOf(reconfirmed, 'child')).not.toBe(idOf(policy, 'child'));
    expect(evaluateGitEligibility(reconfirmed, replaced).kind).toBe('eligible');
  });

  it('requires selection when a different repository starts governing the bound folder', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const root = join(repo, 'notes');
    fixture.commit(repo, 'notes', { 'notes/a.md': 'a' });
    const policy = confirmSuggested(await discover(root));
    expect(policy.associations[0]?.worktreeRoot).toBe(repo);
    fixture.initRepo(root);
    expect(evaluateGitEligibility(policy, await discover(root))).toEqual({
      kind: 'held',
      reasons: [
        { kind: 'selection-required', cause: 'governing-repository-changed', coverageRoot: '' },
      ],
      updatedPolicy: null,
    });
  });

  it('accepts a rewritten .git pointer with the same target and rejects a retargeted one', async () => {
    const root = fixture.path('workspace');
    const main = fixture.initRepo(join(root, 'main'));
    const one = join(root, 'one');
    const two = join(root, 'two');
    fixture.git(main, ['worktree', 'add', '-q', '-b', 'one', one]);
    fixture.git(main, ['worktree', 'add', '-q', '-b', 'two', two]);
    const policy = confirmSuggested(await discover(root));
    const pointer = join(one, '.git');
    const original = readFileSync(pointer, 'utf8');
    rmSync(pointer);
    writeFileSync(pointer, original);
    expect(evaluateGitEligibility(policy, await discover(root)).kind).toBe('eligible');

    writeFileSync(pointer, readFileSync(join(two, '.git'), 'utf8'));
    expect(evaluateGitEligibility(policy, await discover(root))).toMatchObject({
      kind: 'held',
      reasons: [{ kind: 'selection-required', cause: 'replaced-coverage', coverageRoot: 'one' }],
    });
  });

  it('reports an approved repository as unavailable and resumes when the same repository returns', async () => {
    const root = fixture.path('workspace');
    const child = fixture.initRepo(join(root, 'child'));
    const policy = confirmSuggested(await discover(root));
    const parked = fixture.path('parked');
    renameSync(child, parked);
    expect(evaluateGitEligibility(policy, await discover(root))).toEqual({
      kind: 'held',
      reasons: [
        { kind: 'repository-unavailable', coverageRoot: 'child', expectedRef: 'refs/heads/main' },
      ],
      updatedPolicy: null,
    });
    renameSync(parked, child);
    expect(evaluateGitEligibility(policy, await discover(root)).kind).toBe('eligible');
  });

  it('requires explicit confirmation to convert a vanished repository area to a plain folder', async () => {
    const root = fixture.path('workspace');
    const child = fixture.initRepo(join(root, 'child'));
    const policy = confirmSuggested(await discover(root));
    renameSync(child, fixture.path('gone'));
    mkdirSync(child);
    const plain = await discover(root);
    expect(evaluateGitEligibility(policy, plain).kind).toBe('held');
    const plainPolicy = confirm(plain, [], policy);
    expect(plainPolicy).toMatchObject({ revision: 2, associations: [] });
    expect(evaluateGitEligibility(plainPolicy, plain).kind).toBe('eligible');
  });

  it('requires confirmation when a scope change excludes an approved repository', async () => {
    const root = fixture.path('workspace');
    fixture.initRepo(join(root, 'kept'));
    fixture.initRepo(join(root, 'archive', 'old'));
    const policy = confirmSuggested(await discover(root));
    const narrowed = await discover(root, { isDirExcluded: (rel) => rel === 'archive' });
    expect(evaluateGitEligibility(policy, narrowed)).toEqual({
      kind: 'held',
      reasons: [
        { kind: 'selection-required', cause: 'removed-coverage', coverageRoot: 'archive/old' },
      ],
      updatedPolicy: null,
    });
  });

  it('requires selection when a repository newly governs a previously plain binding', async () => {
    const root = fixture.path('plain');
    fixture.write(join(root, 'a.md'), 'a');
    const plain = await discover(root);
    const plainPolicy = confirm(plain, []);
    expect(evaluateGitEligibility(plainPolicy, plain).kind).toBe('eligible');
    fixture.initRepo(root);
    expect(evaluateGitEligibility(plainPolicy, await discover(root))).toMatchObject({
      kind: 'held',
      reasons: [{ kind: 'selection-required', cause: 'new-coverage', coverageRoot: '' }],
    });
  });

  it('never treats an incomplete discovery as eligible or as a removal', async () => {
    const root = fixture.path('workspace');
    fixture.initRepo(join(root, 'child'));
    const policy = confirmSuggested(await discover(root));
    const limited = await discover(root, { limits: { maxOutputBytes: 8 } });
    const verdict = evaluateGitEligibility(policy, limited);
    expect(verdict.kind).toBe('held');
    if (verdict.kind !== 'held') return;
    expect(verdict.reasons.every((reason) => reason.kind === 'unverified')).toBe(true);
    expect(verdict.updatedPolicy).toBeNull();
  });

  it('round-trips a persisted policy and rejects corrupt records', async () => {
    const root = fixture.path('workspace');
    fixture.initRepo(join(root, 'child'));
    const policy = confirmSuggested(await discover(root));
    const restored = parseGitBindingPolicy(JSON.parse(JSON.stringify(policy)));
    expect(restored).toEqual(policy);
    expect(parseGitBindingPolicy({ ...policy, version: 2 })).toBeNull();
    expect(parseGitBindingPolicy({ ...policy, revision: 0 })).toBeNull();
    const [association] = policy.associations;
    if (association === undefined) throw new Error('expected an association');
    const shortRef: GitAssociationPolicy = { ...association, branchRef: 'main' };
    expect(parseGitBindingPolicy({ ...policy, associations: [shortRef] })).toBeNull();
    expect(
      parseGitBindingPolicy({
        ...policy,
        associations: [
          { ...association, identity: { ...association.identity, gitDir: { dev: 1, ino: 2 } } },
        ],
      }),
    ).toBeNull();
    expect(
      parseGitBindingPolicy({
        ...policy,
        associations: [association, { ...association, id: 'other' }],
      }),
    ).toBeNull();
  });
});
