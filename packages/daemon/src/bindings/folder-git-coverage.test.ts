import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CloudFolderBranchProposal,
  CloudFolderGitCoverage,
  CloudFolderSafety,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  createGitFixture,
  type GitFixture,
  gitSupportsReftable,
} from '../git-coverage/git-fixture.test-helper.ts';
import type { TrustedGit } from '../git-coverage/git-read.ts';
import {
  discoverFolderBranches,
  folderRelayArgsValid,
  isPlainFolder,
  normalizeConfirmBranchesResult,
  normalizeGitCoverageResult,
  parseBranchProposal,
  parseConfirmBranchesRequest,
  selectionsForReport,
  withUnfinishedOperations,
} from './folder-git-coverage.ts';

const URL_A = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const REVISION = 'a'.repeat(64);

const STATUS: CloudFolderSafety = {
  bindingId: 'binding-1',
  generation: 7,
  phase: 'paused',
  holds: [{ kind: 'branch-selection-required', since: 1, detail: { source: 'git-coverage' } }],
  rescanRequired: false,
};

function rawAssociation(overrides: Record<string, unknown> = {}) {
  return {
    coverageRoot: '',
    relation: 'root',
    layout: 'main',
    worktreeRoot: '/Users/me/Notes',
    head: { kind: 'branch', ref: 'refs/heads/work', resolved: true },
    suggestedRef: 'refs/heads/work',
    selectableRefs: ['refs/heads/main', 'refs/heads/work'],
    ...overrides,
  };
}

function rawReport(overrides: Record<string, unknown> = {}) {
  return {
    coverageRevision: REVISION,
    policyRevision: 2,
    policyState: 'confirmed',
    policy: {
      revision: 2,
      associations: [
        {
          id: 'assoc-1',
          coverageRoot: '',
          layout: 'main',
          worktreeRoot: '/Users/me/Notes',
          branchRef: 'refs/heads/main',
          hasResolvedCommit: true,
        },
      ],
    },
    discovery: {
      rootPath: '/Users/me/Notes',
      complete: true,
      issues: [],
      associations: [],
      submodules: [],
      excludedDirectories: [],
    },
    proposal: { confirmable: true, associations: [rawAssociation()], blockers: [] },
    eligibility: {
      kind: 'held',
      reasons: [],
      associations: [
        {
          coverageRoot: '',
          state: 'branch-mismatch',
          expectedRef: 'refs/heads/main',
          actualRef: 'refs/heads/work',
          cause: null,
          path: null,
        },
      ],
    },
    ...overrides,
  };
}

function coverageOf(proposal: CloudFolderBranchProposal): CloudFolderGitCoverage {
  return {
    ...proposal,
    coverageRevision: REVISION,
    policyRevision: 0,
    policyState: 'none',
    eligibility: 'held',
    associations: [],
  };
}

function repository(coverageRoot: string, worktreeRoot: string, refs: readonly string[]) {
  return {
    coverageRoot,
    relation: 'child' as const,
    layout: 'main' as const,
    worktreeRoot,
    head: { kind: 'branch' as const, ref: refs[0] ?? 'refs/heads/main', resolved: true },
    suggestedRef: refs[0] ?? null,
    chosenRef: null,
    selectableRefs: refs,
    omittedRefs: 0,
  };
}

describe('Git coverage answers from the folder host', () => {
  test('a raw report becomes the view, with each repository carrying its confirmed branch', () => {
    const result = normalizeGitCoverageResult({ ok: true, status: STATUS, report: rawReport() });
    expect(result).toEqual({
      ok: true,
      status: STATUS,
      coverage: {
        confirmable: true,
        repositories: [
          {
            coverageRoot: '',
            relation: 'root',
            layout: 'main',
            worktreeRoot: '/Users/me/Notes',
            head: { kind: 'branch', ref: 'refs/heads/work', resolved: true },
            suggestedRef: 'refs/heads/work',
            chosenRef: 'refs/heads/main',
            selectableRefs: ['refs/heads/main', 'refs/heads/work'],
            omittedRefs: 0,
          },
        ],
        blockers: [],
        coverageRevision: REVISION,
        policyRevision: 2,
        policyState: 'confirmed',
        eligibility: 'held',
        associations: [
          {
            coverageRoot: '',
            state: 'branch-mismatch',
            expectedRef: 'refs/heads/main',
            actualRef: 'refs/heads/work',
            cause: null,
            path: null,
          },
        ],
      },
    });
  });

  test('a refusal keeps its typed reason, message and status, and an unknown reason reads as unreadable', () => {
    expect(
      normalizeGitCoverageResult({
        ok: false,
        reason: 'root-unavailable',
        message: 'the bound folder is missing or replaced',
        status: STATUS,
      }),
    ).toEqual({
      ok: false,
      reason: 'root-unavailable',
      message: 'the bound folder is missing or replaced',
      status: STATUS,
    });
    expect(
      normalizeGitCoverageResult({ ok: false, reason: 'made-up', message: 'x', status: STATUS }),
    ).toMatchObject({ ok: false, reason: 'unreadable-answer', status: STATUS });
  });

  test('a success without a readable report or status is unreadable, not a partial view', () => {
    expect(
      normalizeGitCoverageResult({ ok: true, status: STATUS, report: { coverageRevision: 1 } }),
    ).toMatchObject({ ok: false, reason: 'unreadable-answer', status: STATUS });
    expect(normalizeGitCoverageResult({ ok: true, report: rawReport() })).toMatchObject({
      ok: false,
      reason: 'unreadable-answer',
      status: null,
    });
    expect(normalizeGitCoverageResult('nope')).toMatchObject({
      ok: false,
      reason: 'unreadable-answer',
    });
  });

  test('a repository with too many branches keeps the suggested and chosen ones and counts the rest', () => {
    const refs = Array.from({ length: 520 }, (_, index) => `refs/heads/b${index}`);
    const result = normalizeGitCoverageResult({
      ok: true,
      status: STATUS,
      report: rawReport({
        policy: {
          revision: 2,
          associations: [
            {
              id: 'assoc-1',
              coverageRoot: '',
              layout: 'main',
              worktreeRoot: '/Users/me/Notes',
              branchRef: 'refs/heads/b515',
              hasResolvedCommit: true,
            },
          ],
        },
        proposal: {
          confirmable: true,
          associations: [rawAssociation({ suggestedRef: 'refs/heads/b510', selectableRefs: refs })],
          blockers: [],
        },
      }),
    });
    if (!result.ok) throw new Error('expected a readable coverage');
    const [repo] = result.coverage.repositories;
    expect(repo?.selectableRefs).toHaveLength(500);
    expect(repo?.omittedRefs).toBe(20);
    expect(repo?.selectableRefs).toContain('refs/heads/b510');
    expect(repo?.selectableRefs).toContain('refs/heads/b515');
    expect(repo?.selectableRefs).not.toContain('refs/heads/b519');
  });

  test('a repository within the budget lists every branch and omits none', () => {
    const refs = Array.from({ length: 30 }, (_, index) => `refs/heads/b${index}`);
    const result = normalizeGitCoverageResult({
      ok: true,
      status: STATUS,
      report: rawReport({
        proposal: {
          confirmable: true,
          associations: [rawAssociation({ selectableRefs: refs })],
          blockers: [],
        },
      }),
    });
    if (!result.ok) throw new Error('expected a readable coverage');
    expect(result.coverage.repositories[0]?.selectableRefs).toEqual(refs);
    expect(result.coverage.repositories[0]?.omittedRefs).toBe(0);
  });
});

describe('a branch confirmation request', () => {
  const valid = {
    bindingId: 'binding-1',
    generation: 7,
    coverageRevision: REVISION,
    selections: [{ coverageRoot: '', branchRef: 'refs/heads/work' }],
  };

  test('a well-formed request is read field by field', () => {
    expect(parseConfirmBranchesRequest(valid)).toEqual(valid);
    expect(parseConfirmBranchesRequest({ ...valid, selections: [] })).toEqual({
      ...valid,
      selections: [],
    });
  });

  test.each([
    ['a blank binding id', { ...valid, bindingId: '  ' }],
    ['a negative generation', { ...valid, generation: -1 }],
    ['a fractional generation', { ...valid, generation: 1.5 }],
    ['an empty coverage revision', { ...valid, coverageRevision: '' }],
    ['an overlong coverage revision', { ...valid, coverageRevision: 'r'.repeat(129) }],
    ['an empty branch', { ...valid, selections: [{ coverageRoot: '', branchRef: '' }] }],
    ['a selection without a root', { ...valid, selections: [{ branchRef: 'refs/heads/x' }] }],
    [
      'too many selections',
      {
        ...valid,
        selections: Array.from({ length: 257 }, (_, i) => ({
          coverageRoot: `r${i}`,
          branchRef: 'refs/heads/x',
        })),
      },
    ],
    ['selections that are not a list', { ...valid, selections: 'refs/heads/x' }],
  ])('%s is refused', (_label, request) => {
    expect(parseConfirmBranchesRequest(request)).toBeNull();
  });
});

describe('branch confirmation answers from the folder host', () => {
  test('a success carries the status and the new policy revision', () => {
    expect(normalizeConfirmBranchesResult({ ok: true, status: STATUS, policyRevision: 3 })).toEqual(
      { ok: true, status: STATUS, policyRevision: 3 },
    );
  });

  test('a rejected selection names each problem, taking a blocked repository from its blocker', () => {
    expect(
      normalizeConfirmBranchesResult({
        ok: false,
        reason: 'selection-rejected',
        message: 'the branch selection cannot be confirmed',
        status: STATUS,
        problems: [
          { kind: 'blocked', blocker: { kind: 'detached', coverageRoot: 'docs' } },
          { kind: 'ref-not-found', coverageRoot: '', branchRef: 'refs/heads/gone' },
          { kind: 'not-a-problem', coverageRoot: '' },
        ],
      }),
    ).toEqual({
      ok: false,
      reason: 'selection-rejected',
      message: 'the branch selection cannot be confirmed',
      status: STATUS,
      problems: [
        { kind: 'blocked', coverageRoot: 'docs', branchRef: null },
        { kind: 'ref-not-found', coverageRoot: '', branchRef: 'refs/heads/gone' },
      ],
      coverageRevision: null,
    });
  });

  test('a coverage change carries the fingerprint now on disk', () => {
    expect(
      normalizeConfirmBranchesResult({
        ok: false,
        reason: 'coverage-changed',
        message: 'changed',
        status: STATUS,
        coverageRevision: 'b'.repeat(64),
      }),
    ).toMatchObject({ reason: 'coverage-changed', coverageRevision: 'b'.repeat(64), problems: [] });
  });

  test('a success without a policy revision is unreadable', () => {
    expect(normalizeConfirmBranchesResult({ ok: true, status: STATUS })).toMatchObject({
      ok: false,
      reason: 'unreadable-answer',
    });
  });
});

describe('a branch proposal sent to the app', () => {
  const proposal: CloudFolderBranchProposal = {
    confirmable: false,
    repositories: [repository('docs', '/Users/me/Notes/docs', ['refs/heads/work'])],
    blockers: [
      { kind: 'detached', coverageRoot: 'site' },
      { kind: 'submodule', path: 'vendor/lib', containsRoot: false, state: 'initialized' },
      { kind: 'unverified', cause: 'git-unavailable', coverageRoot: null, path: '/usr/bin/git' },
    ],
  };

  test('reads back exactly as it was sent', () => {
    expect(parseBranchProposal(JSON.parse(JSON.stringify(proposal)))).toEqual(proposal);
  });

  test.each([
    [
      'a repository with an unknown relation',
      { repositories: [{ ...proposal.repositories[0], relation: 'cousin' }] },
    ],
    [
      'a repository with a negative omitted count',
      { repositories: [{ ...proposal.repositories[0], omittedRefs: -1 }] },
    ],
    ['an unknown blocker', { blockers: [{ kind: 'mystery' }] }],
    ['a missing confirmable flag', { confirmable: undefined }],
  ])('%s is refused', (_label, change) => {
    expect(parseBranchProposal({ ...proposal, ...change })).toBeNull();
  });
});

describe('the selections a new folder host can confirm', () => {
  const rootRepo = repository('', '/Users/me/Notes', ['refs/heads/work']);
  const shown: CloudFolderBranchProposal = {
    confirmable: true,
    repositories: [rootRepo, repository('docs', '/Users/me/Notes/docs', ['refs/heads/trunk'])],
    blockers: [],
  };
  const selections = [
    { coverageRoot: '', branchRef: 'refs/heads/work' },
    { coverageRoot: 'docs', branchRef: 'refs/heads/trunk' },
  ];

  test('the same repositories confirm the chosen branches', () => {
    expect(selectionsForReport(shown, selections, coverageOf(shown))).toEqual(selections);
  });

  test('a host that sees fewer of the shown repositories confirms only those', () => {
    const fewer = coverageOf({ ...shown, repositories: [rootRepo] });
    expect(selectionsForReport(shown, selections, fewer)).toEqual([selections[0]]);
  });

  test('a repository the person never saw confirms nothing', () => {
    const extra = coverageOf({
      ...shown,
      repositories: [
        ...shown.repositories,
        repository('site', '/Users/me/Notes/site', ['refs/heads/main']),
      ],
    });
    expect(selectionsForReport(shown, selections, extra)).toBeNull();
  });

  test('a repository whose worktree moved confirms nothing', () => {
    const moved = coverageOf({
      ...shown,
      repositories: [
        rootRepo,
        repository('docs', '/Users/me/Elsewhere/docs', ['refs/heads/trunk']),
      ],
    });
    expect(selectionsForReport(shown, selections, moved)).toBeNull();
  });

  test('a chosen branch the host no longer lists confirms nothing', () => {
    const renamed = coverageOf({
      ...shown,
      repositories: [rootRepo, repository('docs', '/Users/me/Notes/docs', ['refs/heads/other'])],
    });
    expect(selectionsForReport(shown, selections, renamed)).toBeNull();
  });

  test('a host that cannot confirm the coverage confirms nothing', () => {
    expect(
      selectionsForReport(shown, selections, coverageOf({ ...shown, confirmable: false })),
    ).toBeNull();
  });
});

describe('the folder relay arguments for Git coverage', () => {
  const request = {
    bindingId: 'binding-1',
    generation: 3,
    coverageRevision: REVISION,
    selections: [{ coverageRoot: '', branchRef: 'refs/heads/work' }],
  };

  test('well-formed Git coverage calls pass', () => {
    expect(folderRelayArgsValid('gitCoverage', [URL_A])).toBe(true);
    expect(folderRelayArgsValid('confirmGitCoverage', [URL_A, request])).toBe(true);
    expect(folderRelayArgsValid('branchProposal', ['/Users/me/Notes'])).toBe(true);
  });

  test('malformed Git coverage calls are refused', () => {
    expect(folderRelayArgsValid('gitCoverage', [])).toBe(false);
    expect(folderRelayArgsValid('gitCoverage', [URL_A, 'extra'])).toBe(false);
    expect(folderRelayArgsValid('confirmGitCoverage', [URL_A])).toBe(false);
    expect(
      folderRelayArgsValid('confirmGitCoverage', [URL_A, { ...request, generation: -2 }]),
    ).toBe(false);
    expect(folderRelayArgsValid('branchProposal', ['Notes'])).toBe(false);
    expect(folderRelayArgsValid('branchProposal', [42])).toBe(false);
    expect(folderRelayArgsValid('gitCoverage', 'not-a-list')).toBe(false);
  });

  test('safety calls still go through the safety validation, and other methods pass', () => {
    expect(
      folderRelayArgsValid('reconnectRoot', [URL_A, { bindingId: 'binding-1', generation: 3 }]),
    ).toBe(true);
    expect(folderRelayArgsValid('reconnectRoot', [URL_A, { bindingId: '', generation: 3 }])).toBe(
      false,
    );
    expect(folderRelayArgsValid('openFolder', [URL_A])).toBe(true);
  });
});

describe('discovering the branches of a folder before it is bound', () => {
  let fixture: GitFixture;
  let git: TrustedGit;

  beforeEach(async () => {
    fixture = createGitFixture('ok-folder-branches-');
    git = await fixture.trustedGit();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  const discover = (folder: string) =>
    discoverFolderBranches(folder, { git: { kind: 'available', git } });

  test('a folder with no Git needs no branch step', async () => {
    const folder = fixture.path('plain');
    fixture.write(join(folder, 'notes', 'a.md'), 'a');
    const found = await discover(folder);
    expect(isPlainFolder(found.proposal)).toBe(true);
    expect(found.problems([])).toEqual([]);
  });

  test('a repository offers only the branch it is on, not main, and accepts only a full selection', async () => {
    const folder = fixture.initRepo(fixture.path('repo'), { branch: 'work' });
    fixture.git(folder, ['branch', 'main']);
    const found = await discover(folder);
    expect(isPlainFolder(found.proposal)).toBe(false);
    expect(found.proposal.confirmable).toBe(true);
    expect(found.proposal.repositories).toEqual([
      expect.objectContaining({
        coverageRoot: '',
        suggestedRef: 'refs/heads/work',
        chosenRef: null,
        head: { kind: 'branch', ref: 'refs/heads/work', resolved: true },
      }),
    ]);
    expect(found.proposal.repositories[0]?.selectableRefs).toEqual(['refs/heads/work']);
    expect(found.problems([{ coverageRoot: '', branchRef: 'refs/heads/work' }])).toEqual([]);
    expect(found.problems([])).toEqual([
      { kind: 'missing-selection', coverageRoot: '', branchRef: null },
    ]);
    expect(found.problems([{ coverageRoot: '', branchRef: 'refs/heads/nope' }])).toEqual([
      { kind: 'ref-not-found', coverageRoot: '', branchRef: 'refs/heads/nope' },
    ]);
    expect(found.problems([{ coverageRoot: '', branchRef: 'refs/heads/main' }])).toEqual([
      { kind: 'ref-not-found', coverageRoot: '', branchRef: 'refs/heads/main' },
    ]);
  });

  test('a repository with a Git operation in progress cannot be confirmed and names the operation to finish first', async () => {
    const folder = fixture.initRepo(fixture.path('repo'), { branch: 'work' });
    const marker = join(folder, '.git', 'MERGE_HEAD');
    fixture.write(marker, `${'a'.repeat(40)}\n`);

    const found = await discover(folder);

    expect(withUnfinishedOperations(found)).toEqual({
      ...found.proposal,
      confirmable: false,
      blockers: [
        { kind: 'unverified', cause: 'operation-in-progress', coverageRoot: '', path: marker },
      ],
    });
    expect(found.proposal.confirmable).toBe(true);
  });

  test('a reftable repository with a cherry-pick stopped on a conflict cannot be confirmed and names the operation, which Git keeps only in its ref store', async (context) => {
    if (!gitSupportsReftable(fixture)) context.skip('this git predates the reftable format');
    const folder = fixture.path('repo');
    fixture.git(fixture.base, ['init', '-q', '--ref-format=reftable', '-b', 'work', folder]);
    fixture.commit(folder, 'one', { 'note.md': 'one\n' });
    fixture.git(folder, ['switch', '-q', '-c', 'feature']);
    fixture.commit(folder, 'feature', { 'note.md': 'feature\n' });
    fixture.git(folder, ['switch', '-q', 'work']);
    fixture.commit(folder, 'work', { 'note.md': 'work\n' });
    expect(() => fixture.git(folder, ['cherry-pick', 'feature'])).toThrow();
    const marker = join(folder, '.git', 'CHERRY_PICK_HEAD');
    expect(existsSync(marker)).toBe(false);

    const found = await discover(folder);

    expect(withUnfinishedOperations(found)).toEqual({
      ...found.proposal,
      confirmable: false,
      blockers: [
        { kind: 'unverified', cause: 'operation-in-progress', coverageRoot: '', path: marker },
      ],
    });
  });
});
