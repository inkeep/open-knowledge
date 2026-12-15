import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { expect, type TestContext, test } from 'vitest';
import { type CommandResult, spawnUnderOwnerLifeline } from '../../../test-support/owner-lifeline';
import { okVitestBase } from '../../../test-support/vitest.base';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const CHECKER = fileURLToPath(new URL('./cloud-tool-contract.ts', import.meta.url));
const OK_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const VITEST_CLI = resolve(
  dirname(fileURLToPath(import.meta.resolve('vitest/package.json'))),
  'vitest.mjs',
);
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SETUP_ALLOWANCE = okVitestBase.test.testTimeout;
const VERIFICATION_ALLOWANCE = SETUP_ALLOWANCE * 5;
const OUTPUT_LIMIT = 1024 * 1024;

type FixtureChild = {
  readonly closed: Promise<void>;
  readonly command: Promise<CommandResult | null>;
  readonly output: () => string;
};

type FixtureLaunch = {
  readonly args: readonly string[];
  readonly observe?: (child: FixtureChild) => void;
  readonly onReadinessExpired?: () => void;
};

type NestedReport = {
  readonly testResults: readonly {
    readonly assertionResults: readonly { readonly fullName: string; readonly status: string }[];
  }[];
};

function realGit(): string {
  const path = (process.env.PATH ?? '')
    .split(delimiter)
    .map((entry) => join(entry, 'git'))
    .find(existsSync);
  if (path === undefined) throw new Error('git executable unavailable');
  return path;
}

function startOwned(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  context: TestContext,
) {
  const runner = spawnUnderOwnerLifeline(command, args, { cwd: PACKAGE_DIR, env });
  const child = runner.child;
  let childClosed = false;
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => {
      childClosed = true;
      resolve();
    }),
  );
  let commandResult: CommandResult | null | undefined;
  void runner.commandResult.then((result) => {
    commandResult = result;
  });
  let spawnError: Error | undefined;
  const failed = new Promise<void>((resolve) =>
    child.once('error', (error) => {
      spawnError = error;
      resolve();
    }),
  );
  let bytes = 0;
  let overflow = false;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const stop = () => {
    child.stdin?.end();
  };
  const capture = (target: string[]) => (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > OUTPUT_LIMIT) {
      overflow = true;
      stop();
      return;
    }
    target.push(chunk);
  };
  child.stdout?.setEncoding('utf8').on('data', capture(stdout));
  child.stderr?.setEncoding('utf8').on('data', capture(stderr));
  context.signal.addEventListener('abort', stop, { once: true });
  if (context.signal.aborted) stop();
  const drain = async () => {
    await closed;
    if (spawnError === undefined) await runner.commandResult;
  };
  const join = async () => {
    await drain();
    if (spawnError !== undefined) throw spawnError;
    return {
      command: await runner.commandResult,
      stdout: stdout.join(''),
      stderr: stderr.join(''),
      overflow,
      ownerPid: child.pid,
    };
  };
  context.onTestFinished(async () => {
    stop();
    await drain();
    context.signal.removeEventListener('abort', stop);
  });
  return {
    closed,
    join,
    stop,
    command: runner.commandResult,
    output: () => stdout.join('') + stderr.join(''),
    failed,
    drain,
    terminal: () => childClosed || spawnError !== undefined,
    fault: () => spawnError,
    snapshot: () => ({
      state: spawnError !== undefined ? 'spawn-error' : childClosed ? 'closed' : 'running',
      closed: childClosed,
      command: commandResult === undefined ? 'pending' : commandResult,
      spawnError: spawnError === undefined ? null : inspect(spawnError),
      stdout: stdout.join(''),
      stderr: stderr.join(''),
      overflow,
      ownerPid: child.pid,
    }),
  };
}

async function observeRead(command: string, context: TestContext, launch?: FixtureLaunch) {
  const expect = context.expect;
  let setup: ReturnType<typeof startOwned> | undefined;
  let observerTimer: ReturnType<typeof setTimeout> | undefined;
  let checker: ReturnType<typeof startOwned> | undefined;
  let phase = 'fixture setup';
  const snapshot = () => ({
    phase,
    setup: setup?.snapshot() ?? null,
    checker: checker?.snapshot() ?? null,
  });
  let deadlineSnapshot: ReturnType<typeof snapshot> | undefined;
  try {
    const root = mkdtempSync(join(tmpdir(), 'ok-cloud-checker-read-'));
    context.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const bin = join(root, 'bin');
    const home = join(root, 'home');
    const temporary = join(root, 'tmp');
    const repo = join(root, 'repo.git');
    const marker = join(root, 'held.json');
    const hold = join(root, 'hold.mjs');
    for (const path of [bin, home, temporary]) mkdirSync(path);
    writeFileSync(
      hold,
      'import { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {});\nwriteFileSync(process.env.OK_TEST_READ_MARKER, JSON.stringify(process.argv.slice(2)));\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n',
    );
    const environment: NodeJS.ProcessEnv = {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      HOME: home,
      XDG_CONFIG_HOME: home,
      TMPDIR: temporary,
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_SYSTEM: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      RUNNER_TRACKING_ID: process.env.RUNNER_TRACKING_ID,
      OK_REAL_GIT: realGit(),
      OK_TEST_NODE: process.execPath,
      OK_TEST_READ_HOLD: hold,
      OK_TEST_READ_MARKER: marker,
      OK_TEST_HELD_COMMAND: command,
    };
    phase = 'repository setup';
    const repository = startOwned(
      realGit(),
      ['-c', 'maintenance.auto=false', 'init', '--bare', '-q', repo],
      environment,
      context,
    );
    setup = repository;
    const observerExpiry = new Promise<never>((_resolve, reject) => {
      observerTimer = setTimeout(() => {
        launch?.onReadinessExpired?.();
        deadlineSnapshot = snapshot();
        repository.stop();
        checker?.stop();
        reject(
          new Error(
            phase === 'checker completion'
              ? 'checker did not exit before the observer deadline'
              : 'read fixture setup deadline expired',
          ),
        );
      }, SETUP_ALLOWANCE);
    });
    const prepared = await Promise.race([repository.join(), observerExpiry]);
    expect(prepared.command, prepared.stderr).toEqual({ code: 0, signal: null });
    phase = 'shim preparation';
    const git = join(bin, 'git');
    writeFileSync(
      git,
      '#!/bin/sh\nif [ "$OK_TEST_HELD_COMMAND" = "git show" ] && [ "$1" = "show" ]; then\n exec "$OK_TEST_NODE" "$OK_TEST_READ_HOLD" "$@"\nfi\nif [ "$OK_TEST_HELD_COMMAND" = "git ls-tree" ]; then\n if [ "$1" = "show" ]; then printf "missing fixture snapshot\\n" >&2; exit 128; fi\n if [ "$1" = "ls-tree" ]; then exec "$OK_TEST_NODE" "$OK_TEST_READ_HOLD" "$@"; fi\nfi\nexec "$OK_REAL_GIT" "$@"\n',
    );
    const gh = join(bin, 'gh');
    writeFileSync(gh, '#!/bin/sh\nexec "$OK_TEST_NODE" "$OK_TEST_READ_HOLD" "$@"\n');
    chmodSync(git, 0o755);
    chmodSync(gh, 0o755);
    const args = command === 'gh api' ? ['--print-floor'] : ['--check', `--base=${EMPTY_TREE}`];
    phase = 'checker startup';
    checker = startOwned(
      process.execPath,
      launch?.args ?? ['--import', 'tsx', '--conditions=development', CHECKER, ...args],
      {
        ...environment,
        GIT_DIR: repo,
        GIT_WORK_TREE: OK_ROOT,
        OK_CLOUD_RELEASE_REMOTE: repo,
        OK_STEP_DEADLINE_EPOCH_MS: String(Date.now() + 10_000),
      },
      context,
    );
    launch?.observe?.(checker);
    phase = 'readiness';
    const subject = checker;
    const ready = () => {
      if (!existsSync(marker)) return false;
      try {
        const actual: unknown = JSON.parse(readFileSync(marker, 'utf8'));
        return Array.isArray(actual) && actual[0] === command.split(' ')[1];
      } catch {
        return false;
      }
    };
    let readinessSettled = false;
    const polled = expect
      .poll(() => readinessSettled || ready() || subject.terminal(), { timeout: SETUP_ALLOWANCE })
      .toBe(true);
    try {
      await Promise.race([polled, subject.closed, subject.failed, observerExpiry]);
      context.signal.throwIfAborted();
      if (!ready()) throw subject.fault() ?? new Error('checker closed before readiness');
    } finally {
      readinessSettled = true;
      await polled.catch(() => {});
    }
    phase = 'checker completion';
    const result = await Promise.race([subject.join(), observerExpiry]);
    expect.soft(result.overflow, JSON.stringify(result)).toBe(false);
    expect.soft(result.command, JSON.stringify(result)).toEqual({ code: 1, signal: null });
    expect.soft(result.stdout).toBe('');
    const terminal = result.stderr.trimEnd().split('\n').at(-1);
    expect(terminal).toMatch(/^::error::/);
    expect(terminal).toContain(command);
    expect(terminal).toContain('ETIMEDOUT');
  } catch (cause) {
    const atFailure = deadlineSnapshot ?? snapshot();
    if (observerTimer !== undefined) clearTimeout(observerTimer);
    checker?.stop();
    setup?.stop();
    await checker?.drain();
    await setup?.drain();
    throw new Error(
      `read fixture failure ${JSON.stringify({ atFailure, afterClose: snapshot() })}`,
      { cause },
    );
  } finally {
    if (observerTimer !== undefined) clearTimeout(observerTimer);
    checker?.stop();
    setup?.stop();
    await checker?.drain();
    await setup?.drain();
  }
}

for (const command of ['gh api', 'git show', 'git ls-tree']) {
  test.concurrent(`a held ${command} read fails closed with its command`, {
    timeout: VERIFICATION_ALLOWANCE,
  }, async (context) => {
    await observeRead(command, context);
  });
}

for (const closes of [true, false]) {
  const state = closes ? 'closed' : 'running';
  test(`read fixture readiness reports a ${state} child ${closes ? 'before' : 'at'} expiry`, {
    timeout: VERIFICATION_ALLOWANCE,
  }, async (context) => {
    const expect = context.expect;
    const stdout = `read-fixture-${state}-stdout`;
    const stderr = `read-fixture-${state}-stderr`;
    const program = [
      `process.stdout.write(Buffer.from(${JSON.stringify(Buffer.from(stdout).toString('base64'))}, "base64"));`,
      `process.stderr.write(Buffer.from(${JSON.stringify(Buffer.from(stderr).toString('base64'))}, "base64"));`,
      closes
        ? 'process.exitCode = 0x1;'
        : 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
    ].join('\n');
    const started = Promise.withResolvers<FixtureChild>();
    let readinessExpired = false;
    let childClosed = false;
    let closedAtExpiry: boolean | undefined;
    let outputAtExpiry: string | undefined;
    let readOutput: (() => string) | undefined;
    const launch: FixtureLaunch = {
      args: ['--input-type=module', '--eval', program],
      observe: (child) => {
        readOutput = child.output;
        void child.closed.then(() => {
          childClosed = true;
        });
        started.resolve(child);
      },
      onReadinessExpired: () => {
        readinessExpired = true;
        closedAtExpiry = childClosed;
        outputAtExpiry = readOutput?.();
      },
    };
    const observed = observeRead('gh api', context, launch).then(
      () => undefined,
      (error: unknown) => error,
    );
    context.onTestFinished(async () => {
      await observed;
    });
    const child = await Promise.race([
      started.promise,
      observed.then((error) => {
        throw new Error('fixture ended before child observation', { cause: error });
      }),
    ]);
    const error = await observed;
    expect(child.output()).toContain(stdout);
    expect(child.output()).toContain(stderr);
    if (readinessExpired) {
      expect(outputAtExpiry).toContain(stdout);
      expect(outputAtExpiry).toContain(stderr);
    }
    expect(error).toBeInstanceOf(Error);
    const diagnostic = inspect(error, { depth: null });
    if (closes) {
      await child.closed;
      expect(await child.command).toEqual({ code: 1, signal: null });
      expect.soft(readinessExpired).toBe(false);
      expect
        .soft(diagnostic)
        .toMatch(/"atFailure":\{(?:(?!,"afterClose":)[\s\S])*"checker":\{"state":"closed"/);
      expect
        .soft(diagnostic)
        .toMatch(
          /(?:["']?(?:code|status)["']?\s*[:=]\s*1\b|exit(?:ed)?(?: with)?(?: code| status)?\s*[:=]?\s*1\b)/,
        );
    } else {
      expect(readinessExpired).toBe(true);
      expect(closedAtExpiry).toBe(false);
      expect
        .soft(diagnostic)
        .toMatch(/"atFailure":\{(?:(?!,"afterClose":)[\s\S])*"checker":\{"state":"running"/);
      expect.soft(diagnostic).toContain('read fixture setup deadline expired');
    }
    expect.soft(diagnostic).toMatch(/"atFailure":\{"phase":"readiness"/);
    expect.soft(diagnostic).toContain(stdout);
    expect.soft(diagnostic).toContain(stderr);
  });
}

test('read fixture setup failure preserves its filesystem cause before child observation', {
  timeout: VERIFICATION_ALLOWANCE,
}, async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'ok-cloud-checker-read-regression-'));
  context.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const blocked = join(root, 'blocked');
  const setup = join(root, 'setup.mjs');
  const config = join(root, 'vitest.config.mjs');
  const reportPath = join(root, 'report.json');
  const setupMarker = join(root, 'setup.marker');
  const home = join(root, 'home');
  const xdgConfig = join(home, 'config');
  const xdgCache = join(home, 'cache');
  const xdgData = join(home, 'data');
  const temporary = join(root, 'tmp');
  for (const path of [home, xdgConfig, xdgCache, xdgData, temporary]) mkdirSync(path);
  writeFileSync(blocked, 'not a directory');
  writeFileSync(
    setup,
    [
      "import { writeFileSync } from 'node:fs';",
      `process.env.TMPDIR = ${JSON.stringify(blocked)};`,
      `writeFileSync(${JSON.stringify(setupMarker)}, String(process.pid));`,
    ].join('\n'),
  );
  writeFileSync(
    config,
    [
      'export default {',
      `  root: ${JSON.stringify(PACKAGE_DIR)},`,
      "  resolve: { conditions: ['development'] },",
      '  test: {',
      "    environment: 'node',",
      `    setupFiles: [${JSON.stringify(setup)}],`,
      `    testTimeout: ${SETUP_ALLOWANCE},`,
      `    hookTimeout: ${SETUP_ALLOWANCE},`,
      '  },',
      '};',
    ].join('\n'),
  );
  const nested = startOwned(
    process.execPath,
    [
      VITEST_CLI,
      'run',
      'scripts/cloud-tool-contract-reads.test.ts',
      '-t',
      'read fixture readiness reports a closed child before expiry',
      '--config',
      config,
      '--retry=0',
      '--reporter=verbose',
      '--reporter=json',
      `--outputFile=${reportPath}`,
      '--no-color',
    ],
    {
      CI: 'true',
      DO_NOT_TRACK: '1',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      PATH: process.env.PATH ?? '',
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      XDG_DATA_HOME: xdgData,
      TMPDIR: temporary,
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_SYSTEM: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      RUNNER_TRACKING_ID: process.env.RUNNER_TRACKING_ID,
    },
    context,
  );
  const result = await nested.join();
  const output = result.stdout + result.stderr;
  expect(result.command, output).toEqual({ code: 1, signal: null });
  expect(result.overflow, output).toBe(false);
  try {
    expect(readFileSync(setupMarker, 'utf8')).toMatch(/^\d+$/);
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as NestedReport;
    const selected = report.testResults
      .flatMap((file) => file.assertionResults)
      .find(
        (assertion) =>
          assertion.fullName === 'read fixture readiness reports a closed child before expiry',
      );
    expect(selected).toEqual(
      expect.objectContaining({
        fullName: 'read fixture readiness reports a closed child before expiry',
        status: 'failed',
      }),
    );
    expect(output).toContain('fixture ended before child observation');
    expect.soft(output, output).toContain('read fixture failure');
    expect.soft(output, output).toContain('ENOTDIR');
  } catch (cause) {
    throw new Error(`read fixture verification failed\n${output}`, { cause });
  }
});
