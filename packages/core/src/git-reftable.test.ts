import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  configureTestGitRepository,
  isUnsupportedReftableError,
} from '../../../test-support/configure-git-fixture.test-helper.ts';
import {
  branchLogMark,
  discoverGitRepository,
  type GitHeadResult,
  type GitRepository,
  type ReftableReaderOptions,
  renamedBranch,
  withReftableRefs,
} from './git-repository.ts';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function gitWith(env: Record<string, string>, cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.excludesFile=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=t@example.com',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        ...env,
      },
    },
  );
}

function git(cwd: string, ...args: string[]): string {
  return gitWith({}, cwd, ...args);
}

function temporary(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function supportsReftable(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'ok-git-reftable-probe-'));
  try {
    gitWith({ LC_ALL: 'C' }, probe, 'init', '-q', '--ref-format=reftable');
    return true;
  } catch (error) {
    if (isUnsupportedReftableError(error)) return false;
    throw error;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const reftable = supportsReftable();
const posix = process.platform !== 'win32';

function unborn(): string {
  const root = temporary('ok-git-reftable-');
  git(root, 'init', '-q', '--ref-format=reftable', '-b', 'main');
  configureTestGitRepository(root);
  return root;
}

function reftableRepository(): string {
  const root = unborn();
  writeFileSync(join(root, 'note.md'), 'one\n');
  git(root, 'add', 'note.md');
  git(root, 'commit', '-q', '-m', 'one');
  return root;
}

function repositoryAt(path: string, options: ReftableReaderOptions = {}): GitRepository {
  const found = discoverGitRepository(path);
  if (found.kind !== 'repository') throw new Error(`no repository at ${path}`);
  return withReftableRefs(found.repository, options);
}

function storageOf(path: string, options: ReftableReaderOptions = {}) {
  return repositoryAt(path, options).refStorage?.read();
}

function rootRefsOf(path: string): ReadonlySet<string> {
  const storage = storageOf(path);
  if (storage?.kind !== 'read') throw new Error(`${path} refs are ${JSON.stringify(storage)}`);
  return storage.rootRefs;
}

function headOf(path: string, options: ReftableReaderOptions = {}): string {
  const head = repositoryAt(path, options).readHead();
  if (head.kind === 'branch') return head.ref;
  if (head.kind === 'detached') return `detached:${head.oid}`;
  throw new Error(`${path} HEAD is ${JSON.stringify(head)}`);
}

function leftoverLooseLogs(root: string): { readonly looseMark: string; rename(): void } {
  const oid = git(root, 'rev-parse', 'HEAD').trim();
  const logs = join(root, '.git', 'logs', 'refs', 'heads');
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(logs, 'main'),
    `${'0'.repeat(40)} ${oid} Test <t@example.com> 1700000000 +0000\tbranch: Created from HEAD\n`,
  );
  const found = discoverGitRepository(root);
  if (found.kind !== 'repository') throw new Error('no repository');
  const looseMark = branchLogMark(found.repository, 'refs/heads/main');
  if (looseMark === undefined) throw new Error('the loose reflog gave no mark');
  return {
    looseMark,
    rename: () => {
      git(root, 'branch', '-q', '-m', 'main', 'renamed');
      renameSync(join(logs, 'main'), join(logs, 'renamed'));
      appendFileSync(
        join(logs, 'renamed'),
        `${oid} ${oid} Test <t@example.com> 1700000001 +0000\tBranch: renamed refs/heads/main to refs/heads/renamed\n`,
      );
    },
  };
}

function headFaultOnce(
  path: string,
  fault: GitHeadResult,
): { readonly repository: GitRepository; arm(): void } {
  const found = discoverGitRepository(path);
  if (found.kind !== 'repository') throw new Error(`no repository at ${path}`);
  const raw = found.repository;
  let armed = false;
  return {
    arm: () => {
      armed = true;
    },
    repository: withReftableRefs({
      kind: raw.kind,
      projectRoot: raw.projectRoot,
      projectSubPath: raw.projectSubPath,
      gitPath: raw.gitPath,
      gitDir: raw.gitDir,
      readCommonDir: () => raw.readCommonDir(),
      readRemoteUrl: (remote) => raw.readRemoteUrl(remote),
      readRef: (ref) => raw.readRef(ref),
      readHead: () => {
        if (!armed) return raw.readHead();
        armed = false;
        return fault;
      },
    }),
  };
}

const HEAD_FAULTS: readonly (readonly [string, GitHeadResult, string])[] = [
  [
    'unreadable',
    { kind: 'unreadable', cause: Object.assign(new Error('denied'), { code: 'EACCES' }) },
    'head-unreadable:EACCES',
  ],
  ['malformed', { kind: 'malformed', raw: 'not a ref' }, 'head-malformed'],
  ['absent', { kind: 'absent' }, 'head-absent'],
];

function fakeGit(body: string): string {
  const directory = temporary('ok-git-reftable-fake-');
  const path = join(directory, 'git');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function tablesList(root: string): string {
  const path = join(root, '.git', 'reftable', 'tables.list');
  return `${statSync(path).ino}:${readFileSync(path, 'utf8')}`;
}

describe.skipIf(!reftable)('a reftable repository read through git', () => {
  test('reads the checked-out branch, a switch that moves no branch, and a detached checkout', () => {
    const root = reftableRepository();
    const main = headOf(root);
    expect(main).toBe('refs/heads/main');
    git(root, 'branch', 'feature');
    expect(headOf(root)).toBe(main);
    git(root, 'switch', '-q', 'feature');
    expect(headOf(root)).toBe('refs/heads/feature');
    git(root, 'switch', '-q', 'main');
    expect(headOf(root)).toBe(main);
    git(root, 'checkout', '-q', '--detach');
    const oid = git(root, 'rev-parse', 'HEAD').trim();
    expect(headOf(root)).toBe(`detached:${oid}`);
  });

  test('reads an unborn branch as that branch', () => {
    expect(headOf(unborn())).toBe('refs/heads/main');
  });

  test('reads a linked worktree by its own HEAD', () => {
    const root = reftableRepository();
    const linked = join(temporary('ok-git-reftable-linked-'), 'side');
    git(root, 'worktree', 'add', '-q', '-b', 'side', linked);
    const main = headOf(root);
    expect(headOf(linked)).toBe('refs/heads/side');
    git(linked, 'checkout', '-q', '--detach');
    expect(headOf(linked)).toMatch(/^detached:/);
    expect(headOf(root)).toBe(main);
  });

  test('lists the marker of a cherry-pick stopped on a conflict, which Git keeps inside the ref store', () => {
    const root = reftableRepository();
    git(root, 'switch', '-q', '-c', 'feature');
    writeFileSync(join(root, 'note.md'), 'feature\n');
    git(root, 'commit', '-q', '-am', 'feature');
    git(root, 'switch', '-q', 'main');
    writeFileSync(join(root, 'note.md'), 'main\n');
    git(root, 'commit', '-q', '-am', 'main');
    expect(() => git(root, 'cherry-pick', 'feature')).toThrow();
    expect(existsSync(join(root, '.git', 'CHERRY_PICK_HEAD'))).toBe(false);
    expect(rootRefsOf(root).has('CHERRY_PICK_HEAD')).toBe(true);
    git(root, 'cherry-pick', '--abort');
    expect(rootRefsOf(root).has('CHERRY_PICK_HEAD')).toBe(false);
  });

  test('never follows a renamed branch, so a recreated branch of the same name cannot inherit its rename', () => {
    const root = reftableRepository();
    git(root, 'switch', '-q', '-c', 'other');
    const repo = repositoryAt(root);
    const main = branchLogMark(repo, 'refs/heads/main');
    expect(main).toBeUndefined();
    git(root, 'branch', '-q', '-m', 'main', 'renamed');
    expect(renamedBranch(repositoryAt(root), 'refs/heads/main', main)).toEqual({ kind: 'none' });
    const at = { GIT_COMMITTER_DATE: '1700000000 +0000' };
    gitWith(at, root, 'branch', '-q', 'feature');
    const observed = branchLogMark(repositoryAt(root), 'refs/heads/feature');
    gitWith(at, root, 'branch', '-q', '-D', 'feature');
    gitWith(at, root, 'branch', '-q', 'feature');
    gitWith(at, root, 'branch', '-q', '-m', 'feature', 'elsewhere');
    expect(renamedBranch(repositoryAt(root), 'refs/heads/feature', observed)).toEqual({
      kind: 'none',
    });
  });

  test('never follows a rename through branch reflog files left beside the ref store', () => {
    const root = reftableRepository();
    git(root, 'switch', '-q', '-c', 'other');
    const { looseMark, rename } = leftoverLooseLogs(root);
    expect(branchLogMark(repositoryAt(root), 'refs/heads/main')).toBeUndefined();
    rename();
    expect(renamedBranch(repositoryAt(root), 'refs/heads/main', looseMark)).toEqual({
      kind: 'none',
    });
  });

  test.each(HEAD_FAULTS)(
    'a HEAD read that comes back %s once mints no mark and follows no rename through those reflog files',
    (_, fault, cause) => {
      const root = reftableRepository();
      git(root, 'switch', '-q', '-c', 'other');
      const { looseMark, rename } = leftoverLooseLogs(root);
      const faulty = headFaultOnce(root, fault);
      faulty.arm();
      expect(branchLogMark(faulty.repository, 'refs/heads/main')).toBeUndefined();
      faulty.arm();
      expect(branchLogMark(faulty.repository, 'refs/heads/main', looseMark)).toBe(looseMark);
      rename();
      faulty.arm();
      expect(renamedBranch(faulty.repository, 'refs/heads/main', looseMark)).toEqual({
        kind: 'unknown',
        cause,
      });
      expect(renamedBranch(faulty.repository, 'refs/heads/main', looseMark)).toEqual({
        kind: 'none',
      });
      faulty.arm();
      expect(faulty.repository.readRef('refs/heads/main').kind).toBe('unreadable');
    },
  );

  test('a loose repository waits out a HEAD read that fails once, then follows its renamed branch', () => {
    const root = temporary('ok-git-loose-');
    git(root, 'init', '-q', '-b', 'main');
    configureTestGitRepository(root);
    writeFileSync(join(root, 'note.md'), 'one\n');
    git(root, 'add', 'note.md');
    git(root, 'commit', '-q', '-m', 'one');
    git(root, 'switch', '-q', '-c', 'other');
    const faulty = headFaultOnce(root, {
      kind: 'unreadable',
      cause: Object.assign(new Error('denied'), { code: 'EACCES' }),
    });
    const mark = branchLogMark(faulty.repository, 'refs/heads/main');
    expect(mark).toBeDefined();
    git(root, 'branch', '-q', '-m', 'main', 'renamed');
    faulty.arm();
    expect(renamedBranch(faulty.repository, 'refs/heads/main', mark)).toEqual({
      kind: 'unknown',
      cause: 'head-unreadable:EACCES',
    });
    expect(renamedBranch(faulty.repository, 'refs/heads/main', mark)).toEqual({
      kind: 'renamed',
      ref: 'refs/heads/renamed',
    });
  });

  test('reads a symbolic branch as the symbolic ref it is, not as a missing branch', () => {
    const root = reftableRepository();
    git(root, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
    const repo = repositoryAt(root);
    expect(repo.readRef('refs/heads/alias')).toEqual({
      kind: 'present',
      storage: 'reftable',
      value: { kind: 'symbolic', target: 'refs/heads/main' },
    });
  });

  test('keeps the same HEAD when Git compacts the table stack', () => {
    const root = reftableRepository();
    const tableCount = (): number =>
      readFileSync(join(root, '.git', 'reftable', 'tables.list'), 'utf8')
        .trim()
        .split('\n').length;
    for (let branch = 0; branch < 32 && tableCount() < 2; branch++)
      git(root, '-c', 'reftable.autoCompaction=false', 'branch', `stacked-${branch}`);
    expect(tableCount()).toBeGreaterThan(1);
    const before = headOf(root);
    const tables = tablesList(root);
    git(root, 'pack-refs', '--all');
    expect(tablesList(root)).not.toBe(tables);
    expect(headOf(root)).toBe(before);
  });

  test('reads without writing the ref store', () => {
    const root = reftableRepository();
    git(root, 'branch', 'feature');
    const tables = tablesList(root);
    const files = readdirSync(join(root, '.git', 'reftable')).sort();
    const repo = repositoryAt(root);
    repo.readHead();
    repo.readRef('refs/heads/feature');
    expect(tablesList(root)).toBe(tables);
    expect(readdirSync(join(root, '.git', 'reftable')).sort()).toEqual(files);
  });

  test.skipIf(!posix)(
    'answers repeated reads from its cache and reads again after any ref change',
    () => {
      const root = reftableRepository();
      const calls = join(temporary('ok-git-reftable-calls-'), 'calls');
      writeFileSync(calls, '');
      const counting = fakeGit(`echo "$*" >> '${calls}'\nexec git "$@"`);
      const main = headOf(root, { git: counting });
      expect(headOf(root, { git: counting })).toBe(main);
      expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);
      git(root, 'switch', '-q', '-c', 'feature');
      expect(headOf(root, { git: counting })).toBe('refs/heads/feature');
      expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(2);
    },
  );

  test.skipIf(!posix)('skips a Git wrapper whose interpreter is missing', () => {
    const root = unborn();
    const bin = temporary('ok-git-reftable-stale-');
    writeFileSync(join(bin, 'git'), '#!/missing-interpreter-for-git-test\n', { mode: 0o755 });
    vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter));
    onTestFinished(() => vi.unstubAllEnvs());
    expect(headOf(root)).toBe('refs/heads/main');
  });

  test.skipIf(!posix)('keeps a real Git failure even when another Git is on PATH', () => {
    const root = unborn();
    const first = fakeGit('exit 128');
    vi.stubEnv('PATH', [dirname(first), process.env.PATH].join(delimiter));
    onTestFinished(() => vi.unstubAllEnvs());
    expect(storageOf(root)).toEqual({ kind: 'failed', cause: 'git-exit-128' });
  });

  test.skipIf(!posix)('enforces passive reads for both the ref listing and unborn HEAD', () => {
    const root = unborn();
    const calls = join(temporary('ok-git-reftable-policy-'), 'calls');
    const selected = process.env.DEVELOPER_DIR;
    const expectedDir = selected ?? '/test/Selected Xcode';
    vi.stubEnv('DEVELOPER_DIR', expectedDir);
    vi.stubEnv('OK_GIT_ENV_SENTINEL', 'parent-only');
    onTestFinished(() => vi.unstubAllEnvs());
    const recording = fakeGit(
      [
        `printf '%s\\0' "$DEVELOPER_DIR" "\${OK_GIT_ENV_SENTINEL-unset}" "\${NODE_ENV-unset}" >> '${calls}'`,
        `printf '%s\\0' "$GIT_NO_LAZY_FETCH" "\${GIT_ALLOW_PROTOCOL-unset}" "$@" >> '${calls}'`,
        `printf '\\n' >> '${calls}'`,
        selected === undefined ? 'unset DEVELOPER_DIR' : '',
        'exec git "$@"',
      ].join('\n'),
    );
    expect(headOf(root, { git: recording })).toBe('refs/heads/main');
    const invocations = readFileSync(calls, 'utf8').trimEnd().split('\n');
    expect(invocations).toHaveLength(2);
    for (const invocation of invocations) {
      const [developerDir, sentinel, nodeEnv, noLazyFetch, protocols, ...args] =
        invocation.split('\0');
      expect(developerDir).toBe(expectedDir);
      expect(sentinel).toBe('unset');
      expect(nodeEnv).toBe('unset');
      expect(noLazyFetch).toBe('1');
      expect(protocols).toBe('');
      expect(args).toEqual(
        expect.arrayContaining([
          '--no-pager',
          '--no-optional-locks',
          'core.fsmonitor=false',
          'core.hooksPath=/dev/null',
          'core.untrackedCache=false',
          'submodule.recurse=false',
          'protocol.allow=never',
          'protocol.ext.allow=never',
        ]),
      );
    }
  });

  test.skipIf(!posix)('runs git from outside the project folder', () => {
    const root = reftableRepository();
    const recorded = join(temporary('ok-git-reftable-cwd-'), 'cwd');
    const recording = fakeGit(`pwd -P > '${recorded}'\nexec git "$@"`);
    headOf(root, { git: recording });
    const cwd = readFileSync(recorded, 'utf8').trim();
    expect(cwd.startsWith(realpathSync(root))).toBe(false);
  });

  test("reads the other repository's branches once a linked worktree's commondir is rebound", () => {
    const root = reftableRepository();
    const linked = join(temporary('ok-git-reftable-linked-'), 'side');
    git(root, 'worktree', 'add', '-q', '-b', 'side', linked);
    const copy = join(temporary('ok-git-reftable-copy-'), 'copy');
    cpSync(root, copy, { recursive: true });
    git(copy, 'branch', 'only-in-copy');
    expect(repositoryAt(linked).readRef('refs/heads/only-in-copy')).toEqual({ kind: 'absent' });
    writeFileSync(join(root, '.git', 'worktrees', 'side', 'commondir'), `${join(copy, '.git')}\n`);
    expect(repositoryAt(linked).readRef('refs/heads/only-in-copy')).toMatchObject({
      kind: 'present',
      storage: 'reftable',
    });
  });

  test.skipIf(!posix)(
    'reports a ref store that changed during the read instead of caching it',
    () => {
      const root = reftableRepository();
      const once = join(temporary('ok-git-reftable-once-'), 'raced');
      const racing = fakeGit(
        [
          'git "$@"',
          'status=$?',
          `if [ ! -e '${once}' ]; then : > '${once}'; git -C '${root}' -c user.name=T -c user.email=t@e branch racer; fi`,
          'exit $status',
        ].join('\n'),
      );
      expect(storageOf(root, { git: racing })).toEqual({ kind: 'raced' });
      expect(storageOf(root, { git: racing })?.kind).toBe('read');
    },
  );

  test.skipIf(!posix)('reports why git could not read the refs', () => {
    const root = reftableRepository();
    for (const [options, cause] of [
      [{ git: join(temporary('ok-git-reftable-none-'), 'missing-git') }, 'git-ENOENT'],
      [{ git: fakeGit('exit 1') }, 'git-exit-1'],
      [{ git: fakeGit('exit 128') }, 'git-exit-128'],
      [{ git: fakeGit("printf 'HEAD\\0nonsense\\0\\n'") }, 'reftable-head-malformed'],
      [
        {
          git: fakeGit("printf 'HEAD\\0\\0refs/heads/main\\nrefs/heads/main\\0nonsense\\0\\n'"),
        },
        'reftable-listing-malformed',
      ],
    ] as const) {
      git(root, 'branch', `force-reread-${cause}`);
      expect(storageOf(root, options)).toEqual({ kind: 'failed', cause });
    }
  });

  test.skipIf(!posix)(
    'kills a git that outlives its timeout and reports the timeout',
    { timeout: 30_000 },
    () => {
      const root = reftableRepository();
      const pidFile = join(temporary('ok-git-reftable-pid-'), 'pid');
      const sleeping = fakeGit(`echo $$ > '${pidFile}'\nexec sleep 30`);
      const state = storageOf(root, { git: sleeping, timeoutMs: 3_000 });
      expect(state).toEqual({ kind: 'failed', cause: 'git-ETIMEDOUT' });
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    },
  );

  test.skipIf(!posix)(
    'holds a failed read without running git again until the refs change or the hold expires',
    () => {
      const root = reftableRepository();
      const calls = join(temporary('ok-git-reftable-calls-'), 'calls');
      writeFileSync(calls, '');
      const failing = fakeGit(`echo "$*" >> '${calls}'\nexit 1`);
      const runs = (): number => readFileSync(calls, 'utf8').split('\n').filter(Boolean).length;
      const held = { kind: 'failed', cause: 'git-exit-1' };
      vi.useFakeTimers({ toFake: ['performance'] });
      try {
        expect(storageOf(root, { git: failing })).toEqual(held);
        expect(storageOf(root, { git: failing })).toEqual(held);
        expect(runs()).toBe(1);
        vi.advanceTimersByTime(29_000);
        expect(storageOf(root, { git: failing })).toEqual(held);
        expect(runs()).toBe(1);
        vi.advanceTimersByTime(2_000);
        expect(storageOf(root, { git: failing })).toEqual(held);
        expect(runs()).toBe(2);
        git(root, 'branch', 'moved');
        expect(storageOf(root, { git: failing })).toEqual(held);
        expect(runs()).toBe(3);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test('names a ref store it cannot stat or read by its error code alone', () => {
    const root = reftableRepository();
    const tables = join(root, '.git', 'reftable', 'tables.list');
    rmSync(tables);
    mkdirSync(tables);
    expect(storageOf(root)).toEqual({ kind: 'failed', cause: 'store-EISDIR' });
  });

  test.skipIf(!posix)(
    'reads refs when probing a tool directory fails with an error other than ENOENT',
    () => {
      const root = reftableRepository();
      const home = temporary('ok-git-reftable-home-');
      symlinkSync(join(home, '.local'), join(home, '.local'));
      const previous = process.env.HOME;
      process.env.HOME = home;
      onTestFinished(() => {
        process.env.HOME = previous;
      });
      expect(headOf(root)).toBe('refs/heads/main');
    },
  );
});
