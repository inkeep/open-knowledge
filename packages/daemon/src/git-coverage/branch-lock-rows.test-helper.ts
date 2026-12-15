import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GitFixture } from './git-fixture.test-helper.ts';

export interface RowContext {
  readonly fx: GitFixture;
  readonly folder: string;
  git(cwd: string, ...args: string[]): string;
  attempt(cwd: string, ...args: string[]): void;
}

export type Outcome = 'sync' | 'settle' | 'pause' | 'switched' | 'refused';

export interface Step {
  readonly act?: (row: RowContext) => void;
  readonly call?: 'decide' | 'switch';
  readonly kind: Outcome;
  readonly reasons?: readonly string[];
  readonly locked: Readonly<Record<string, string>> | null;
  readonly paused?: boolean;
  readonly marker?: string;
  readonly events?: readonly string[];
}

export interface Row {
  readonly name: string;
  readonly folder?: string;
  readonly nested?: readonly string[];
  readonly reftable?: true;
  readonly setup: (row: RowContext) => void;
  readonly steps: readonly Step[];
}

export const MAIN = { '': 'main' };

export const IMMEDIATE = { now: 0, settleMs: 0 };

const replaceRepository = (row: RowContext, branch: string): void => {
  rmSync(join(row.folder, '.git'), { recursive: true, force: true });
  row.fx.initRepo(row.folder, { branch });
};

const conflictingBranches = (row: RowContext): void => {
  row.fx.initRepo(row.folder);
  row.fx.commit(row.folder, 'base', { 'a.txt': 'base\n' });
  row.git(row.folder, 'checkout', '-q', '-b', 'side');
  row.fx.commit(row.folder, 'side', { 'a.txt': 'side\n' });
  row.git(row.folder, 'checkout', '-q', 'main');
  row.fx.commit(row.folder, 'main one', { 'a.txt': 'main one\n' });
  row.fx.commit(row.folder, 'main two', { 'a.txt': 'main two\n' });
};

const sharedTablesLock = (row: RowContext): string =>
  row.fx.path('repo', '.git', 'reftable', 'tables.list.lock');

const worktreeTablesLock = (row: RowContext): string =>
  row.fx.path('repo', '.git', 'worktrees', 'wt', 'reftable', 'tables.list.lock');

export const ROWS: readonly Row[] = [
  {
    name: 'Git first seen: git init later locks the unborn branch, the first commit keeps it',
    setup: (row) => row.fx.write(join(row.folder, 'a.md'), 'a\n'),
    steps: [
      { kind: 'sync', locked: null },
      {
        act: (row) => row.git(row.folder, 'init', '-q', '-b', 'main'),
        kind: 'sync',
        locked: MAIN,
        events: ['adopted:'],
      },
      { act: (row) => row.fx.commit(row.folder, 'first'), kind: 'sync', locked: MAIN },
    ],
  },
  {
    name: 'Git first seen: an import on a feature branch locks that branch',
    setup: (row) => row.fx.initRepo(row.folder, { branch: 'feature' }),
    steps: [{ kind: 'sync', locked: { '': 'feature' } }],
  },
  {
    name: 'Git first seen on a detached HEAD pauses with nothing locked, then a checkout locks it',
    setup: (row) => {
      row.fx.initRepo(row.folder);
      row.git(row.folder, 'checkout', '-q', '--detach');
    },
    steps: [
      { kind: 'pause', reasons: ['detached:'], locked: null },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', 'main'),
        kind: 'sync',
        locked: MAIN,
      },
    ],
  },
  {
    name: 'a new repository inside the folder locks its checked-out branch',
    nested: ['sub'],
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.fx.initRepo(join(row.folder, 'sub'), { branch: 'trunk' }),
        kind: 'sync',
        locked: { '': 'main', sub: 'trunk' },
        events: ['adopted:sub'],
      },
    ],
  },
  {
    name: "the folder's governing repository changes and the new one's branch is locked",
    folder: 'outer/brain',
    setup: (row) => {
      row.fx.initRepo(row.fx.path('outer'));
      row.fx.commit(row.fx.path('outer'), 'brain', { 'brain/a.md': 'a\n' });
    },
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.fx.initRepo(row.folder, { branch: 'trunk' }),
        kind: 'sync',
        locked: { '': 'trunk' },
      },
    ],
  },
  {
    name: 'the folder\'s governing repository changing while paused stays paused until "Sync trunk instead"',
    folder: 'outer/brain',
    setup: (row) => {
      row.fx.initRepo(row.fx.path('outer'));
      row.fx.commit(row.fx.path('outer'), 'brain', { 'brain/a.md': 'a\n' });
    },
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.fx.path('outer'), 'checkout', '-q', '-b', 'feature'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: MAIN,
      },
      {
        act: (row) => row.fx.initRepo(row.folder, { branch: 'trunk' }),
        kind: 'pause',
        reasons: ['repository-changed:'],
        locked: MAIN,
      },
      { call: 'switch', kind: 'switched', locked: { '': 'trunk' }, paused: false },
      { kind: 'sync', locked: { '': 'trunk' } },
    ],
  },
  {
    name: 'a repository replaced in place while not paused is adopted',
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      { act: (row) => replaceRepository(row, 'trunk'), kind: 'sync', locked: { '': 'trunk' } },
    ],
  },
  {
    name: 'a repository replaced in place while paused stays paused until "Sync trunk instead"',
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', '-b', 'feature'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: MAIN,
      },
      {
        act: (row) => replaceRepository(row, 'trunk'),
        kind: 'pause',
        reasons: ['repository-changed:'],
        locked: MAIN,
      },
      { kind: 'pause', reasons: ['repository-changed:'], locked: MAIN },
      { call: 'switch', kind: 'switched', locked: { '': 'trunk' }, paused: false },
      { kind: 'sync', locked: { '': 'trunk' } },
    ],
  },
  {
    name: '.git removed while not paused settles once, then drops the lock, and a later git init adopts',
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => rmSync(join(row.folder, '.git'), { recursive: true, force: true }),
        kind: 'settle',
        locked: MAIN,
        paused: false,
      },
      { kind: 'sync', locked: null, events: ['dropped:'] },
      { kind: 'sync', locked: null },
      {
        act: (row) => row.fx.initRepo(row.folder, { branch: 'fresh' }),
        kind: 'sync',
        locked: { '': 'fresh' },
      },
    ],
  },
  {
    name: '.git removed while paused stays paused until "Resume sync"',
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', '-b', 'other'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: MAIN,
      },
      {
        act: (row) => rmSync(join(row.folder, '.git'), { recursive: true, force: true }),
        kind: 'settle',
        locked: MAIN,
        paused: true,
      },
      { kind: 'pause', reasons: ['git-removed:'], locked: MAIN },
      { kind: 'pause', reasons: ['git-removed:'], locked: MAIN },
      { call: 'switch', kind: 'switched', locked: null, paused: false },
      { kind: 'sync', locked: null },
    ],
  },
  {
    name: 'a rename of the locked branch with commits is followed',
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'branch', '-m', 'main', 'renamed'),
        kind: 'sync',
        locked: { '': 'renamed' },
        events: ['followed:'],
      },
      { kind: 'sync', locked: { '': 'renamed' } },
    ],
  },
  {
    name: 'a rename in a reftable repository pauses, and "Sync renamed instead" locks it',
    reftable: true,
    setup: (row) => {
      row.fx.git(row.fx.base, ['init', '-q', '--ref-format=reftable', '-b', 'main', row.folder]);
      row.fx.commit(row.folder, 'first', { 'a.md': 'a\n' });
    },
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'branch', '-m', 'main', 'renamed'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: MAIN,
      },
      { call: 'switch', kind: 'switched', locked: { '': 'renamed' } },
      { kind: 'sync', locked: { '': 'renamed' } },
    ],
  },
  {
    name: 'a rename in a reftable repository resumes once the branch is renamed back',
    reftable: true,
    setup: (row) => {
      row.fx.git(row.fx.base, ['init', '-q', '--ref-format=reftable', '-b', 'main', row.folder]);
      row.fx.commit(row.folder, 'first', { 'a.md': 'a\n' });
    },
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'branch', '-m', 'main', 'renamed'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: MAIN,
      },
      {
        act: (row) => row.git(row.folder, 'branch', '-m', 'renamed', 'main'),
        kind: 'sync',
        locked: MAIN,
      },
    ],
  },
  {
    name: 'moves between branches with no commits are followed until the first commit',
    setup: (row) => row.git(row.fx.base, 'init', '-q', '-b', 'main', row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', '-b', 'trunk'),
        kind: 'sync',
        locked: { '': 'trunk' },
        events: ['followed:'],
      },
      {
        act: (row) => row.git(row.folder, 'branch', '-M', 'trunk2'),
        kind: 'sync',
        locked: { '': 'trunk2' },
      },
      {
        act: (row) => row.fx.commit(row.folder, 'first', { 'a.md': 'a\n' }),
        kind: 'sync',
        locked: { '': 'trunk2' },
      },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', '-b', 'later'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: { '': 'trunk2' },
      },
    ],
  },
  {
    name: 'any other branch pauses, git checkout -b on the same commit included, and returning resumes',
    setup: (row) => {
      row.fx.initRepo(row.folder);
      row.git(row.folder, 'branch', 'other');
    },
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', '-b', 'feature'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: MAIN,
        paused: true,
      },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', 'other'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: MAIN,
      },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', 'main'),
        kind: 'sync',
        locked: MAIN,
        paused: false,
      },
    ],
  },
  {
    name: 'a detached HEAD pauses and refuses a switch until a branch is checked out',
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', '--detach'),
        kind: 'pause',
        reasons: ['detached:'],
        locked: MAIN,
      },
      { call: 'switch', kind: 'refused', reasons: ['detached:'], locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', 'main'),
        kind: 'sync',
        locked: MAIN,
      },
    ],
  },
  {
    name: 'a locked branch gone after it had commits settles once, then pauses',
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => {
          const head = row.git(row.folder, 'rev-parse', 'HEAD').trim();
          row.git(row.folder, 'tag', 'kept', head);
          row.git(row.folder, 'update-ref', '-d', 'refs/heads/main');
        },
        kind: 'settle',
        locked: MAIN,
      },
      { kind: 'pause', reasons: ['ref-missing:'], locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'update-ref', 'refs/heads/main', 'refs/tags/kept'),
        kind: 'sync',
        locked: MAIN,
      },
    ],
  },
  {
    name: 'merge, rebase, cherry-pick, revert and bisect in progress each pause, and refuse a switch',
    setup: conflictingBranches,
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.attempt(row.folder, 'merge', '-q', 'side'),
        kind: 'pause',
        reasons: ['busy:'],
        marker: 'MERGE_HEAD',
        locked: MAIN,
      },
      { call: 'switch', kind: 'refused', reasons: ['busy:'], locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'merge', '--abort'),
        kind: 'sync',
        locked: MAIN,
      },
      {
        act: (row) => row.attempt(row.folder, 'rebase', 'side'),
        kind: 'pause',
        reasons: ['busy:', 'detached:'],
        marker: 'rebase-merge',
        locked: MAIN,
      },
      {
        act: (row) => row.git(row.folder, 'rebase', '--abort'),
        kind: 'sync',
        locked: MAIN,
      },
      {
        act: (row) => row.attempt(row.folder, 'cherry-pick', 'side'),
        kind: 'pause',
        reasons: ['busy:'],
        marker: 'CHERRY_PICK_HEAD',
        locked: MAIN,
      },
      {
        act: (row) => row.git(row.folder, 'cherry-pick', '--abort'),
        kind: 'sync',
        locked: MAIN,
      },
      {
        act: (row) => row.attempt(row.folder, 'revert', '--no-edit', 'HEAD~1'),
        kind: 'pause',
        reasons: ['busy:'],
        marker: 'REVERT_HEAD',
        locked: MAIN,
      },
      {
        act: (row) => row.git(row.folder, 'revert', '--abort'),
        kind: 'sync',
        locked: MAIN,
      },
      {
        act: (row) => row.git(row.folder, 'bisect', 'start'),
        kind: 'pause',
        reasons: ['busy:'],
        marker: 'BISECT_LOG',
        locked: MAIN,
      },
      {
        act: (row) => row.git(row.folder, 'bisect', 'reset'),
        kind: 'sync',
        locked: MAIN,
      },
    ],
  },
  {
    name: 'index.lock and HEAD.lock each pause until they are gone',
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => writeFileSync(join(row.folder, '.git', 'index.lock'), ''),
        kind: 'pause',
        reasons: ['busy:'],
        marker: 'index.lock',
        locked: MAIN,
      },
      {
        act: (row) => rmSync(join(row.folder, '.git', 'index.lock')),
        kind: 'sync',
        locked: MAIN,
      },
      {
        act: (row) => writeFileSync(join(row.folder, '.git', 'HEAD.lock'), ''),
        kind: 'pause',
        reasons: ['busy:'],
        marker: 'HEAD.lock',
        locked: MAIN,
      },
      {
        act: (row) => rmSync(join(row.folder, '.git', 'HEAD.lock')),
        kind: 'sync',
        locked: MAIN,
      },
    ],
  },
  {
    name: 'a reftable linked worktree pauses while its own or the shared ref stack is locked',
    folder: 'wt',
    reftable: true,
    setup: (row) => {
      row.fx.git(row.fx.base, ['init', '-q', '--ref-format=reftable', '-b', 'main', 'repo']);
      row.fx.commit(row.fx.path('repo'), 'first', { 'a.md': 'a\n' });
      row.git(row.fx.path('repo'), 'worktree', 'add', '-q', '-b', 'wt-branch', row.folder);
    },
    steps: [
      { kind: 'sync', locked: { '': 'wt-branch' } },
      {
        act: (row) => writeFileSync(worktreeTablesLock(row), ''),
        kind: 'pause',
        reasons: ['busy:'],
        marker: 'reftable/tables.list.lock',
        locked: { '': 'wt-branch' },
      },
      { act: (row) => rmSync(worktreeTablesLock(row)), kind: 'sync', locked: { '': 'wt-branch' } },
      {
        act: (row) => writeFileSync(sharedTablesLock(row), ''),
        kind: 'pause',
        reasons: ['busy:'],
        marker: 'reftable/tables.list.lock',
        locked: { '': 'wt-branch' },
      },
      { act: (row) => rmSync(sharedTablesLock(row)), kind: 'sync', locked: { '': 'wt-branch' } },
    ],
  },
  {
    name: 'a .git without HEAD, or with a malformed HEAD, pauses as unreadable',
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => rmSync(join(row.folder, '.git', 'HEAD')),
        kind: 'pause',
        reasons: ['unreadable'],
        locked: MAIN,
      },
      { call: 'switch', kind: 'refused', reasons: ['unreadable'], locked: MAIN },
      {
        act: (row) => writeFileSync(join(row.folder, '.git', 'HEAD'), 'ref: refs/heads/main\n'),
        kind: 'sync',
        locked: MAIN,
      },
      {
        act: (row) => writeFileSync(join(row.folder, '.git', 'HEAD'), 'not a head\n'),
        kind: 'pause',
        reasons: ['unreadable'],
        locked: MAIN,
      },
      {
        act: (row) => writeFileSync(join(row.folder, '.git', 'HEAD'), 'ref: refs/heads/main\n'),
        kind: 'sync',
        locked: MAIN,
      },
    ],
  },
  {
    name: 'after switching the brain to a branch, checking out the old branch pauses',
    setup: (row) => row.fx.initRepo(row.folder),
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', '-b', 'feature'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: MAIN,
      },
      { call: 'switch', kind: 'switched', locked: { '': 'feature' } },
      { kind: 'sync', locked: { '': 'feature' } },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', 'main'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: { '': 'feature' },
      },
    ],
  },
  {
    name: 'a nested repository switching branch pauses, and returning resumes',
    nested: ['sub'],
    setup: (row) => {
      row.fx.initRepo(row.folder);
      row.fx.initRepo(join(row.folder, 'sub'));
    },
    steps: [
      { kind: 'sync', locked: { '': 'main', sub: 'main' } },
      {
        act: (row) => row.git(join(row.folder, 'sub'), 'checkout', '-q', '-b', 'x'),
        kind: 'pause',
        reasons: ['mismatch:sub'],
        locked: { '': 'main', sub: 'main' },
      },
      {
        act: (row) => row.git(join(row.folder, 'sub'), 'checkout', '-q', 'main'),
        kind: 'sync',
        locked: { '': 'main', sub: 'main' },
      },
    ],
  },
  {
    name: 'a linked worktree folder switching branch pauses, and returning resumes',
    folder: 'wt',
    setup: (row) => {
      row.fx.initRepo(row.fx.path('repo'));
      row.git(row.fx.path('repo'), 'worktree', 'add', '-q', '-b', 'wt-branch', row.folder);
    },
    steps: [
      { kind: 'sync', locked: { '': 'wt-branch' } },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', '-b', 'x'),
        kind: 'pause',
        reasons: ['mismatch:'],
        locked: { '': 'wt-branch' },
      },
      {
        act: (row) => row.git(row.folder, 'checkout', '-q', 'wt-branch'),
        kind: 'sync',
        locked: { '': 'wt-branch' },
      },
    ],
  },
  {
    name: 'a submodule inside the folder pauses until it is removed',
    nested: ['sub'],
    setup: (row) => {
      row.fx.initRepo(row.fx.path('lib'));
      row.fx.initRepo(row.folder);
    },
    steps: [
      { kind: 'sync', locked: MAIN },
      {
        act: (row) => row.git(row.folder, 'submodule', 'add', '-q', row.fx.path('lib'), 'sub'),
        kind: 'pause',
        reasons: ['submodule:sub'],
        locked: MAIN,
      },
      { call: 'switch', kind: 'refused', reasons: ['submodule:sub'], locked: MAIN },
      {
        act: (row) => {
          row.git(row.folder, 'rm', '-q', '-f', 'sub');
          rmSync(join(row.folder, '.git', 'modules'), { recursive: true, force: true });
          row.fx.commit(row.folder, 'drop submodule');
        },
        kind: 'sync',
        locked: MAIN,
      },
    ],
  },
  {
    name: 'a folder that is a submodule at a path starting with two dots pauses',
    folder: 'super/..lib',
    setup: (row) => {
      row.fx.initRepo(row.fx.path('lib'));
      row.fx.initRepo(row.fx.path('super'));
      row.git(row.fx.path('super'), 'submodule', 'add', '-q', row.fx.path('lib'), '..lib');
    },
    steps: [
      { kind: 'pause', reasons: ['submodule:'], locked: MAIN },
      { call: 'switch', kind: 'refused', reasons: ['submodule:'], locked: MAIN },
    ],
  },
];
