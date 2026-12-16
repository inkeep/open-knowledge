import { chmodSync, copyFileSync, linkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type BranchLock,
  type BranchLockObservation,
  type BranchPauseReason,
  decideBranchLock,
  NO_BRANCH_LOCK,
  parseBranchLock,
  switchBranchLock,
} from './branch-lock.ts';
import { IMMEDIATE, MAIN, ROWS, type RowContext } from './branch-lock-rows.test-helper.ts';
import { discoverGitCoverage } from './discovery.ts';
import { observeGitCoverageFromFiles } from './file-discovery.ts';
import {
  createGitFixture,
  type GitFixture,
  gitSupportsReftable,
} from './git-fixture.test-helper.ts';
import type { TrustedGit } from './git-read.ts';

type ObservationBuilder = (
  git: TrustedGit,
  folder: string,
  nested: readonly string[],
) => Promise<BranchLockObservation>;

const BUILDERS: ReadonlyArray<readonly [string, ObservationBuilder]> = [
  ['file reads', async (_git, folder, nested) => observeGitCoverageFromFiles(folder, nested)],
  [
    "Cloud's discovery",
    async (git, folder, nested) => ({
      ...observeGitCoverageFromFiles(folder, nested),
      discovery: await discoverGitCoverage(folder, { git: { kind: 'available', git } }),
    }),
  ],
];

function summarize(reason: BranchPauseReason): string {
  switch (reason.kind) {
    case 'unreadable':
      return 'unreadable';
    case 'submodule':
      return `submodule:${reason.path}`;
    default:
      return `${reason.kind}:${reason.coverageRoot ?? ''}`;
  }
}

function lockedBranches(lock: BranchLock): Record<string, string> | null {
  if (lock.policy === null) return null;
  return Object.fromEntries(
    lock.policy.associations.map((a) => [a.coverageRoot, a.branchRef.replace('refs/heads/', '')]),
  );
}

describe.each(BUILDERS)('the branch lock rules over %s', (_label, build) => {
  let fx: GitFixture;
  let git: TrustedGit;
  let reftable: boolean;

  beforeEach(async () => {
    fx = createGitFixture('ok-branch-lock-');
    git = await fx.trustedGit();
    reftable = gitSupportsReftable(fx);
  });

  afterEach(() => {
    fx.cleanup();
  });

  for (const row of ROWS) {
    it(row.name, async (test) => {
      if (row.reftable && !reftable) {
        test.skip(`git ${git.version} predates reftable support (needs 2.45)`);
      }
      const context: RowContext = {
        fx,
        folder: fx.path(...(row.folder ?? 'brain').split('/')),
        git: (cwd, ...args) => fx.git(cwd, args),
        attempt: (cwd, ...args) => {
          expect(() => fx.git(cwd, args)).toThrow();
        },
      };
      row.setup(context);
      let lock = NO_BRANCH_LOCK;
      for (const [index, step] of row.steps.entries()) {
        step.act?.(context);
        const observation = await build(git, context.folder, row.nested ?? []);
        const where = `step ${index}`;
        if (step.call === 'switch') {
          const result = switchBranchLock(lock, observation);
          expect(result.kind, where).toBe(step.kind);
          if (result.kind === 'refused') {
            expect(result.reasons.map(summarize).sort(), where).toEqual(step.reasons);
          } else {
            lock = result.next;
          }
        } else {
          const decision = decideBranchLock(lock, observation, IMMEDIATE);
          expect(decision.kind, where).toBe(step.kind);
          const reasons = decision.kind === 'pause' ? decision.reasons : [];
          expect(reasons.map(summarize).sort(), where).toEqual(step.reasons ?? []);
          if (step.marker !== undefined) {
            const markers = reasons.flatMap((r) => (r.kind === 'busy' ? r.markers : []));
            expect(markers, where).toContain(step.marker);
          }
          if (step.events !== undefined) {
            expect(
              decision.events.map((e) => `${e.kind}:${e.coverageRoot}`),
              where,
            ).toEqual(step.events);
          }
          lock = decision.next;
        }
        expect(lockedBranches(lock), where).toEqual(step.locked);
        if (step.paused !== undefined) expect(lock.paused, where).toBe(step.paused);
        expect(parseBranchLock(JSON.parse(JSON.stringify(lock))), where).toEqual(lock);
      }
    });
  }

  it('pauses with nothing locked when HEAD names a branch git check-ref-format --branch refuses', async () => {
    const folder = fx.initRepo(fx.path('brain'));
    fx.git(folder, ['symbolic-ref', 'HEAD', 'refs/heads/-x']);
    const observation = await build(git, folder, []);
    const decision = decideBranchLock(NO_BRANCH_LOCK, observation, IMMEDIATE);
    expect(decision.kind).toBe('pause');
    expect(decision.kind === 'pause' ? decision.reasons.map(summarize) : []).toEqual([
      'unreadable',
    ]);
    expect(lockedBranches(decision.next)).toBeNull();
    expect(switchBranchLock(NO_BRANCH_LOCK, observation).kind).toBe('refused');
  });
});

describe('the branch lock rules where only one builder can run them', () => {
  let fx: GitFixture;
  let git: TrustedGit;

  beforeEach(async () => {
    fx = createGitFixture('ok-branch-lock-');
    git = await fx.trustedGit();
  });

  afterEach(() => {
    fx.cleanup();
  });

  it("drops the lock of a repository that moved under an excluded directory, over Cloud's discovery", async () => {
    const folder = fx.initRepo(fx.path('brain'));
    fx.initRepo(join(folder, 'sub'));
    const observe = async (excluded: string | null) => ({
      ...observeGitCoverageFromFiles(folder, ['sub']),
      discovery: await discoverGitCoverage(folder, {
        git: { kind: 'available', git },
        isDirExcluded: (dir) => dir === excluded,
      }),
    });
    const first = decideBranchLock(NO_BRANCH_LOCK, await observe(null), IMMEDIATE);
    expect(lockedBranches(first.next)).toEqual({ '': 'main', sub: 'main' });
    const second = decideBranchLock(first.next, await observe('sub'), IMMEDIATE);
    expect(second.kind).toBe('sync');
    expect(second.events).toEqual([{ kind: 'dropped', coverageRoot: 'sub' }]);
    expect(lockedBranches(second.next)).toEqual(MAIN);
  });
});

describe('the settle before a second read counts', () => {
  let fx: GitFixture;

  beforeEach(() => {
    fx = createGitFixture('ok-branch-lock-');
  });

  afterEach(() => {
    fx.cleanup();
  });

  it('keeps a removed .git settling until the settle period has passed, then drops the lock', () => {
    const folder = fx.initRepo(fx.path('brain'));
    const decide = (lock: BranchLock, now: number) =>
      decideBranchLock(lock, observeGitCoverageFromFiles(folder, []), { now, settleMs: 200 });
    const locked = decide(NO_BRANCH_LOCK, 0);
    expect(lockedBranches(locked.next)).toEqual(MAIN);
    rmSync(join(folder, '.git'), { recursive: true, force: true });

    const first = decide(locked.next, 1_000);
    expect(first.kind).toBe('settle');
    const early = decide(first.next, 1_150);
    expect(early.kind).toBe('settle');
    expect(early.next.pending).toEqual([
      { coverageRoot: '', kind: 'repository-missing', since: 1_000 },
    ]);
    const settled = decide(early.next, 1_200);
    expect(settled.kind).toBe('sync');
    expect(settled.events).toEqual([{ kind: 'dropped', coverageRoot: '' }]);
    expect(settled.next).toEqual(NO_BRANCH_LOCK);
  });

  it('restarts a settle whose persisted start lies ahead of the clock, then drops the lock', () => {
    const folder = fx.initRepo(fx.path('brain'));
    const decide = (lock: BranchLock, now: number) =>
      decideBranchLock(lock, observeGitCoverageFromFiles(folder, []), { now, settleMs: 200 });
    const locked = decide(NO_BRANCH_LOCK, 0);
    rmSync(join(folder, '.git'), { recursive: true, force: true });
    const persisted: BranchLock = {
      ...locked.next,
      pending: [{ coverageRoot: '', kind: 'repository-missing', since: 50_000 }],
    };

    const first = decide(persisted, 1_000);
    expect(first.kind).toBe('settle');
    expect(first.next.pending).toEqual([
      { coverageRoot: '', kind: 'repository-missing', since: 1_000 },
    ]);
    const settled = decide(first.next, 1_200);
    expect(settled.kind).toBe('sync');
    expect(settled.events).toEqual([{ kind: 'dropped', coverageRoot: '' }]);
  });
});

describe('parseBranchLock', () => {
  let fx: GitFixture;

  beforeEach(() => {
    fx = createGitFixture('ok-branch-lock-');
  });

  afterEach(() => {
    fx.cleanup();
  });

  it('reads back the empty lock', () => {
    expect(parseBranchLock(JSON.parse(JSON.stringify(NO_BRANCH_LOCK)))).toEqual(NO_BRANCH_LOCK);
  });

  it.each([
    ['a no-break space', 'docs draft'],
    ['an ideographic space', 'docs　draft'],
    ['an at sign and braces', 'a@b{c}'],
  ])('reads back a lock saved on a branch whose name holds %s', (_label, name) => {
    const folder = fx.initRepo(fx.path('brain'));
    fx.git(folder, ['checkout', '-q', '-b', name]);
    const locked = decideBranchLock(
      NO_BRANCH_LOCK,
      observeGitCoverageFromFiles(folder, []),
      IMMEDIATE,
    );
    expect(lockedBranches(locked.next)).toEqual({ '': name });
    expect(parseBranchLock(JSON.parse(JSON.stringify(locked.next)))).toEqual(locked.next);
  });

  it('accepts exactly the branch names git check-ref-format accepts, except a leading dash', () => {
    const folder = fx.initRepo(fx.path('brain'));
    const locked = decideBranchLock(
      NO_BRANCH_LOCK,
      observeGitCoverageFromFiles(folder, []),
      IMMEDIATE,
    ).next;
    const lockOn = (name: string): unknown => {
      const stored = JSON.parse(JSON.stringify(locked));
      stored.policy.associations[0].branchRef = `refs/heads/${name}`;
      return stored;
    };
    const gitAccepts = (name: string): boolean => {
      try {
        fx.git(folder, ['check-ref-format', `refs/heads/${name}`]);
        return true;
      } catch {
        return false;
      }
    };
    const names = [
      'docs draft',
      'docs　draft',
      'feat/x',
      'a.b',
      'a@b',
      'a{b}',
      'a#b',
      'ü',
      'a b',
      'a\tb',
      'a..b',
      'a~b',
      'a^b',
      'a:b',
      'a?b',
      'a*b',
      'a[b',
      'a\\b',
      'a.lock',
      'a/b.lock/c',
      '.a',
      'a/.b',
      'a.',
      'a@{b',
      '@',
      'a//b',
      'a/',
      '',
    ];
    const verdicts = names.map((name) => [name, parseBranchLock(lockOn(name)) !== null]);
    expect(verdicts).toEqual(names.map((name) => [name, gitAccepts(name)]));
    expect(gitAccepts('-dash')).toBe(true);
    expect(parseBranchLock(lockOn('-dash'))).toBeNull();
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a missing pending list', { policy: null, logMarks: {}, paused: false }],
    ['a non-boolean paused', { policy: null, logMarks: {}, paused: 'yes', pending: [] }],
    ['a non-string log mark', { policy: null, logMarks: { '': 5 }, paused: false, pending: [] }],
    [
      'an unknown pending kind',
      {
        policy: null,
        logMarks: {},
        paused: false,
        pending: [{ coverageRoot: '', kind: 'later', since: 0 }],
      },
    ],
    [
      'a pending entry without a time',
      {
        policy: null,
        logMarks: {},
        paused: false,
        pending: [{ coverageRoot: '', kind: 'ref-missing' }],
      },
    ],
    ['a malformed policy', { policy: { version: 2 }, logMarks: {}, paused: false, pending: [] }],
  ])('rejects %s', (_label, value) => {
    expect(parseBranchLock(value)).toBeNull();
  });
});

const childProcess: Record<string, unknown> = createRequire(import.meta.url)('node:child_process');
const SPAWN_ENTRY_POINTS = [
  'spawn',
  'spawnSync',
  'execFile',
  'execFileSync',
  'exec',
  'execSync',
  'fork',
];

async function spawnsDuring(work: () => Promise<void> | void): Promise<string[]> {
  const spawns: string[] = [];
  const originals = new Map(SPAWN_ENTRY_POINTS.map((name) => [name, childProcess[name]]));
  for (const [name, original] of originals) {
    if (typeof original !== 'function') continue;
    childProcess[name] = (...args: unknown[]) => {
      spawns.push(`${name} ${String(args[0])}`);
      return Reflect.apply(original, childProcess, args);
    };
  }
  syncBuiltinESMExports();
  try {
    await work();
  } finally {
    for (const [name, original] of originals) childProcess[name] = original;
    syncBuiltinESMExports();
  }
  return spawns;
}

describe('the file-read builder on the files ref backend', () => {
  let fx: GitFixture;
  let git: TrustedGit;

  beforeEach(async () => {
    fx = createGitFixture('ok-branch-lock-');
    git = await fx.trustedGit();
  });

  afterEach(() => {
    fx.cleanup();
  });

  it("starts no child process, while the same counter sees Cloud's discovery start git", async () => {
    const folder = fx.initRepo(fx.path('brain'));
    const sub = fx.initRepo(join(folder, 'sub'));
    const real = await spawnsDuring(async () => {
      await discoverGitCoverage(folder, { git: { kind: 'available', git } });
    });
    expect(real.length).toBeGreaterThan(0);

    let lock = NO_BRANCH_LOCK;
    const kinds: string[] = [];
    const record = () =>
      spawnsDuring(() => {
        const decision = decideBranchLock(
          lock,
          observeGitCoverageFromFiles(folder, ['sub']),
          IMMEDIATE,
        );
        kinds.push(decision.kind);
        lock = decision.next;
      });

    expect(await record()).toEqual([]);
    fx.git(folder, ['branch', '-m', 'main', 'renamed']);
    expect(await record()).toEqual([]);
    fx.git(sub, ['checkout', '-q', '-b', 'x']);
    expect(await record()).toEqual([]);
    writeFileSync(join(folder, '.git', 'index.lock'), '');
    expect(await record()).toEqual([]);
    rmSync(join(sub, '.git'), { recursive: true, force: true });
    expect(await record()).toEqual([]);
    expect(
      await spawnsDuring(() =>
        switchBranchLock(lock, observeGitCoverageFromFiles(folder, ['sub'])),
      ),
    ).toEqual([]);
    expect(kinds).toEqual(['sync', 'sync', 'pause', 'pause', 'pause']);
    expect(lockedBranches(lock)).toEqual({ '': 'renamed', sub: 'main' });
  });
});

describe('the file-read builder on the reftable backend', () => {
  let fx: GitFixture;
  let trusted: TrustedGit;

  beforeEach(async () => {
    fx = createGitFixture('ok-branch-lock-');
    trusted = await fx.trustedGit();
  });

  afterEach(() => {
    fx.cleanup();
  });

  const reftableRepository = (): string => {
    const folder = fx.path('brain');
    fx.git(fx.base, ['init', '-q', '--ref-format=reftable', '-b', 'main', folder]);
    fx.commit(folder, 'first', { 'a.md': 'a\n' });
    return folder;
  };

  const pauseReasons = (folder: string): readonly BranchPauseReason[] | 'not paused' => {
    const decision = decideBranchLock(
      NO_BRANCH_LOCK,
      observeGitCoverageFromFiles(folder, []),
      IMMEDIATE,
    );
    return decision.kind === 'pause' ? decision.reasons : 'not paused';
  };

  const unreadableOnce: readonly BranchPauseReason[] = [
    { kind: 'unreadable', coverageRoot: null, cause: 'metadata-unreadable' },
  ];

  it('pauses once as unreadable when Git cannot read the ref stack', (context) => {
    if (!gitSupportsReftable(fx)) context.skip(`git ${trusted.version} predates reftable`);
    const folder = reftableRepository();
    writeFileSync(join(folder, '.git', 'reftable', 'tables.list'), 'not-a-table\n');
    expect(pauseReasons(folder)).toEqual(unreadableOnce);
  });

  const whileGitRaces = <T>(folder: string, work: () => T): T => {
    const bin = fx.path('racing-bin');
    const head = join(folder, '.git', 'HEAD');
    fx.write(
      join(bin, 'git'),
      `#!/bin/sh\ncp '${head}' '${head}.swap' && mv '${head}.swap' '${head}'\nexec '${trusted.executable}' "$@"\n`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
    try {
      return work();
    } finally {
      process.env.PATH = path;
    }
  };

  it.skipIf(process.platform === 'win32')(
    'pauses once as unreadable when the ref stack changes while Git reads it',
    (context) => {
      if (!gitSupportsReftable(fx)) context.skip(`git ${trusted.version} predates reftable`);
      const folder = reftableRepository();
      expect(whileGitRaces(folder, () => pauseReasons(folder))).toEqual(unreadableOnce);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps a stopped cherry-pick paused when the ref stack changes after discovery read it',
    (context) => {
      if (!gitSupportsReftable(fx)) context.skip(`git ${trusted.version} predates reftable`);
      const folder = reftableRepository();
      fx.git(folder, ['checkout', '-q', '-b', 'side']);
      fx.commit(folder, 'side', { 'a.md': 'side\n' });
      fx.git(folder, ['checkout', '-q', 'main']);
      fx.commit(folder, 'main', { 'a.md': 'main\n' });
      expect(() => fx.git(folder, ['cherry-pick', 'side'])).toThrow();
      const observation = observeGitCoverageFromFiles(folder, []);

      const clean = decideBranchLock(NO_BRANCH_LOCK, observation, IMMEDIATE);
      expect(clean.kind === 'pause' ? clean.reasons : 'not paused').toEqual([
        { kind: 'busy', coverageRoot: '', markers: ['CHERRY_PICK_HEAD'] },
      ]);

      const head = join(folder, '.git', 'HEAD');
      linkSync(head, fx.path('held-head'));
      copyFileSync(head, `${head}.swap`);
      renameSync(`${head}.swap`, head);
      const changed: readonly BranchPauseReason[] = [
        { kind: 'busy', coverageRoot: '', markers: ['reftable-changed'] },
      ];
      whileGitRaces(folder, () => {
        const decision = decideBranchLock(NO_BRANCH_LOCK, observation, IMMEDIATE);
        expect(decision.kind === 'pause' ? decision.reasons : 'not paused').toEqual(changed);
        expect(switchBranchLock(NO_BRANCH_LOCK, observation)).toEqual({
          kind: 'refused',
          reasons: changed,
        });
      });
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).for([
    ['malformed', 'head-malformed', (head: string) => writeFileSync(head, 'garbage\n')],
    ['unreadable', 'head-unreadable:EACCES', (head: string) => chmodSync(head, 0o000)],
  ] as const)(
    'keeps a stopped cherry-pick paused when HEAD becomes %s after discovery read it',
    ([, marker, spoil], context) => {
      if (!gitSupportsReftable(fx)) context.skip(`git ${trusted.version} predates reftable`);
      const folder = reftableRepository();
      fx.git(folder, ['checkout', '-q', '-b', 'side']);
      fx.commit(folder, 'side', { 'a.md': 'side\n' });
      fx.git(folder, ['checkout', '-q', 'main']);
      fx.commit(folder, 'main', { 'a.md': 'main\n' });
      expect(() => fx.git(folder, ['cherry-pick', 'side'])).toThrow();
      const observation = observeGitCoverageFromFiles(folder, []);
      const clean = decideBranchLock(NO_BRANCH_LOCK, observation, IMMEDIATE);
      expect(clean.kind === 'pause' ? clean.reasons : 'not paused').toEqual([
        { kind: 'busy', coverageRoot: '', markers: ['CHERRY_PICK_HEAD'] },
      ]);

      spoil(join(folder, '.git', 'HEAD'));
      const spoiled: readonly BranchPauseReason[] = [
        { kind: 'busy', coverageRoot: '', markers: [marker] },
      ];
      const decision = decideBranchLock(NO_BRANCH_LOCK, observation, IMMEDIATE);
      expect(decision.kind === 'pause' ? decision.reasons : 'not paused').toEqual(spoiled);
      expect(switchBranchLock(NO_BRANCH_LOCK, observation)).toEqual({
        kind: 'refused',
        reasons: spoiled,
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'pauses as unreadable when Git fails to read the ref stack after discovery read it',
    (context) => {
      if (!gitSupportsReftable(fx)) context.skip(`git ${trusted.version} predates reftable`);
      const folder = reftableRepository();
      const observation = observeGitCoverageFromFiles(folder, []);
      expect(decideBranchLock(NO_BRANCH_LOCK, observation, IMMEDIATE).kind).toBe('sync');

      const head = join(folder, '.git', 'HEAD');
      linkSync(head, fx.path('held-head'));
      copyFileSync(head, `${head}.swap`);
      renameSync(`${head}.swap`, head);
      const bin = fx.path('failing-bin');
      fx.write(join(bin, 'git'), '#!/bin/sh\nexit 1\n');
      chmodSync(join(bin, 'git'), 0o755);
      const unreadable: readonly BranchPauseReason[] = [
        {
          kind: 'busy',
          coverageRoot: '',
          markers: [expect.stringMatching(/^reftable-unreadable:./)],
        },
      ];
      const path = process.env.PATH;
      process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
      try {
        const decision = decideBranchLock(NO_BRANCH_LOCK, observation, IMMEDIATE);
        expect(decision.kind === 'pause' ? decision.reasons : 'not paused').toEqual(unreadable);
        expect(switchBranchLock(NO_BRANCH_LOCK, observation)).toEqual({
          kind: 'refused',
          reasons: unreadable,
        });
      } finally {
        process.env.PATH = path;
      }
    },
  );
});

describe('the file-read builder on a .git pointer file', () => {
  let fx: GitFixture;

  beforeEach(() => {
    fx = createGitFixture('ok-branch-lock-');
  });

  afterEach(() => {
    fx.cleanup();
  });

  it.each([
    ['names no gitdir', () => 'not a pointer\n'],
    [
      'names a directory that is gone',
      (fixture: GitFixture) => `gitdir: ${fixture.path('gone')}\n`,
    ],
  ])('pauses as unreadable, not dropping the lock, when the pointer %s', (_label, pointer) => {
    const folder = fx.initRepo(fx.path('brain'));
    const locked = decideBranchLock(NO_BRANCH_LOCK, observeGitCoverageFromFiles(folder, []), {
      now: 0,
      settleMs: 200,
    });
    expect(lockedBranches(locked.next)).toEqual(MAIN);
    rmSync(join(folder, '.git'), { recursive: true, force: true });
    writeFileSync(join(folder, '.git'), pointer(fx));

    const decision = decideBranchLock(locked.next, observeGitCoverageFromFiles(folder, []), {
      now: 1_000,
      settleMs: 200,
    });
    expect(decision.kind === 'pause' ? decision.reasons : decision.kind).toEqual([
      { kind: 'unreadable', coverageRoot: null, cause: 'metadata-malformed' },
    ]);
    expect(lockedBranches(decision.next)).toEqual(MAIN);
  });
});
