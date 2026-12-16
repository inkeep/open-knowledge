import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import { createFolderScope } from '../folder-scope.ts';
import { ROWS, type RowContext } from '../git-coverage/branch-lock-rows.test-helper.ts';
import type { DiscoverGitCoverageOptions } from '../git-coverage/discovery.ts';
import { createGitFixture, type GitFixture } from '../git-coverage/git-fixture.test-helper.ts';
import type { GitBranchSelection } from '../git-coverage/policy.ts';
import { createDaemonLogger } from '../logger.ts';
import { BindingSafetyGate } from './binding-safety-gate.ts';
import { BranchLockStore } from './branch-lock-store.ts';
import { type ConfirmGitCoverageResult, GitCoverageGuard } from './git-coverage-guard.ts';
import { GitMetadataWatch } from './git-metadata-watch.ts';
import type { SafetyHoldDetail, SafetyHoldKind } from './safety-model.ts';

const injectedBusy = vi.hoisted(() => ({ markers: [] as readonly string[] }));

vi.mock('../git-coverage/file-discovery.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git-coverage/file-discovery.ts')>();
  return {
    ...actual,
    observeGitCoverageFromFiles: (folder: string, nestedRoots: readonly string[]) => {
      const observed = actual.observeGitCoverageFromFiles(folder, nestedRoots);
      return {
        ...observed,
        busy: (coverageRoot: string) => [
          ...observed.busy(coverageRoot),
          ...(observed.discovery.associations.some((a) => a.coverageRoot === coverageRoot)
            ? injectedBusy.markers
            : []),
        ],
      };
    },
  };
});

const silent = createDaemonLogger('git-coverage-guard-test', { level: 'silent' });
const WORKSPACE = 'ws-git';
const WAIT = { timeout: 15_000, interval: 25 };

interface Bound {
  readonly custody: CustodyStore;
  readonly gate: BindingSafetyGate;
  readonly guard: GitCoverageGuard;
}

describe('GitCoverageGuard against real Git, custody and gate', () => {
  let fixture: GitFixture;
  let available: DiscoverGitCoverageOptions['git'];
  const bound: Bound[] = [];

  beforeEach(async () => {
    fixture = createGitFixture('ok-git-guard-');
    available = { kind: 'available', git: await fixture.trustedGit() };
  });

  afterEach(() => {
    for (const { guard, gate, custody } of bound.splice(0)) {
      guard.stop();
      gate.dispose();
      custody.close();
    }
    fixture.cleanup();
  });

  async function bind(
    folder: string,
    options: {
      readonly git?: DiscoverGitCoverageOptions['git'];
      readonly state?: string;
      readonly heldRecheckMs?: number;
      readonly busySettleMs?: number;
    } = {},
  ): Promise<Bound> {
    const stateDir = options.state ?? `${folder}.state`;
    mkdirSync(stateDir, { recursive: true });
    const custody = CustodyStore.open(join(stateDir, 'custody.db'), { logger: silent });
    const gate = BindingSafetyGate.load({
      store: custody.safetyFor(WORKSPACE),
      folder,
      identity: {
        serverUrl: 'https://cloud.test/projects/git',
        workspaceId: WORKSPACE,
        principalId: null,
      },
      logger: silent,
    });
    const guard = new GitCoverageGuard({
      gate,
      store: custody.branchLockFor(WORKSPACE),
      exclusion: () => {
        const scope = createFolderScope(gate.rootPath);
        return (relDir) => scope.isDirExcluded(relDir);
      },
      logger: silent,
      options: {
        git: options.git ?? available,
        settleMs: 30,
        pollMs: 100,
        ...(options.heldRecheckMs === undefined ? {} : { heldRecheckMs: options.heldRecheckMs }),
        ...(options.busySettleMs === undefined ? {} : { busySettleMs: options.busySettleMs }),
      },
    });
    const entry = { custody, gate, guard };
    bound.push(entry);
    await guard.start();
    gate.finishChecking();
    return entry;
  }

  function kinds(gate: BindingSafetyGate): SafetyHoldKind[] {
    return [...gate.holds()].sort();
  }

  function detail(gate: BindingSafetyGate, kind: SafetyHoldKind): SafetyHoldDetail | undefined {
    return gate.status.holds.find((hold) => hold.kind === kind)?.detail;
  }

  async function confirm(
    { guard }: Bound,
    selections: readonly GitBranchSelection[],
  ): Promise<ConfirmGitCoverageResult> {
    const shown = await guard.report();
    if (!shown.ok) throw new Error(`coverage could not be shown: ${shown.reason}`);
    return guard.confirm({
      bindingId: shown.status.bindingId ?? '',
      generation: shown.status.generation,
      coverageRevision: shown.report.coverageRevision,
      selections,
    });
  }

  function storedRefs(binding: Bound): Record<string, string> | null {
    const stored = binding.custody.branchLockFor(WORKSPACE).read();
    if (stored.kind !== 'lock' || stored.lock.policy === null) return null;
    return Object.fromEntries(
      stored.lock.policy.associations.map((a) => [a.coverageRoot, a.branchRef]),
    );
  }

  function coverageRevisionColumn(folder: string): number {
    const db = new DatabaseSync(join(`${folder}.state`, 'custody.db'));
    try {
      return Number(
        db.prepare('SELECT coverage_revision FROM binding_safety').get()?.coverage_revision,
      );
    } finally {
      db.close();
    }
  }

  test('a plain folder without Git is open, and a Git folder adopts its checked-out branch without a selection', async () => {
    const plainFolder = fixture.path('plain');
    mkdirSync(plainFolder);
    writeFileSync(join(plainFolder, 'a.md'), '# A\n');
    const plain = await bind(plainFolder);
    expect(kinds(plain.gate)).toEqual([]);
    expect(plain.gate.phase).toBe('ready');
    expect(storedRefs(plain)).toBeNull();

    const repo = fixture.initRepo(fixture.path('repo'));
    const git = await bind(repo);
    expect(kinds(git.gate)).toEqual([]);
    expect(git.gate.phase).toBe('ready');
    expect(storedRefs(git)).toEqual({ '': 'refs/heads/main' });
    expect(coverageRevisionColumn(repo)).toBe(1);
    const shown = await git.guard.report();
    expect(shown).toMatchObject({
      ok: true,
      report: {
        policyState: 'confirmed',
        policyRevision: 1,
        proposal: {
          confirmable: true,
          associations: [
            {
              coverageRoot: '',
              suggestedRef: 'refs/heads/main',
              selectableRefs: ['refs/heads/main'],
            },
          ],
        },
        eligibility: { kind: 'eligible' },
      },
    });
  });

  test('a branch that is not checked out is never selectable, and switching to the checked-out branch is a new revision', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    fixture.git(repo, ['branch', 'feature']);
    const binding = await bind(repo);
    expect(storedRefs(binding)).toEqual({ '': 'refs/heads/main' });
    const shown = await binding.guard.report();
    expect(shown).toMatchObject({
      ok: true,
      report: { proposal: { associations: [{ selectableRefs: ['refs/heads/main'] }] } },
    });

    fixture.git(repo, ['checkout', '-q', 'feature']);
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual(['branch-mismatch']), WAIT);
    expect(detail(binding.gate, 'branch-mismatch')).toMatchObject({
      reason: 'branch-mismatch',
      coverageRoot: '',
      expectedRef: 'refs/heads/main',
      actualRef: 'refs/heads/feature',
      policyRevision: 1,
    });

    expect(
      await confirm(binding, [{ coverageRoot: '', branchRef: 'refs/heads/main' }]),
    ).toMatchObject({
      ok: false,
      reason: 'selection-rejected',
      problems: [{ kind: 'ref-not-found', branchRef: 'refs/heads/main' }],
    });
    expect(kinds(binding.gate)).toEqual(['branch-mismatch']);

    const switched = await confirm(binding, [
      { coverageRoot: '', branchRef: 'refs/heads/feature' },
    ]);
    expect(switched).toMatchObject({ ok: true, policyRevision: 2 });
    expect(kinds(binding.gate)).toEqual([]);
    expect(storedRefs(binding)).toEqual({ '': 'refs/heads/feature' });
    expect(coverageRevisionColumn(repo)).toBe(2);
  });

  test('two independent child repositories hold the whole binding until both are back on their locked branches', async () => {
    const folder = fixture.path('parent');
    const a = fixture.initRepo(join(folder, 'a'));
    const b = fixture.initRepo(join(folder, 'b'));
    const binding = await bind(folder);
    expect(kinds(binding.gate)).toEqual([]);
    expect(storedRefs(binding)).toEqual({ a: 'refs/heads/main', b: 'refs/heads/main' });

    fixture.git(a, ['checkout', '-q', '-b', 'side']);
    fixture.git(b, ['checkout', '-q', '-b', 'side']);
    await vi.waitFor(
      () => expect(detail(binding.gate, 'branch-mismatch')).toMatchObject({ count: 2 }),
      WAIT,
    );
    const rows = JSON.parse(String(detail(binding.gate, 'branch-mismatch')?.associations));
    expect(rows).toEqual([
      expect.objectContaining({
        coverageRoot: 'a',
        state: 'branch-mismatch',
        actualRef: 'refs/heads/side',
      }),
      expect.objectContaining({
        coverageRoot: 'b',
        state: 'branch-mismatch',
        actualRef: 'refs/heads/side',
      }),
    ]);

    fixture.git(a, ['checkout', '-q', 'main']);
    await vi.waitFor(
      () =>
        expect(detail(binding.gate, 'branch-mismatch')).toMatchObject({
          count: 1,
          coverageRoot: 'b',
          expectedRef: 'refs/heads/main',
          actualRef: 'refs/heads/side',
        }),
      WAIT,
    );
    expect(kinds(binding.gate)).toEqual(['branch-mismatch']);
    expect(JSON.parse(String(detail(binding.gate, 'branch-mismatch')?.associations))).toEqual([
      expect.objectContaining({
        coverageRoot: 'a',
        state: 'eligible',
        actualRef: 'refs/heads/main',
      }),
      expect.objectContaining({ coverageRoot: 'b', state: 'branch-mismatch' }),
    ]);

    fixture.git(b, ['checkout', '-q', 'main']);
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual([]), WAIT);
  });

  test('a detached checkout holds even at the locked commit', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo);
    expect(kinds(binding.gate)).toEqual([]);

    fixture.git(repo, ['checkout', '-q', '--detach']);
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual(['branch-mismatch']), WAIT);
    expect(detail(binding.gate, 'branch-mismatch')).toMatchObject({
      reason: 'detached',
      expectedRef: 'refs/heads/main',
    });
  });

  test('a folder first seen on a detached HEAD pauses with nothing locked until a branch is checked out', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    fixture.git(repo, ['checkout', '-q', '--detach']);
    const binding = await bind(repo);
    expect(kinds(binding.gate)).toEqual(['branch-mismatch']);
    expect(detail(binding.gate, 'branch-mismatch')).toMatchObject({
      reason: 'detached',
      expectedRef: null,
    });
    expect(storedRefs(binding)).toBeNull();

    fixture.git(repo, ['checkout', '-q', 'main']);
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual([]), WAIT);
    expect(storedRefs(binding)).toEqual({ '': 'refs/heads/main' });
  });

  test('a submodule added to a locked repository holds the binding', async () => {
    const source = fixture.initRepo(fixture.path('source'));
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo);

    fixture.git(repo, ['submodule', 'add', '-q', source, 'mods/x']);
    await vi.waitFor(() => expect(kinds(binding.gate)).toContain('submodule-unsupported'), WAIT);
    expect(detail(binding.gate, 'submodule-unsupported')).toMatchObject({
      reason: 'submodule-unsupported',
      coverageRoot: 'mods/x',
      cause: 'initialized',
    });
  });

  test('without a usable Git a Git folder is held as unverified, while a plain folder keeps working', async () => {
    const missing: DiscoverGitCoverageOptions['git'] = {
      kind: 'unavailable',
      reason: 'not-found',
      detail: null,
    };
    const plainFolder = fixture.path('plain');
    mkdirSync(plainFolder);
    const plain = await bind(plainFolder, { git: missing });
    expect(kinds(plain.gate)).toEqual([]);

    const repo = fixture.initRepo(fixture.path('repo'));
    const git = await bind(repo, { git: missing });
    expect(kinds(git.gate)).toEqual(['git-unverified']);
    expect(detail(git.gate, 'git-unverified')).toMatchObject({
      reason: 'unverified',
      cause: 'git-unavailable',
    });
  });

  test('a Git folder held because Git is missing is checked again while held, and adopts its branch once Git is available', async () => {
    let installed = false;
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, {
      heldRecheckMs: 100,
      git: async () =>
        installed ? available : { kind: 'unavailable', reason: 'not-found', detail: null },
    });
    expect(kinds(binding.gate)).toEqual(['git-unverified']);
    installed = true;
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual([]), WAIT);
    expect(storedRefs(binding)).toEqual({ '': 'refs/heads/main' });
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an unreadable subfolder leaves a plain folder open but holds a Git folder as unverified',
    async () => {
      const plainFolder = fixture.path('plain');
      mkdirSync(join(plainFolder, 'locked'), { recursive: true });
      const plain = await bind(plainFolder);
      const repo = fixture.initRepo(fixture.path('repo'));
      mkdirSync(join(repo, 'locked'));
      const git = await bind(repo);
      expect(kinds(git.gate)).toEqual([]);

      chmodSync(join(plainFolder, 'locked'), 0o000);
      chmodSync(join(repo, 'locked'), 0o000);
      try {
        expect(await plain.guard.revalidate()).toBe(true);
        expect(kinds(plain.gate)).toEqual([]);
        expect(await git.guard.revalidate()).toBe(false);
        expect(kinds(git.gate)).toEqual(['git-unverified']);
        expect(detail(git.gate, 'git-unverified')).toMatchObject({ cause: 'directory-unreadable' });
      } finally {
        chmodSync(join(plainFolder, 'locked'), 0o755);
        chmodSync(join(repo, 'locked'), 0o755);
      }
    },
  );

  test('an unborn branch is locked, its first commit is recorded, and the branch then disappearing holds', async () => {
    const repo = fixture.initRepo(fixture.path('repo'), { commit: false });
    const binding = await bind(repo);
    expect(kinds(binding.gate)).toEqual([]);
    expect(binding.custody.branchLockFor(WORKSPACE).read()).toMatchObject({
      kind: 'lock',
      lock: {
        policy: { associations: [{ branchRef: 'refs/heads/main', hasResolvedCommit: false }] },
      },
    });

    fixture.commit(repo, 'first', { 'a.md': '# A\n' });
    await vi.waitFor(
      () =>
        expect(binding.custody.branchLockFor(WORKSPACE).read()).toMatchObject({
          kind: 'lock',
          lock: { policy: { associations: [{ hasResolvedCommit: true }] } },
        }),
      WAIT,
    );
    expect(kinds(binding.gate)).toEqual([]);

    fixture.git(repo, ['update-ref', '-d', 'refs/heads/main']);
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual(['branch-mismatch']), WAIT);
    expect(detail(binding.gate, 'branch-mismatch')).toMatchObject({
      reason: 'established-ref-missing',
      expectedRef: 'refs/heads/main',
    });
  });

  test('a renamed locked branch is followed without a pause, and the next switch is not needed', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo);
    expect(storedRefs(binding)).toEqual({ '': 'refs/heads/main' });

    fixture.git(repo, ['branch', '-m', 'main', 'trunk']);
    await vi.waitFor(() => expect(storedRefs(binding)).toEqual({ '': 'refs/heads/trunk' }), WAIT);
    await binding.guard.settled();
    expect(kinds(binding.gate)).toEqual([]);
    expect(binding.gate.phase).toBe('ready');
  });

  test('a confirmation is refused for another binding, a stale view, changed coverage or an impossible branch, each with the current status', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo);
    fixture.git(repo, ['checkout', '-q', '-b', 'other']);
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual(['branch-mismatch']), WAIT);
    const shown = await binding.guard.report();
    if (!shown.ok) throw new Error('coverage could not be shown');
    const request = {
      bindingId: shown.status.bindingId ?? '',
      generation: shown.status.generation,
      coverageRevision: shown.report.coverageRevision,
      selections: [{ coverageRoot: '', branchRef: 'refs/heads/other' }],
    };

    expect(await binding.guard.confirm({ ...request, bindingId: 'another' })).toMatchObject({
      ok: false,
      reason: 'wrong-binding',
      status: { holds: [{ kind: 'branch-mismatch' }] },
    });
    expect(
      await binding.guard.confirm({ ...request, generation: request.generation - 1 }),
    ).toMatchObject({
      ok: false,
      reason: 'stale',
    });
    expect(
      await binding.guard.confirm({
        ...request,
        selections: [{ coverageRoot: '', branchRef: 'refs/heads/nope' }],
      }),
    ).toMatchObject({
      ok: false,
      reason: 'selection-rejected',
      problems: [{ kind: 'ref-not-found', coverageRoot: '', branchRef: 'refs/heads/nope' }],
    });

    fixture.git(repo, ['branch', 'later']);
    const changed = await binding.guard.confirm(request);
    expect(changed).toMatchObject({ ok: false, reason: 'coverage-changed' });
    expect(changed.ok === false && changed.coverageRevision).not.toBe(request.coverageRevision);
    expect(kinds(binding.gate)).toEqual(['branch-mismatch']);
    expect(storedRefs(binding)).toEqual({ '': 'refs/heads/main' });

    expect(await confirm(binding, request.selections)).toMatchObject({
      ok: true,
      policyRevision: 2,
    });
    expect(kinds(binding.gate)).toEqual([]);
  });

  test('a switch is refused while a Git operation is in progress or a HEAD is detached, naming the cause', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, {});
    fixture.git(repo, ['checkout', '-q', '-b', 'other']);
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual(['branch-mismatch']), WAIT);
    writeFileSync(join(repo, '.git', 'MERGE_HEAD'), `${'a'.repeat(40)}\n`);
    expect(
      await confirm(binding, [{ coverageRoot: '', branchRef: 'refs/heads/other' }]),
    ).toMatchObject({
      ok: false,
      reason: 'selection-rejected',
      message: expect.stringContaining('Git operation is in progress'),
      problems: [
        { kind: 'blocked', blocker: { kind: 'unverified', cause: 'operation-in-progress' } },
      ],
    });
    rmSync(join(repo, '.git', 'MERGE_HEAD'));
    expect(storedRefs(binding)).toEqual({ '': 'refs/heads/main' });
  });

  test('confirming coverage never clears a hold Git coverage did not raise', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo);
    binding.gate.raise('access-unavailable', { cause: 'test' });
    binding.gate.raise('bulk-review-required', { cause: 'test' });
    fixture.git(repo, ['checkout', '-q', '-b', 'other']);
    await vi.waitFor(() => expect(kinds(binding.gate)).toContain('branch-mismatch'), WAIT);
    expect(
      await confirm(binding, [{ coverageRoot: '', branchRef: 'refs/heads/other' }]),
    ).toMatchObject({
      ok: true,
    });
    expect(kinds(binding.gate)).toEqual(['access-unavailable', 'bulk-review-required']);
  });

  test('an unreadable stored lock pauses the binding for repair until a switch replaces it', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const first = await bind(repo);
    expect(storedRefs(first)).toEqual({ '': 'refs/heads/main' });
    first.guard.stop();
    first.gate.dispose();
    first.custody.close();
    bound.splice(bound.indexOf(first), 1);
    const db = new DatabaseSync(join(`${repo}.state`, 'custody.db'));
    try {
      db.exec(
        `UPDATE binding_git_policy SET policy_json = '{"policy":{"version":9},"logMarks":{},"paused":false,"pending":[]}'`,
      );
    } finally {
      db.close();
    }

    const binding = await bind(repo);
    expect(kinds(binding.gate)).toEqual(['state-repair-needed']);
    expect(detail(binding.gate, 'state-repair-needed')).toMatchObject({
      source: 'git-coverage',
      cause: 'git-policy-unreadable',
      reason: 'unsupported',
    });
    expect(await binding.guard.report()).toMatchObject({
      ok: true,
      report: { policyState: 'unreadable', policyRevision: 1, eligibility: { kind: 'unknown' } },
    });

    binding.gate.raise('state-repair-needed', { cause: 'binding-revoked' });
    expect(
      await confirm(binding, [{ coverageRoot: '', branchRef: 'refs/heads/main' }]),
    ).toMatchObject({
      ok: true,
      policyRevision: 2,
    });
    expect(kinds(binding.gate)).toEqual(['state-repair-needed']);
    expect(detail(binding.gate, 'state-repair-needed')).toEqual({ cause: 'binding-revoked' });
    expect(binding.gate.isOpen()).toBe(false);
    expect(binding.gate.clearCause('state-repair-needed', { cause: 'binding-revoked' })).toBe(true);
    expect(binding.gate.isOpen()).toBe(true);
  });

  test('a Git operation holding its index lock closes admission until it finishes, and a lingering lock is shown as a pause', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, { busySettleMs: 100 });
    expect(binding.gate.phase).toBe('ready');
    const phases: string[] = [];
    binding.gate.onChange((status) => phases.push(status.phase));

    const lock = join(repo, '.git', 'index.lock');
    writeFileSync(lock, '');
    await vi.waitFor(() => expect(phases).toContain('checking'), WAIT);
    expect(binding.gate.isOpen()).toBe(false);
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual(['git-unverified']), WAIT);
    expect(binding.gate.phase).toBe('paused');
    expect(detail(binding.gate, 'git-unverified')).toMatchObject({
      reason: 'unverified',
      cause: 'operation-in-progress',
      path: lock,
    });
    expect(await binding.guard.report()).toMatchObject({ ok: true });

    rmSync(lock);
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual([]), WAIT);
    expect(binding.gate.phase).toBe('ready');
  });

  test.each([
    ['MERGE_HEAD', 'file'],
    ['CHERRY_PICK_HEAD', 'file'],
    ['REVERT_HEAD', 'file'],
    ['BISECT_LOG', 'file'],
    ['rebase-merge', 'directory'],
    ['rebase-apply', 'directory'],
    ['sequencer', 'directory'],
  ] as const)(
    '%s in the Git directory holds the binding until it is gone',
    async (marker, shape) => {
      const repo = fixture.initRepo(fixture.path('repo'));
      const binding = await bind(repo, { busySettleMs: 60 });
      const path = join(repo, '.git', marker);
      if (shape === 'file') writeFileSync(path, `${'a'.repeat(40)}\n`);
      else mkdirSync(path);
      await vi.waitFor(() => expect(kinds(binding.gate)).toEqual(['git-unverified']), WAIT);
      expect(detail(binding.gate, 'git-unverified')).toMatchObject({
        cause: 'operation-in-progress',
        path,
      });
      expect(binding.gate.isOpen()).toBe(false);
      rmSync(path, { recursive: true });
      await vi.waitFor(() => expect(binding.gate.phase).toBe('ready'), WAIT);
      expect(kinds(binding.gate)).toEqual([]);
    },
  );

  test.each([
    ['refs Git could not read', 'reftable-unreadable:git-exit-1'],
    ['a HEAD that turned malformed', 'head-malformed'],
    ['a HEAD that turned unreadable', 'head-unreadable:EACCES'],
  ])(
    '%s after discovery hold the binding as unreadable Git data, never as a Git operation',
    async (_label, marker) => {
      onTestFinished(() => {
        injectedBusy.markers = [];
      });
      const repo = fixture.initRepo(fixture.path('repo'));
      const binding = await bind(repo, { busySettleMs: 60 });
      expect(binding.gate.phase).toBe('ready');

      injectedBusy.markers = [marker];
      binding.guard.signal('refs-unreadable');
      await vi.waitFor(() => expect(kinds(binding.gate)).toEqual(['git-unverified']), WAIT);
      expect(detail(binding.gate, 'git-unverified')).toMatchObject({
        reason: 'unverified',
        coverageRoot: '',
        cause: 'head-unreadable',
        path: join(repo, '.git'),
      });

      const refused = await confirm(binding, [{ coverageRoot: '', branchRef: 'refs/heads/main' }]);
      expect(refused).toMatchObject({
        ok: false,
        reason: 'selection-rejected',
        problems: [
          {
            kind: 'blocked',
            blocker: {
              kind: 'unverified',
              cause: 'head-unreadable',
              coverageRoot: '',
              detail: marker,
            },
          },
        ],
      });
      expect(refused.ok ? '' : refused.message).not.toMatch(/Git operation/);

      injectedBusy.markers = ['MERGE_HEAD'];
      binding.guard.signal('operation-only');
      await vi.waitFor(
        () =>
          expect(detail(binding.gate, 'git-unverified')).toMatchObject({
            cause: 'operation-in-progress',
            path: join(repo, '.git', 'MERGE_HEAD'),
          }),
        WAIT,
      );

      injectedBusy.markers = ['MERGE_HEAD', marker];
      binding.guard.signal('operation-and-unreadable');
      await vi.waitFor(
        () =>
          expect(detail(binding.gate, 'git-unverified')).toMatchObject({
            cause: 'head-unreadable',
          }),
        WAIT,
      );
    },
  );

  test('a held Git lock recovers when its removal produces no watcher or HEAD signal', async () => {
    const watch = vi.spyOn(GitMetadataWatch.prototype, 'update').mockReturnValue(null);
    onTestFinished(() => watch.mockRestore());
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, { heldRecheckMs: 40, busySettleMs: 60 });
    const lock = join(repo, '.git', 'index.lock');
    writeFileSync(lock, '');
    binding.guard.signal('lock-created');
    await vi.waitFor(
      () => expect(detail(binding.gate, 'git-unverified')).toMatchObject({ path: lock }),
      WAIT,
    );
    expect(binding.gate.isOpen()).toBe(false);
    rmSync(lock);
    await vi.waitFor(() => expect(binding.gate.phase).toBe('ready'), { timeout: 2_000 });
    expect(kinds(binding.gate)).toEqual([]);
  });

  test('a held Git lock warns once per lock path and warns again after release', async () => {
    const watch = vi.spyOn(GitMetadataWatch.prototype, 'update').mockReturnValue(null);
    const warn = vi.spyOn(silent, 'warn');
    onTestFinished(() => {
      watch.mockRestore();
      warn.mockRestore();
    });
    const warnings = () =>
      warn.mock.calls.filter(([, message]) =>
        String(message).includes('a Git operation is in progress'),
      );
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, { busySettleMs: 60 });
    const indexLock = join(repo, '.git', 'index.lock');
    const headLock = join(repo, '.git', 'HEAD.lock');
    writeFileSync(indexLock, '');
    binding.guard.signal('index-lock-created');
    await vi.waitFor(() => expect(binding.gate.phase).toBe('paused'), WAIT);
    expect(warnings()).toHaveLength(1);
    for (let recheck = 0; recheck < 3; recheck += 1) {
      binding.guard.signal('held-recheck');
      await vi.waitFor(() => expect(binding.gate.phase).toBe('paused'), WAIT);
      expect(warnings()).toHaveLength(1);
      expect(binding.gate.isOpen()).toBe(false);
    }
    rmSync(indexLock);
    writeFileSync(headLock, '');
    binding.guard.signal('lock-path-changed');
    await vi.waitFor(
      () => expect(detail(binding.gate, 'git-unverified')).toMatchObject({ path: headLock }),
      WAIT,
    );
    expect(warnings()).toHaveLength(2);
    expect(warnings().at(-1)?.[0]).toMatchObject({ marker: headLock });
    rmSync(headLock);
    binding.guard.signal('lock-released');
    await vi.waitFor(() => expect(binding.gate.phase).toBe('ready'), WAIT);
    writeFileSync(headLock, '');
    binding.guard.signal('new-lock-created');
    await vi.waitFor(() => expect(binding.gate.phase).toBe('paused'), WAIT);
    expect(warnings()).toHaveLength(3);
  });

  test('a new child repository in an included folder is locked at once, one in an excluded folder is not', async () => {
    const folder = fixture.path('parent');
    mkdirSync(folder);
    writeFileSync(join(folder, '.gitignore'), 'vendor/\n');
    const binding = await bind(folder);
    expect(kinds(binding.gate)).toEqual([]);

    fixture.initRepo(join(folder, 'vendor', 'tool'));
    binding.guard.noteGitEntry('vendor/tool/.git');
    await binding.guard.settled();
    expect(kinds(binding.gate)).toEqual([]);
    expect(binding.gate.phase).toBe('ready');
    expect(storedRefs(binding)).toBeNull();

    fixture.initRepo(join(folder, 'notes'));
    binding.guard.noteGitEntry('notes/.git');
    expect(binding.gate.phase).toBe('checking');
    await vi.waitFor(() => expect(storedRefs(binding)).toEqual({ notes: 'refs/heads/main' }), WAIT);
    await binding.guard.settled();
    expect(kinds(binding.gate)).toEqual([]);
    expect(binding.gate.phase).toBe('ready');
  });

  test('a lock that could not be recorded holds the binding for repair and is recorded again on its own', async () => {
    const save = vi.spyOn(BranchLockStore.prototype, 'save');
    save.mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    onTestFinished(() => save.mockRestore());
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, { heldRecheckMs: 60 });
    await vi.waitFor(() => expect(storedRefs(binding)).toEqual({ '': 'refs/heads/main' }), WAIT);
    await vi.waitFor(() => expect(binding.gate.phase).toBe('ready'), WAIT);
    expect(kinds(binding.gate)).toEqual([]);
    expect(save).toHaveBeenCalledTimes(2);
  });

  test('a policy change whose first save failed is a new coverage revision when the retry records it', async () => {
    const folder = fixture.path('parent');
    fixture.initRepo(join(folder, 'a'));
    const binding = await bind(folder, { heldRecheckMs: 60 });
    expect(storedRefs(binding)).toEqual({ a: 'refs/heads/main' });
    const before = coverageRevisionColumn(folder);
    expect(before).toBeGreaterThanOrEqual(1);

    const save = vi.spyOn(BranchLockStore.prototype, 'save');
    save.mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    onTestFinished(() => save.mockRestore());
    fixture.initRepo(join(folder, 'notes'));
    binding.guard.noteGitEntry('notes/.git');
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1), WAIT);
    await vi.waitFor(
      () => expect(storedRefs(binding)).toEqual({ a: 'refs/heads/main', notes: 'refs/heads/main' }),
      WAIT,
    );
    await vi.waitFor(() => expect(binding.gate.phase).toBe('ready'), WAIT);
    expect(coverageRevisionColumn(folder)).toBe(before + 1);
    expect(binding.guard.policyRevision).toBe(before + 1);
  });

  test('a lock that could not be recorded resumes once the folder is back where the stored lock says', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, { heldRecheckMs: 60 });
    expect(binding.gate.phase).toBe('ready');
    const save = vi.spyOn(BranchLockStore.prototype, 'save');
    save.mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    onTestFinished(() => save.mockRestore());
    fixture.git(repo, ['checkout', '-q', '-b', 'other']);
    binding.guard.noteGitEntry('.git');
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1), WAIT);
    expect(kinds(binding.gate)).toContain('state-repair-needed');
    fixture.git(repo, ['checkout', '-q', 'main']);
    binding.guard.noteGitEntry('.git');
    await vi.waitFor(() => expect(binding.gate.phase).toBe('ready'), WAIT);
    expect(kinds(binding.gate)).toEqual([]);
    expect(storedRefs(binding)).toEqual({ '': 'refs/heads/main' });
  });

  function storedPaused(binding: Bound): boolean | null {
    const stored = binding.custody.branchLockFor(WORKSPACE).read();
    return stored.kind === 'lock' ? stored.lock.paused : null;
  }

  function release(binding: Bound): void {
    const index = bound.indexOf(binding);
    if (index >= 0) bound.splice(index, 1);
    binding.guard.stop();
    binding.gate.dispose();
    binding.custody.close();
  }

  function settledWithin(guard: GitCoverageGuard, ms: number): Promise<'settled' | 'hung'> {
    return Promise.race([
      guard.settled().then(() => 'settled' as const),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), ms)),
    ]);
  }

  test('a Git operation in progress is recorded as a pause, so removing .git during it keeps the lock', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, { busySettleMs: 60 });
    mkdirSync(join(repo, '.git', 'rebase-merge'));
    binding.guard.signal('operation-started');
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual(['git-unverified']), WAIT);
    await vi.waitFor(() => expect(storedPaused(binding)).toBe(true), WAIT);

    rmSync(join(repo, '.git'), { recursive: true, force: true });
    binding.guard.noteGitEntry('.git');
    await vi.waitFor(
      () =>
        expect(detail(binding.gate, 'branch-mismatch')).toMatchObject({
          reason: 'repository-unavailable',
        }),
      WAIT,
    );
    expect(binding.gate.isOpen()).toBe(false);
    expect(storedRefs(binding)).toEqual({ '': 'refs/heads/main' });
  });

  test('a restart during a Git operation, with .git then removed, stays held with the lock intact', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const first = await bind(repo, { busySettleMs: 60 });
    writeFileSync(join(repo, '.git', 'MERGE_HEAD'), `${'a'.repeat(40)}\n`);
    first.guard.signal('operation-started');
    await vi.waitFor(() => expect(kinds(first.gate)).toEqual(['git-unverified']), WAIT);
    await vi.waitFor(() => expect(storedPaused(first)).toBe(true), WAIT);
    release(first);

    rmSync(join(repo, '.git'), { recursive: true, force: true });
    const second = await bind(repo, { busySettleMs: 60 });
    await second.guard.settled();
    expect(detail(second.gate, 'branch-mismatch')).toMatchObject({
      reason: 'repository-unavailable',
    });
    expect(second.gate.isOpen()).toBe(false);
    expect(storedRefs(second)).toEqual({ '': 'refs/heads/main' });
  });

  test('a Git operation that finishes on the locked branch resumes on its own and records the resume', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, { busySettleMs: 60 });
    const marker = join(repo, '.git', 'MERGE_HEAD');
    writeFileSync(marker, `${'a'.repeat(40)}\n`);
    binding.guard.signal('operation-started');
    await vi.waitFor(() => expect(storedPaused(binding)).toBe(true), WAIT);
    rmSync(marker);
    binding.guard.signal('operation-finished');
    await vi.waitFor(() => expect(binding.gate.phase).toBe('ready'), WAIT);
    expect(kinds(binding.gate)).toEqual([]);
    expect(storedPaused(binding)).toBe(false);
  });

  test('a lock that keeps failing to save still reaches a verdict for a deleted locked branch', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, { heldRecheckMs: 60 });
    const save = vi.spyOn(BranchLockStore.prototype, 'save').mockImplementation(() => {
      throw new Error('database or disk is full');
    });
    onTestFinished(() => save.mockRestore());
    fixture.git(repo, ['update-ref', '-d', 'refs/heads/main']);
    binding.guard.signal('ref-deleted');
    expect(await settledWithin(binding.guard, 3_000)).toBe('settled');
    expect(kinds(binding.gate)).toEqual(['branch-mismatch', 'state-repair-needed']);
    expect(detail(binding.gate, 'branch-mismatch')).toMatchObject({
      reason: 'established-ref-missing',
    });
  });

  test('a pause whose save failed is still a pause when .git is removed, and that is what gets recorded', async () => {
    const repo = fixture.initRepo(fixture.path('repo'));
    const binding = await bind(repo, { heldRecheckMs: 60 });
    const save = vi.spyOn(BranchLockStore.prototype, 'save').mockImplementation(() => {
      throw new Error('database or disk is full');
    });
    onTestFinished(() => save.mockRestore());
    fixture.git(repo, ['checkout', '-q', '-b', 'other']);
    binding.guard.noteGitEntry('.git');
    await vi.waitFor(() => expect(kinds(binding.gate)).toContain('branch-mismatch'), WAIT);
    await binding.guard.settled();
    expect(save).toHaveBeenCalled();
    expect(storedPaused(binding)).toBe(false);

    rmSync(join(repo, '.git'), { recursive: true, force: true });
    binding.guard.noteGitEntry('.git');
    await vi.waitFor(
      () =>
        expect(detail(binding.gate, 'branch-mismatch')).toMatchObject({
          reason: 'repository-unavailable',
        }),
      WAIT,
    );
    save.mockRestore();
    await vi.waitFor(() => expect(storedPaused(binding)).toBe(true), WAIT);
    await vi.waitFor(() => expect(kinds(binding.gate)).toEqual(['branch-mismatch']), WAIT);
    expect(binding.gate.isOpen()).toBe(false);
    expect(storedRefs(binding)).toEqual({ '': 'refs/heads/main' });
  });

  test('a removed .git settles and then drops the lock, while one removed during a pause stays paused until a switch resumes it', async () => {
    const dropped = fixture.initRepo(fixture.path('dropped'));
    const free = await bind(dropped);
    expect(storedRefs(free)).toEqual({ '': 'refs/heads/main' });
    rmSync(join(dropped, '.git'), { recursive: true, force: true });
    free.guard.noteGitEntry('.git');
    await vi.waitFor(() => expect(storedRefs(free)).toBeNull(), WAIT);
    await free.guard.settled();
    expect(kinds(free.gate)).toEqual([]);
    expect(free.gate.phase).toBe('ready');

    const repo = fixture.initRepo(fixture.path('repo'));
    const paused = await bind(repo);
    fixture.git(repo, ['checkout', '-q', '-b', 'other']);
    await vi.waitFor(() => expect(paused.gate.phase).toBe('paused'), WAIT);
    expect(kinds(paused.gate)).toEqual(['branch-mismatch']);
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    paused.guard.noteGitEntry('.git');
    await vi.waitFor(
      () =>
        expect(detail(paused.gate, 'branch-mismatch')).toMatchObject({
          reason: 'repository-unavailable',
        }),
      WAIT,
    );
    expect(storedRefs(paused)).toEqual({ '': 'refs/heads/main' });
    expect(await confirm(paused, [])).toMatchObject({ ok: true });
    expect(kinds(paused.gate)).toEqual([]);
    expect(storedRefs(paused)).toBeNull();
  });

  test.each([
    'a rename of the locked branch with commits is followed',
    'any other branch pauses, git checkout -b on the same commit included, and returning resumes',
  ])('the shared rule table row "%s" runs end to end through the guard', async (name) => {
    const row = ROWS.find((candidate) => candidate.name === name);
    if (row === undefined) throw new Error(`no shared row named ${name}`);
    const folder = fixture.path('brain');
    const context: RowContext = {
      fx: fixture,
      folder,
      git: (cwd, ...args) => fixture.git(cwd, args),
      attempt: (cwd, ...args) => expect(() => fixture.git(cwd, args)).toThrow(),
    };
    row.setup(context);
    const binding = await bind(folder);
    for (const [index, step] of row.steps.entries()) {
      step.act?.(context);
      const locked =
        step.locked === null
          ? null
          : Object.fromEntries(
              Object.entries(step.locked).map(([root, branch]) => [root, `refs/heads/${branch}`]),
            );
      await vi.waitFor(() => {
        expect(storedRefs(binding), `step ${index}`).toEqual(locked);
        if (step.kind === 'pause') expect(binding.gate.phase, `step ${index}`).toBe('paused');
        else {
          expect(binding.gate.phase, `step ${index}`).toBe('ready');
          expect(kinds(binding.gate), `step ${index}`).toEqual([]);
        }
        if (step.paused !== undefined)
          expect(binding.custody.branchLockFor(WORKSPACE).read(), `step ${index}`).toMatchObject({
            lock: { paused: step.paused },
          });
      }, WAIT);
    }
  });
});
