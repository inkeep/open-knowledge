import childProcess from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { aroundAll, expect } from 'vitest';
import { isGeneratedOutput } from './generated-files';
import { readClosures } from './read-declarations-closure';
import {
  type Declared,
  declaredReadsOf,
  display,
  LISTING_BUFFER_BYTES,
  OK_ROOT,
} from './read-declarations-lookup';
import { declares, matchingPaths, withDerivedReads } from './read-declarations-match';
import {
  installReadObserver,
  observerNodeOptions,
  READ_LOG_ENV,
  READ_ROOT_ENV,
  syncReadObserverTarget,
} from './read-declarations-observer';
import { type ReadScope, scopeBounds, scopeDeclares } from './read-scopes';

const runGit = childProcess.spawnSync;
const RECORDING_PROBE = join(OK_ROOT, 'test-support', '.read-declarations-recording-probe');

function listedPaths(): Set<string> {
  const listed = runGit('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: OK_ROOT,
    encoding: 'utf8',
    maxBuffer: LISTING_BUFFER_BYTES,
  });
  if (listed.error !== undefined || listed.status !== 0) {
    throw new Error(
      `git ls-files could not list the files under ${OK_ROOT} (${listed.error?.message ?? listed.stderr.trim()}), so no read declaration can be checked.`,
    );
  }
  return new Set(listed.stdout.split('\0').filter((path) => path !== ''));
}

type Unaccounted = { undeclared: string[]; untraceable: string[] };

function isDependencyPath(path: string): boolean {
  return path.split('/').includes('node_modules');
}

function recordedReads(logDir: string): Set<string> {
  const read = new Set<string>();
  for (const name of readdirSync(logDir)) {
    for (const line of readFileSync(join(logDir, name), 'utf8').split('\n')) {
      if (line !== '') read.add(line);
    }
  }
  return read;
}

function unaccountedReads(
  declared: Declared | null,
  scopes: readonly ReadScope[],
  read: ReadonlySet<string>,
  testPath: string,
): Unaccounted {
  const listed = listedPaths();
  const coverage =
    declared === null
      ? null
      : withDerivedReads(
          declared.declaration,
          readClosures(OK_ROOT, listed, (glob) => matchingPaths(glob, listed))(declared.roots),
        );
  const exempt = new Set([
    display(testPath),
    ...(declared === null ? [] : [display(declared.module)]),
    ...scopes.map((scope) => scope.module),
  ]);
  const undeclared = new Set<string>();
  const untraceable = new Set<string>();
  const judge = (path: string): void => {
    if (exempt.has(path)) return;
    const bounding = scopes.filter((scope) => scopeBounds(scope, path));
    if (!listed.has(path) && !(bounding.length > 0 && isGeneratedOutput(path))) {
      if (bounding.length > 0 && !isDependencyPath(path) && existsSync(join(OK_ROOT, path))) {
        untraceable.add(path);
      }
      return;
    }
    if (coverage === null && bounding.length === 0) return;
    if (coverage !== null && declares(coverage, path)) return;
    if (bounding.some((scope) => scopeDeclares(scope, path))) return;
    undeclared.add(path);
  };
  for (const path of read) {
    const real = existsSync(path) ? realpathSync(path) : path;
    const within = relative(OK_ROOT, real);
    if (within === '' || within.startsWith('..') || isAbsolute(within)) continue;
    const okPath = within.split(sep).join('/');
    if (existsSync(real) && statSync(real).isDirectory()) {
      for (const entry of listed) if (entry.startsWith(`${okPath}/`)) judge(entry);
    } else {
      judge(okPath);
    }
  }
  return { undeclared: [...undeclared].sort(), untraceable: [...untraceable].sort() };
}

function checkedAgainst(declared: Declared | null, scopes: readonly ReadScope[]): string[] {
  return [
    ...(declared === null ? [] : [`its read declaration ${display(declared.module)}`]),
    ...scopes.map((scope) => `its read scope ${scope.module}`),
  ];
}

function probeRecording(): void {
  try {
    readFileSync(RECORDING_PROBE);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

function unrecordedFailure(
  declared: Declared | null,
  scopes: readonly ReadScope[],
  testPath: string,
): Error {
  const named = checkedAgainst(declared, scopes).join(' and ');
  return new Error(
    `${display(testPath)} ran without the read-declaration observer recording its reads: the read of ${display(RECORDING_PROBE)} this check attempts after the file's tests, a path that holds no file, is missing from the file's read log, so what the file read cannot be checked against ${named}. Something in this worker stopped the functions test-support/read-declarations-observer.ts installs from recording for this file, such as an earlier file replacing them or the observer module losing its shared state. Editing ${named} does not clear this failure. Run this file alone: when it passes, a file that ran before it in the same worker is the cause; when it still fails, this file is. Find the code there that replaces the node:fs or fs.promises read functions without restoring them, or deletes the observer's process-global state, and make it restore what it changed.`,
  );
}

function unaccountedFailure(
  declared: Declared | null,
  scopes: readonly ReadScope[],
  testPath: string,
  { undeclared, untraceable }: Unaccounted,
): Error {
  const named = checkedAgainst(declared, scopes);
  const remedies = [
    ...(declared === null
      ? []
      : [
          `List each path, or a glob covering it, in ROUND_READS.include of ${display(declared.module)}; a module the run loads by path goes in ROUND_READS.roots instead, which also covers what it imports.`,
        ]),
    ...scopes.map(
      (scope) =>
        `For a path under ${scope.within}, list it, or a glob covering it, in READ_SCOPE.include of ${scope.module}, or name this test in its READ_SCOPE.except, which leaves the test selected by every change to a file of ${scope.within} that is not a module.`,
    ),
  ];
  const files = scopes.length === 0 ? 'tracked file(s)' : 'file(s) of this tree';
  const lines: string[] = [];
  if (undeclared.length > 0) {
    lines.push(
      `${display(testPath)} read ${undeclared.length} ${files} at run time that ${named.join(' and ')} ${named.length === 1 ? 'does' : 'do'} not list, so a change to one of them would not select it:`,
      ...undeclared.map((path) => `  ${path}`),
      ...remedies,
    );
  }
  if (untraceable.length > 0) {
    const bounded = scopes
      .filter((scope) => untraceable.some((path) => scopeBounds(scope, path)))
      .map((scope) => scope.within);
    lines.push(
      `${display(testPath)} read ${untraceable.length} file(s) under ${[...new Set(bounded)].join(' and ')} that git does not track and test-support/generated-files.ts does not derive from tracked sources, so no change can be traced to them:`,
      ...untraceable.map((path) => `  ${path}`),
      ...scopes.map(
        (scope) =>
          `Name the script that writes each file, with its sources and outputs, in GENERATED_FILES of test-support/generated-files.ts, or name this test in READ_SCOPE.except of ${scope.module}.`,
      ),
    );
  }
  return new Error(lines.join('\n'));
}

const testPath = expect.getState().testPath;
const checked = testPath === undefined ? null : await declaredReadsOf(testPath);

if (testPath !== undefined && checked !== null) {
  const { declared, scopes } = checked;
  const logDir = mkdtempSync(join(tmpdir(), 'ok-read-declaration-'));
  const saved = [READ_LOG_ENV, READ_ROOT_ENV, 'NODE_OPTIONS'].map(
    (name) => [name, process.env[name]] as const,
  );
  process.env[READ_ROOT_ENV] = OK_ROOT;
  process.env[READ_LOG_ENV] = logDir;
  process.env.NODE_OPTIONS = observerNodeOptions(process.env.NODE_OPTIONS);
  installReadObserver(logDir);
  process.once('exit', () => rmSync(logDir, { recursive: true, force: true }));

  aroundAll(async (runSuite) => {
    try {
      await runSuite();
      probeRecording();
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      syncReadObserverTarget();
    }
    try {
      const read = recordedReads(logDir);
      if (!read.has(RECORDING_PROBE)) throw unrecordedFailure(declared, scopes, testPath);
      const unaccounted = unaccountedReads(declared, scopes, read, testPath);
      if (unaccounted.undeclared.length > 0 || unaccounted.untraceable.length > 0) {
        throw unaccountedFailure(declared, scopes, testPath, unaccounted);
      }
    } finally {
      rmSync(logDir, { recursive: true, force: true });
    }
  });
}
