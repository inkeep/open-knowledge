#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  APP_SHELL_ORIGIN,
  DEFAULT_SIGTERM_GRACE_MS,
  DEFAULT_SIGTERM_POLL_MS,
  OK_CHANNEL_ENV,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core';
import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { LOCAL_SERVER_RETIRE_PATH } from '@inkeep/openknowledge-core/local-api';
import { RETIRE_ANSWER_WAIT_MS, STOP_RETIRE_WAIT_MS } from '@inkeep/openknowledge-core/server';
import {
  assessLockHolder,
  isProcessAlive,
  isValidLockPid,
  lockFilePath,
  readProcessStart,
  readShutdownReceipt,
  resolveLockDir,
  retireLocalServer,
  retireSecretPath,
  shutdownReceiptPath,
  toProcessLockMetadata,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import {
  SPAWN_STARTUP_DEADLINE_MS,
  SPAWN_WAIT_EXTENSION_FACTOR,
} from '../src/shared/boot-narration.ts';
import {
  cloudOriginForLaunch,
  PACKAGED_APP_ENV,
  resolveDesktopTarget,
  windowsPackagedExecutable,
} from '../tests/smoke/_helpers/desktop-target.ts';
import { bootLogDirFor, readBootLog } from '../tests/smoke/_helpers/launch-readiness.ts';
import { pickedFoldersEnv } from '../tests/smoke/_helpers/local-brains.ts';
import { assertPackagedPtyPhaseEvidence } from './packaged-pty-phase-acceptance.test-helper.mjs';
import { preservePtyEvidence, readPtyPhaseRecords } from './pty-phase-evidence.mjs';

export const PACKAGED_BOOT_ENVELOPE_MS = 10_000;
export const PACKAGED_PTY_ECHO_BUDGET_MS = 30_000;
export const PACKAGED_DISCOVERY_OVERRUN_MS = 3_000;
export const PACKAGED_DRIVER_MARGIN_MS = 5_000;

export function packagedStartupBoundMs(
  spawnStartupDeadlineMs = SPAWN_STARTUP_DEADLINE_MS,
  spawnWaitExtensionFactor = SPAWN_WAIT_EXTENSION_FACTOR,
) {
  return spawnStartupDeadlineMs * spawnWaitExtensionFactor;
}

export function packagedDiscoveryDeadlineMs(
  spawnStartupDeadlineMs = SPAWN_STARTUP_DEADLINE_MS,
  spawnWaitExtensionFactor = SPAWN_WAIT_EXTENSION_FACTOR,
) {
  return (
    packagedStartupBoundMs(spawnStartupDeadlineMs, spawnWaitExtensionFactor) +
    PACKAGED_BOOT_ENVELOPE_MS
  );
}

export const PACKAGED_DRIVER_TIMEOUT_MS =
  packagedDiscoveryDeadlineMs() +
  PACKAGED_PTY_ECHO_BUDGET_MS +
  PACKAGED_DISCOVERY_OVERRUN_MS +
  PACKAGED_DRIVER_MARGIN_MS;

export function describeDriverTimeoutBudget() {
  return (
    `the packaged PTY CDP driver outlived its ${PACKAGED_DRIVER_TIMEOUT_MS / 1000}s budget ` +
    `(${packagedDiscoveryDeadlineMs() / 1000}s discovery + ${PACKAGED_PTY_ECHO_BUDGET_MS / 1000}s echo + ` +
    `${PACKAGED_DISCOVERY_OVERRUN_MS / 1000}s overrun + ${PACKAGED_DRIVER_MARGIN_MS / 1000}s margin), ` +
    'so one phase overran and was killed before it could report itself'
  );
}

export function packagedDriverSpawnOptions(packageDir, env = process.env) {
  return {
    cwd: packageDir,
    encoding: 'utf8',
    env: windowsPtyDriverEnv(env),
    timeout: PACKAGED_DRIVER_TIMEOUT_MS,
  };
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultPackageDir = resolve(scriptDir, '../dist-desktop/win-unpacked');
const cdpDriver = join(scriptDir, 'smoke-terminal-package-cdp.py');
const windowsPackagedTarget = resolveDesktopTarget({
  env: {
    [PACKAGED_APP_ENV]: defaultPackageDir,
    OK_DESKTOP_VARIANT: process.env.OK_DESKTOP_VARIANT,
  },
  platform: 'win32',
});

export const SMOKE_BRAIN_PAGE = 'start.md';
export const SMOKE_BRAIN_HEADING = 'Packaged Windows terminal smoke';

export function windowsPackageLaunchArgs(userDataDir) {
  return [
    '--disable-gpu',
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=9222',
    '--remote-allow-origins=*',
    `--user-data-dir=${userDataDir}`,
  ];
}

export function windowsPtyDriverEnv(env = process.env) {
  return {
    ...env,
    OK_PTY_PHASE_TRACE: '1',
    OK_SMOKE_EXPECT_PLATFORM: 'win32',
    OK_SMOKE_DISCOVERY_DEADLINE_MS: String(packagedDiscoveryDeadlineMs()),
    OK_SMOKE_ECHO_DEADLINE_MS: String(PACKAGED_PTY_ECHO_BUDGET_MS),
    OK_SMOKE_APP_ORIGIN: APP_SHELL_ORIGIN,
    OK_SMOKE_BRAIN_DOC_HASH: documentLinkHash(SMOKE_BRAIN_PAGE),
    OK_SMOKE_BRAIN_HEADING: SMOKE_BRAIN_HEADING,
  };
}

export function windowsPackageAppEnv(brainDir, env = process.env) {
  return {
    ...env,
    ...pickedFoldersEnv(brainDir),
    OK_CLOUD_ORIGIN: cloudOriginForLaunch(env),
    OK_DESKTOP_E2E_SMOKE: '1',
    OPENKNOWLEDGE_LOG_LEVEL: 'info',
    OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
    OK_PTY_PHASE_TRACE: '1',
  };
}

export function seedWindowsPtySmokeBrain(rootDir) {
  const brainDir = join(rootDir, 'project');
  const userDataDir = join(rootDir, 'user-data');
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(join(brainDir, SMOKE_BRAIN_PAGE), `# ${SMOKE_BRAIN_HEADING}\n`);
  return { projectDir: brainDir, userDataDir };
}

function fail(message) {
  throw new Error(message);
}

function printAppLog(logPath) {
  if (!existsSync(logPath)) return;
  const contents = readFileSync(logPath, 'utf8');
  const tail = contents.slice(-20_000);
  if (tail.trim() !== '') console.error(`Packaged app log (tail):\n${tail}`);
}

const TERMINAL_LOG_SUBSYSTEMS = new Set(['terminal', 'pty-host']);
const TERMINAL_LOG_TAIL_LINES = 200;

function isTerminalRecordSince(line, launchedAt) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return false;
  }
  return TERMINAL_LOG_SUBSYSTEMS.has(record?.subsystem) && Date.parse(record.time) >= launchedAt;
}

export function readTerminalSubsystemLog(launchedAt, home = homedir()) {
  const log = readBootLog(home, 'desktop.', windowsPackagedTarget);
  if (log.unreadableReason !== undefined) {
    return `Could not list the app log directory at ${log.dir} (${log.unreadableReason}), so what the terminal subsystem wrote is unavailable.`;
  }
  if (!log.exists) {
    return `No desktop log in ${log.dir}, so the packaged app never opened the log its terminal subsystem writes to.`;
  }
  const since = new Date(launchedAt).toISOString();
  const missing =
    log.unreadableFiles.length === 0
      ? ''
      : `\nCould not read ${log.unreadableFiles.join(', ')} in ${log.dir}, so any terminal record written there since ${since} is missing.`;
  const kept = log.lines.filter((line) => isTerminalRecordSince(line, launchedAt));
  if (kept.length === 0) {
    return `No terminal or pty-host record written since ${since} in any desktop log under ${log.dir}, so the packaged app logged nothing about the subsystem this smoke drives.${missing}`;
  }
  const tail = kept.slice(-TERMINAL_LOG_TAIL_LINES);
  return `Packaged app terminal log (${tail.length} of ${kept.length} records written since ${since} in ${log.dir}):\n${tail.join('\n')}${missing}`;
}

export const TEARDOWN_EXIT_WAIT_MS = DEFAULT_SIGTERM_GRACE_MS;
export const TEARDOWN_EXIT_POLL_MS = DEFAULT_SIGTERM_POLL_MS;

const realClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
};

function endProcessTree(pid) {
  return spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
  });
}

async function loadWindowsStartReader(log) {
  try {
    const { default: native } = await import('@inkeep/openknowledge-native-config');
    return (pid) => native.readProcessStart(pid);
  } catch (error) {
    log(
      `Packaged PTY teardown: could not load the Windows process-start reader (${error.message}), so a running pid cannot be confirmed as the brain server`,
    );
    return () => null;
  }
}

export async function hostLockJudge(platform = process.platform, log = console.log) {
  const readNative = platform === 'win32' ? await loadWindowsStartReader(log) : undefined;
  return {
    platform,
    isAlive: isProcessAlive,
    readProcessStart: (pid) => readProcessStart(pid, { platform, readNative }),
  };
}

export async function retireBrain(lockPath, announce = () => {}) {
  const request = `POST ${LOCAL_SERVER_RETIRE_PATH} to the brain server ${lockPath} records`;
  announce(request);
  try {
    const outcome = await retireLocalServer(
      dirname(lockPath),
      {
        readLock: () => lockAddress(lockPath),
        readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
        removeFile: (path) => rmSync(path, { force: true }),
        fetch: (url, init) =>
          fetch(url, { ...init, signal: AbortSignal.timeout(RETIRE_ANSWER_WAIT_MS) }),
        sleep: (ms) => sleep(ms),
        now: Date.now,
      },
      { timeoutMs: 0 },
    );
    return { request, outcome };
  } catch (error) {
    return { request, error };
  }
}

function lockAddress(lockPath) {
  const found = readBrainLock(lockPath);
  if (found.state !== 'recorded' || typeof found.lock.port !== 'number') return null;
  const { port, url, pid } = found.lock;
  return { port, pid, ...(typeof url === 'string' ? { url } : {}) };
}

export function brainLockPath(brainDir, product) {
  const previous = process.env[OK_CHANNEL_ENV];
  process.env[OK_CHANNEL_ENV] = product;
  try {
    return lockFilePath(resolveLockDir(brainDir), 'server');
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, OK_CHANNEL_ENV);
    else process.env[OK_CHANNEL_ENV] = previous;
  }
}

export function packagedBrainLockPath(brainDir, executable) {
  return brainLockPath(brainDir, resolveDesktopProductName({}, executable));
}

function readBrainLock(lockPath) {
  let text;
  try {
    text = readFileSync(lockPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing', lockPath };
    return { state: 'unreadable', lockPath, reason: error.message };
  }
  try {
    const parsed = JSON.parse(text);
    if (!isValidLockPid(parsed?.pid)) {
      return { state: 'unreadable', lockPath, reason: 'it records no valid pid' };
    }
    return { state: 'recorded', lockPath, lock: toProcessLockMetadata(parsed) };
  } catch (error) {
    return { state: 'unreadable', lockPath, reason: error.message };
  }
}

function judgeHolder(lock, judge) {
  let liveStart = null;
  const assessment = assessLockHolder(lock, {
    isAlive: judge.isAlive,
    platform: judge.platform,
    readProcessStart: (pid) => {
      liveStart = judge.readProcessStart(pid);
      return liveStart;
    },
  });
  return { ...assessment, liveStart };
}

function lockIdentity(lock) {
  const { pid, startedAt, processStart, host, parentPid, channel, kind } = lock;
  return JSON.stringify({ pid, startedAt, processStart, host, parentPid, channel, kind });
}

function describeHolder(holder) {
  switch (holder.verdict) {
    case 'writer':
      return 'is still running';
    case 'gone':
      return 'is no longer running';
    case 'replaced':
      return 'is no longer the server: its pid now belongs to a process started after the lock was written';
    case 'unverified':
      return `has a running pid that could not be confirmed as the server (${holder.cause})`;
    default:
      throw new Error(`unknown lock holder verdict ${holder.verdict}`);
  }
}

function serverName(lock) {
  return `the brain server (pid ${lock.pid}, started ${lock.startedAt})`;
}

async function waitForAppExit(app, ms, clock) {
  if (app.exitCode !== null || app.signalCode !== null) return true;
  const abort = new AbortController();
  try {
    return await Promise.race([
      once(app, 'exit', { signal: abort.signal }).then(() => true),
      clock.sleep(ms, abort.signal).then(() => false),
    ]);
  } finally {
    abort.abort();
  }
}

async function waitForServerExit(lock, judge, { ms, pollMs, clock }) {
  const deadline = clock.now() + ms;
  for (;;) {
    const holder = judgeHolder(lock, judge);
    if (!verdictHoldsLock(holder.verdict) || clock.now() >= deadline) return holder;
    await clock.sleep(Math.min(pollMs, deadline - clock.now()));
  }
}

function describeStop(lockPath, { outcome, error }) {
  const server = `the brain server ${lockPath} records`;
  if (error) return `the stop request to ${server} failed: ${error.message}`;
  if (outcome.kind === 'refused') {
    if (outcome.reason === 'not-asked') {
      return `the teardown sent no stop request to ${server}, since there is no ${retireSecretPath(dirname(lockPath))}, and left it running`;
    }
    if (outcome.reason === 'no-answer') return `${server} did not answer its stop request`;
    return `${server} refused its stop request`;
  }
  if (outcome.kind === 'timeout') return `${server} accepted its stop request`;
  if (outcome.kind === 'retired') return `${server} accepted its stop request and has retired`;
  return `${server} had released its lock before its stop request was answered`;
}

function describeReceipt(lockDir, receipt) {
  const at = shutdownReceiptPath(lockDir);
  if (receipt === null) return `the brain server left no readable shutdown receipt at ${at}`;
  const errors =
    receipt.phaseErrors.length === 0
      ? 'no phase errors'
      : `phase errors: ${receipt.phaseErrors.join('; ')}`;
  return `the brain server's shutdown receipt at ${at} records a ${receipt.clean ? 'clean' : 'unclean'} shutdown with ${errors}`;
}

export async function endWhatTheSmokeStarted({
  app,
  lockPath,
  stopBrain,
  endAppTree = endProcessTree,
  judge,
  exitWaitMs = TEARDOWN_EXIT_WAIT_MS,
  pollMs = TEARDOWN_EXIT_POLL_MS,
  clock = realClock,
  log = (line) => console.log(line),
}) {
  const brainJudge = judge ?? (await hostLockJudge());
  const problems = [];
  if (app?.pid) {
    const ended = endAppTree(app.pid);
    log(
      `Packaged PTY teardown: ended the app's process tree (taskkill /PID ${app.pid} /T /F exited ${ended.status}).`,
    );
    if (await waitForAppExit(app, exitWaitMs, clock)) {
      log(
        `Packaged PTY teardown: the app (pid ${app.pid}) exited (code ${app.exitCode}, signal ${app.signalCode}).`,
      );
    } else {
      problems.push(
        `the packaged app (pid ${app.pid}) had not exited ${exitWaitMs / 1000}s after its process tree was ended`,
      );
    }
  }

  const found = readBrainLock(lockPath);
  if (found.state === 'missing') {
    log(
      `Packaged PTY teardown probe: no server.lock at ${found.lockPath}, so no brain server recorded itself for this fixture.`,
    );
    return problems;
  }
  if (found.state === 'unreadable') {
    problems.push(
      `the server.lock at ${found.lockPath} could not be read (${found.reason}), so the teardown could not ask its brain server to stop`,
    );
    return problems;
  }
  const holder = judgeHolder(found.lock, brainJudge);
  log(
    `Packaged PTY teardown probe: after the app's process tree was ended, ${serverName(found.lock)} ${describeHolder(holder)}; live start ${JSON.stringify(holder.liveStart)}; lock ${found.lockPath} ${lockIdentity(found.lock)}.`,
  );
  if (!verdictHoldsLock(holder.verdict)) return problems;

  const stop = await stopBrain(lockPath, (request) =>
    log(`Packaged PTY teardown: asking the brain server to stop: ${request}`),
  );
  const refusal = stop.outcome?.kind === 'refused' ? stop.outcome : null;
  const described = describeStop(lockPath, stop);
  log(
    `Packaged PTY teardown: ${described}.${refusal?.reason === 'rejected' ? ` ${refusal.message}` : ''}`,
  );
  if (stop.error || refusal !== null) problems.push(described);
  if (refusal?.reason === 'not-asked') return problems;

  const after = await waitForServerExit(found.lock, brainJudge, {
    ms: STOP_RETIRE_WAIT_MS,
    pollMs,
    clock,
  });
  if (verdictHoldsLock(after.verdict)) {
    problems.push(
      `${serverName(found.lock)} ${describeHolder(after)} ${STOP_RETIRE_WAIT_MS / 1000}s after its stop request`,
    );
  } else {
    log(
      `Packaged PTY teardown: after its stop request, ${serverName(found.lock)} ${describeHolder(after)}.`,
    );
    const lockDir = dirname(lockPath);
    log(`Packaged PTY teardown: ${describeReceipt(lockDir, await readShutdownReceipt(lockDir))}.`);
  }
  return problems;
}

export function removeSmokeFixture(
  smokeRoot,
  remove = (path) => rmSync(path, { recursive: true, force: true }),
) {
  try {
    remove(smokeRoot);
    return null;
  } catch (error) {
    return `could not remove the packaged PTY smoke fixture ${smokeRoot} after its teardown: ${error.message}`;
  }
}

export function reportFailedRun(reports, warn = (line) => console.warn(line)) {
  for (const report of reports) {
    try {
      report();
    } catch (error) {
      warn(
        `Could not report the failed packaged PTY run's diagnostics: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function describeTeardownProblems(problems) {
  return `packaged PTY smoke teardown failed: ${problems.join('; ')}`;
}

export async function runWindowsPackageTerminalSmoke({
  packageDir = defaultPackageDir,
  diagnosticsDir = resolve(scriptDir, '../windows-terminal-package-diagnostics'),
  platform = process.platform,
  env = process.env,
  python = env.OK_PYTHON ?? 'python',
  teardown = {},
  launch = { spawnApp: spawn, runDriver: spawnSync },
  diagnostics = {
    printAppLog,
    printTerminalLog: (launchedAt) => console.error(readTerminalSubsystemLog(launchedAt)),
  },
} = {}) {
  if (platform !== 'win32') fail('the packaged Windows PTY smoke must run on Windows');

  const resolvedPackageDir = resolve(packageDir);
  const executable = join(resolvedPackageDir, windowsPackagedExecutable(env));
  if (!existsSync(executable)) fail(`packaged executable not found: ${executable}`);

  const smokeRoot = mkdtempSync(join(tmpdir(), 'ok-packaged-win-pty-'));
  const logPath = join(smokeRoot, 'openknowledge.log');
  const { projectDir: brainDir, userDataDir } = seedWindowsPtySmokeBrain(smokeRoot);
  const logFd = openSync(logPath, 'w');
  const launchedAt = Date.now();
  let app = null;
  let driver = null;
  let evidence;
  let failure;

  try {
    app = launch.spawnApp(executable, windowsPackageLaunchArgs(userDataDir), {
      cwd: resolvedPackageDir,
      env: windowsPackageAppEnv(brainDir, env),
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });

    driver = launch.runDriver(
      python,
      [cdpDriver],
      packagedDriverSpawnOptions(resolvedPackageDir, env),
    );
    if (driver.stdout) process.stdout.write(driver.stdout);
    if (driver.stderr) process.stderr.write(driver.stderr);
    if (driver.error?.code === 'ETIMEDOUT') {
      fail(describeDriverTimeoutBudget());
    }
    if (driver.error) fail(`could not run packaged PTY CDP driver: ${driver.error.message}`);
    if (driver.status !== 0) {
      fail(`packaged PTY CDP driver exited ${driver.status} (signal ${driver.signal})`);
    }
  } catch (error) {
    failure = error;
    reportFailedRun([
      () => closeSync(logFd),
      () => diagnostics.printAppLog(logPath),
      () => diagnostics.printTerminalLog(launchedAt),
    ]);
  }
  const problems = await endWhatTheSmokeStarted({
    app,
    lockPath: packagedBrainLockPath(brainDir, executable),
    stopBrain: retireBrain,
    ...teardown,
  });
  try {
    closeSync(logFd);
  } catch {}
  try {
    evidence = preservePtyEvidence({
      diagnosticsDir,
      logPath,
      logDir: bootLogDirFor(homedir(), windowsPackagedTarget),
      userDataDir,
      launchedAt,
      appPid: app?.pid,
      driver,
    });
    console.log(`Packaged PTY diagnostics: ${evidence}`);
  } catch (error) {
    console.warn(`Could not preserve packaged PTY diagnostics: ${error.message}`);
  }
  const leftover = removeSmokeFixture(smokeRoot);
  if (leftover !== null) problems.push(leftover);
  if (failure !== undefined) {
    if (problems.length === 0) throw failure;
    throw new Error(`${failure.message}\n${describeTeardownProblems(problems)}`, {
      cause: failure,
    });
  }
  if (problems.length > 0) throw new Error(describeTeardownProblems(problems));
  const uncheckedRendererSession = assertPackagedPtyPhaseEvidence(evidence, driver.stderr);
  if (uncheckedRendererSession) console.warn(uncheckedRendererSession);
  console.log(
    JSON.stringify({
      event: 'pty-phase-trace',
      records: readPtyPhaseRecords(readFileSync(join(evidence, 'phase-trace.jsonl'), 'utf8')),
    }),
  );
  console.log(
    JSON.stringify({
      event: 'pty-phase-summary',
      summary: JSON.parse(readFileSync(join(evidence, 'phase-summary.json'), 'utf8')),
    }),
  );
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  try {
    await runWindowsPackageTerminalSmoke({ packageDir: process.argv[2] ?? defaultPackageDir });
    console.log('Packaged Windows PTY CDP round-trip passed.');
  } catch (error) {
    console.error(`ERROR: ${(error instanceof Error ? error : new Error(String(error))).message}`);
    process.exitCode = 1;
  }
}
