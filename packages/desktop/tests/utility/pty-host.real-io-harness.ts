import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SpawnPty } from '../../src/utility/pty-host.ts';
import {
  buildInputReadyProbe,
  terminalSmokeShellCommands,
} from '../smoke/_helpers/terminal-smoke-shell.ts';
import {
  buildCwdFileProofCommand,
  createHarnessBudget,
  createHarnessReadinessAfterCompletion,
  createHarnessReadinessObserver,
  createPtyHostProbe,
  HARNESS_REPORT_RESERVE_MS,
  HARNESS_WINDOWS_LAUNCH_STALL_MS,
  HarnessBudgetRefusal,
  type HarnessReadinessObserver,
  harnessTimeouts,
  resolveHarnessBudgetMs,
  waitForCondition,
  waitForHarnessExit,
} from '../support/pty-readiness.test-helper.ts';
import { createHarnessScenarioRunner } from '../support/pty-startup-trace.test-helper.ts';
import { harnessScenarioTitles } from '../support/real-io-harness-roster.test-helper.ts';
import {
  WINDOWS_OS_MAX_BUDGET_MS,
  windowsPowerShellPath,
} from '../support/windows-os-state.test-helper.ts';

const require = createRequire(import.meta.url);

function ensureSpawnHelperExecutable(): void {
  const pkgDir = dirname(dirname(require.resolve('node-pty')));
  const helper = join(pkgDir, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
  if (existsSync(helper)) chmodSync(helper, 0o755);
}

const { spawn } = require('node-pty') as { spawn: SpawnPty };

const hostLogger = {
  warn: (entry: Record<string, unknown>) => console.log(`PTY_HOST warn ${JSON.stringify(entry)}`),
  info: (entry: Record<string, unknown>) => console.log(`PTY_HOST info ${JSON.stringify(entry)}`),
};

const runner = createHarnessScenarioRunner({
  titles: harnessScenarioTitles(process.platform),
  grantMs: (before) => harnessBudget.grantMs(before),
  isRefusal: (error) => error instanceof HarnessBudgetRefusal,
  print: (line) => console.log(line),
});
const createHost = (
  env: Record<string, string | undefined>,
  shellExists?: (path: string) => boolean,
  pathProbe?: (command: string) => string | null,
): ReturnType<typeof createPtyHostProbe> => {
  const host = createPtyHostProbe({
    spawn,
    env,
    shellExists,
    ...(pathProbe === undefined ? {} : { pathProbe }),
    logger: hostLogger,
    startupTrace: { native: process.platform === 'win32' },
    osCaptureDeadlineAt: () =>
      Math.min(
        performance.now() + WINDOWS_OS_MAX_BUDGET_MS,
        harnessBudget.reportDeadlineAt + HARNESS_REPORT_RESERVE_MS / 2,
      ),
  });
  runner.own({
    snapshot: () => host.snapshotStartup(),
    captureFailure: () => host.captureFailure(),
    cancelCapture: () => host.cancelCapture(),
    release: () => host.killActive(),
  });
  return host;
};

const BASE_ENV = { ...process.env };
const shellCommands = terminalSmokeShellCommands();
const CWD_PROOF_FILE = '.ok-pty-cwd-proof';
const HARNESS_BUDGET_MS = resolveHarnessBudgetMs(
  process.env.OK_PTY_HARNESS_BUDGET_MS,
  harnessTimeouts(process.platform).budgetMs,
);
const harnessBudget = createHarnessBudget(HARNESS_BUDGET_MS, HARNESS_REPORT_RESERVE_MS);

async function waitForWindowsInputReady(
  host: ReturnType<typeof createHost>,
  ptyId: string,
  label: string,
  readiness: HarnessReadinessObserver,
): Promise<void> {
  const probe = buildInputReadyProbe();
  const timing = await readiness.waitForEvaluatedInput(
    (data) => host.send({ type: 'input', ptyId, data }),
    { input: `${probe.command}\r`, marker: probe.marker },
    label,
  );
  console.log(
    `INPUT_READY ${label} firstOutputMs=${timing.firstOutputMs} firstOutput=${timing.firstOutput} readyMs=${timing.roundTripMs}`,
  );
}

async function waitForInteractiveShellReady(
  host: ReturnType<typeof createHost>,
  ptyId: string,
  label: string,
  readiness: HarnessReadinessObserver,
): Promise<void> {
  if (process.platform === 'win32') {
    await waitForWindowsInputReady(host, ptyId, label, readiness);
    return;
  }
  await readiness.waitForShellReady(label);
}

async function main(): Promise<void> {
  ensureSpawnHelperExecutable();

  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pty-harness-')));

  await runner.run('real command round-trip at project root', async (deadlineAt) => {
    const cwdToken = randomUUID();
    writeFileSync(join(tmp, CWD_PROOF_FILE), cwdToken, 'utf8');
    const host = createHost(BASE_ENV);
    const io = host.streamOf('io');
    const readiness = createHarnessReadinessObserver(
      io,
      deadlineAt,
      harnessBudget.reportDeadlineAt,
    );
    host.send({ type: 'create', ptyId: 'io', cwd: tmp, cols: 80, rows: 24 });
    await waitForInteractiveShellReady(
      host,
      'io',
      'interactive shell ready at project root',
      readiness,
    );
    host.send({
      type: 'input',
      ptyId: 'io',
      data: `${shellCommands.arithmetic('HARNESS', 6, 7, 'DONE')}\r`,
    });
    await readiness.waitForCondition(
      () => io.read().includes('HARNESS_42_DONE'),
      'evaluated command output',
    );
    host.send({
      type: 'input',
      ptyId: 'io',
      data: `${buildCwdFileProofCommand(process.platform, CWD_PROOF_FILE)}\r`,
    });
    await readiness.waitForCondition(
      () => io.read().includes(`CWD_PROOF=${cwdToken}`),
      'relative sentinel read at project root',
    );
  });

  await runner.run('strips desktop env markers from the shell', async (deadlineAt) => {
    const host = createHost({
      ...BASE_ENV,
      OK_ELECTRON_PROTOCOL_HOST: '1',
      OK_LOCK_KIND: 'interactive',
    });
    const env = host.streamOf('env');
    const readiness = createHarnessReadinessObserver(
      env,
      deadlineAt,
      harnessBudget.reportDeadlineAt,
    );
    host.send({ type: 'create', ptyId: 'env', cwd: tmp, cols: 80, rows: 24 });
    await waitForInteractiveShellReady(
      host,
      'env',
      'interactive shell ready with desktop markers stripped',
      readiness,
    );
    host.send({
      type: 'input',
      ptyId: 'env',
      data: `${shellCommands.readEnvironment('OK_LOCK_KIND', 'LOCK')}\r`,
    });
    host.send({
      type: 'input',
      ptyId: 'env',
      data: `${shellCommands.readEnvironment('OK_ELECTRON_PROTOCOL_HOST', 'HOST')}\r`,
    });
    await readiness.waitForCondition(
      () => env.read().includes('LOCK=[]') && env.read().includes('HOST=[]'),
      'empty markers in shell',
    );
    if (env.read().includes('LOCK=[interactive]')) {
      throw new Error('OK_LOCK_KIND leaked into the shell');
    }
  });

  if (process.platform === 'win32') {
    await runner.run('PowerShell executes a structured launch command', async (deadlineAt) => {
      const powershell = windowsPowerShellPath();
      if (!existsSync(powershell)) throw new Error(`Windows PowerShell is missing: ${powershell}`);

      const launchToken = randomUUID();
      const host = createHost(
        {
          ...BASE_ENV,
          OK_HARNESS_LAUNCH_TOKEN: launchToken,
        },
        (path) => !/[\\/]pwsh\.exe$/i.test(path) && existsSync(path),
        () => null,
      );
      const launch = host.streamOf('launch');
      const readiness = createHarnessReadinessObserver(
        launch,
        deadlineAt,
        harnessBudget.reportDeadlineAt,
      );
      host.send({
        type: 'create',
        ptyId: 'launch',
        cwd: tmp,
        cols: 80,
        rows: 24,
        launchCommand: {
          executable: 'cmd.exe',
          args: ['/d', '/c', 'echo', '%OK_HARNESS_LAUNCH_TOKEN%'],
        },
      });
      await readiness.waitForCondition(
        () => launch.read().includes(launchToken),
        'PowerShell EncodedCommand output',
        { stallMs: HARNESS_WINDOWS_LAUNCH_STALL_MS },
      );
      const resolvedFamily = host.shellFamilyOf('launch');
      if (resolvedFamily !== 'powershell') {
        throw new Error(`PowerShell launch resolved shell family ${String(resolvedFamily)}`);
      }
      await waitForWindowsInputReady(
        host,
        'launch',
        'PowerShell remains interactive after EncodedCommand',
        readiness,
      );
      if (host.errorOf('launch') !== null) {
        throw new Error(`PowerShell launch failed: ${host.errorOf('launch')}`);
      }
    });
  }

  await runner.run('host survives a PTY death and respawns', async (deadlineAt) => {
    const host = createHost(BASE_ENV);
    const first = host.streamOf('c1');
    const firstReadiness = createHarnessReadinessObserver(
      first,
      deadlineAt,
      harnessBudget.reportDeadlineAt,
    );
    host.send({ type: 'create', ptyId: 'c1', cwd: tmp, cols: 80, rows: 24 });
    const firstOutput = await firstReadiness.waitForCompletion(
      () => first.read().length > 0,
      'first shell prompt',
    );
    host.send({ type: 'kill', ptyId: 'c1' });
    const exited = await waitForHarnessExit(first, () => host.exitOf('c1'), 'exit after kill', {
      after: firstOutput,
      initialDeadlineAt: deadlineAt,
      reportDeadlineAt: harnessBudget.reportDeadlineAt,
    });
    const second = host.streamOf('c2');
    const secondReadiness = createHarnessReadinessAfterCompletion(second, {
      after: exited,
      initialDeadlineAt: deadlineAt,
      reportDeadlineAt: harnessBudget.reportDeadlineAt,
    });
    host.send({ type: 'create', ptyId: 'c2', cwd: tmp, cols: 80, rows: 24 });
    await secondReadiness.waitForCondition(
      () => second.read().length > 0,
      'second shell prompt (host survived)',
    );
  });

  await runner.run('bad shell surfaces as a spawn failure', async (deadlineAt) => {
    const badShell = join(
      tmp,
      process.platform === 'win32' ? 'no-such-shell-xyz.exe' : 'no-such-shell-xyz',
    );
    const host = createHost(
      { ...BASE_ENV, SHELL: badShell },
      (path) => path === badShell || existsSync(path),
      () => badShell,
    );
    const bad = host.streamOf('bad');
    host.send({
      type: 'create',
      ptyId: 'bad',
      cwd: tmp,
      cols: 80,
      rows: 24,
    });
    await waitForCondition(
      bad,
      () => host.exitOf('bad') !== null || host.errorOf('bad') !== null,
      'failure for unspawnable shell',
      { backstopAt: deadlineAt },
    );
    const exit = host.exitOf('bad');
    if (exit && exit.exitCode === 0 && exit.signal === null) {
      throw new Error('expected a non-zero/failed exit for a bad shell');
    }
  });

  const unrun = runner.unrunTitles();
  if (unrun.length > 0) {
    console.log(runner.verdictLine(` :: never ran ${unrun.join(', ')}`));
    process.exit(1);
  }
  console.log(runner.verdictLine(''));
  process.exit(runner.passed() ? 0 : 1);
}

const hardTimeout = setTimeout(() => {
  console.log(runner.hardTimeoutVerdict());
  process.exit(1);
}, HARNESS_BUDGET_MS);
hardTimeout.unref();

void main().catch((err) => {
  console.log(runner.verdictLine(` :: ${(err as Error).message}`));
  process.exit(1);
});
