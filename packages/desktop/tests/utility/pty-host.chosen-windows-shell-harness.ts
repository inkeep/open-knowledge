import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isCmdSafeBatchLaunch } from '@inkeep/openknowledge-core/handoff';
import type { WindowsTerminalShell } from '@inkeep/openknowledge-core/settings';
import { isProgramLookupSwitch } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { windowsPathKey } from '../../src/shared/windows-env.ts';
import type { SpawnPty } from '../../src/utility/pty-host.ts';
import { buildInputReadyProbe } from '../smoke/_helpers/terminal-smoke-shell.ts';
import {
  buildCwdFileProofCommand,
  createHarnessBudget,
  createHarnessReadinessObserver,
  createPtyHostProbe,
  HARNESS_REPORT_RESERVE_MS,
  HARNESS_WINDOWS_LAUNCH_STALL_MS,
  HarnessBudgetRefusal,
  type HarnessReadinessObserver,
  harnessTimeouts,
  remainingGrantMs,
  resolveHarnessBudgetMs,
} from '../support/pty-readiness.test-helper.ts';
import { createHarnessScenarioRunner } from '../support/pty-startup-trace.test-helper.ts';
import { CHOSEN_WINDOWS_SHELL_SCENARIO_TITLES } from '../support/real-io-harness-roster.test-helper.ts';
import { WINDOWS_OS_MAX_BUDGET_MS } from '../support/windows-os-state.test-helper.ts';

const require = createRequire(import.meta.url);
const { spawn } = require('node-pty') as { spawn: SpawnPty };

const [
  GIT_BASH_LAUNCH,
  GIT_BASH_NATIVE_PROGRAM,
  COMMAND_PROMPT_LAUNCH,
  MISSING_CHOICE,
  GIT_BASH_CMD_ONLY_PROGRAM,
  COMMAND_PROMPT_QUOTED_PROGRAM,
  WINDOWS_POWERSHELL_PS1_SHIM_PROGRAM,
  WINDOWS_POWERSHELL_CMD_PROGRAM_LOOKUP,
  SPACED_CMD_IN_COMMAND_PROMPT,
  SPACED_CMD_IN_WINDOWS_POWERSHELL,
  SPACED_CMD_IN_POWERSHELL_7,
  SPACED_CMD_IN_GIT_BASH,
  SPACED_CMD_ON_PATH_IN_WINDOWS_POWERSHELL,
] = CHOSEN_WINDOWS_SHELL_SCENARIO_TITLES;

const hostLogger = {
  warn: (entry: Record<string, unknown>) => console.log(`PTY_HOST warn ${JSON.stringify(entry)}`),
  info: (entry: Record<string, unknown>) => console.log(`PTY_HOST info ${JSON.stringify(entry)}`),
};

const HARNESS_BUDGET_MS = resolveHarnessBudgetMs(
  process.env.OK_PTY_HARNESS_BUDGET_MS,
  harnessTimeouts(process.platform).budgetMs,
);
const harnessBudget = createHarnessBudget(HARNESS_BUDGET_MS, HARNESS_REPORT_RESERVE_MS);
const runner = createHarnessScenarioRunner({
  titles: CHOSEN_WINDOWS_SHELL_SCENARIO_TITLES,
  grantMs: (before) => harnessBudget.grantMs(before),
  isRefusal: (error) => error instanceof HarnessBudgetRefusal,
  print: (line) => console.log(line),
});

const BASE_ENV = { ...process.env };
const ENV_WITHOUT_PROGRAM_LOOKUP_SWITCH = Object.fromEntries(
  Object.entries(BASE_ENV).filter(([name]) => !isProgramLookupSwitch(name)),
);
const LAUNCH_TOKEN_NAME = 'OK_HARNESS_LAUNCH_TOKEN';
const CWD_PROOF_FILE = '.ok-pty-cwd-proof';
const PLANTED_PROGRAM_OUTPUT = 'OK_HARNESS_PLANTED_PROGRAM_RAN';
const LOOKUP_PROBE_PROGRAM = 'ok-cmd-lookup-probe';

const NATIVE_PROGRAM_ENV_NAME = 'OK_HARNESS_NATIVE_PROGRAM_ENV';
const NATIVE_PROGRAM_ARGS = [
  'chat',
  '--settings',
  '.openknowledge/local/terminal/claude-settings-mcp.json',
  '--yes=false',
  '@scope/pkg@1.2.3',
  'it\'s a "test"',
  '$HOME',
  '`date`',
  '100%',
  'wow!',
  'héllo wörld',
];
const NATIVE_PROGRAM_ENV_VALUE = 'it\'s "héllo wörld" $HOME `date` 100% wow!';
const NATIVE_PROGRAM_REPORT_SCRIPT =
  `const r=Buffer.from(JSON.stringify({argv:process.argv.slice(1),env:process.env.${NATIVE_PROGRAM_ENV_NAME}??null})).toString('base64');` +
  "process.stdout.write('\\n'+'OK_NATIVE'+'_PROGRAM['+r+']OK_NATIVE'+'_PROGRAM\\n')";
const NATIVE_PROGRAM_REPORT = /OK_NATIVE_PROGRAM\[([A-Za-z0-9+/=]*)\]OK_NATIVE_PROGRAM/u;
const NATIVE_PROGRAM_COLS = 400;
const TERMINAL_CONTROL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC and BEL bytes are the terminal control sequences ConPTY can interleave with the report
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]|[\r\n]/gu;

function nativeProgramReport(output: string): string | null {
  return NATIVE_PROGRAM_REPORT.exec(output.replace(TERMINAL_CONTROL, ''))?.[1] ?? null;
}

const QUOTED_PROGRAM_FOLDER = 'Jo Smith (x86) & Co';
const QUOTED_PROGRAM_ARGS = [
  '--from',
  'fast-agent-acp<=0.10.1',
  '--home',
  'C:\\Users\\Jo Smith\\',
  'a b',
  'a\tb',
  'a&b',
  'a|b',
  'a>b',
  '(a)',
  'a^b',
  '',
  'héllo wörld',
];
const QUOTED_PROGRAM_ENV_VALUE = 'C:\\Users\\Jo Smith\\cache héllo';

const CMD_ONLY_PROGRAM = 'ok-cmd-only-probe';
const CMD_ONLY_PROGRAM_SOURCE = '@echo off\r\necho OK_CMD_ONLY[%~1]OK_CMD_ONLY\r\n';
const CMD_ONLY_REPORT = /OK_CMD_ONLY\[([^\]]*)\]OK_CMD_ONLY/u;

function cmdOnlyReport(output: string): string | null {
  return CMD_ONLY_REPORT.exec(output.replace(TERMINAL_CONTROL, ''))?.[1] ?? null;
}

const PS1_SHIM_PROGRAM = 'ok-ps1-shim-probe';
const PS1_SHIM_SCRIPT_SOURCE = "Write-Output ('OK_PS1_SHIM' + '_SCRIPT_RAN')\r\n";
const PS1_SHIM_SCRIPT_RAN = 'OK_PS1_SHIM_SCRIPT_RAN';
const SCRIPTS_DISABLED = 'running scripts is disabled';
const EXECUTION_POLICY_ENV_NAME = 'PSExecutionPolicyPreference';
const LOOKUP_SHIM_PROGRAM = 'ok-cmd-lookup-shim';

const SPACED_CMD_FOLDER = 'Jo Smith';
const SPACED_CMD_SPLIT_PROGRAM = 'Jo';
const SPACED_CMD_SPLIT_OUTPUT = 'OK_HARNESS_SPLIT_PROGRAM_RAN';
const SPACED_CMD_PATH_DECOY_OUTPUT = 'OK_HARNESS_PATH_DECOY_RAN';
const SPACED_CMD_PROGRAM = 'ok-spaced-cmd-probe';
const SPACED_CMD_PROGRAM_SOURCE =
  '@echo off\r\necho OK_SPACED_CMD[%~1][%~2][%~3][%~4]OK_SPACED_CMD\r\n';
const SPACED_CMD_REPORT = /OK_SPACED_CMD((?:\[[^\]%]*\])+)OK_SPACED_CMD/u;

function spacedCmdReport(output: string): string | null {
  return SPACED_CMD_REPORT.exec(visibleText(output))?.[1] ?? null;
}

function visibleText(output: string): string {
  return output.replace(TERMINAL_CONTROL, '');
}

function refusedScript(output: string, program: string): boolean {
  const text = visibleText(output);
  const named = text.indexOf(`${program}.ps1`);
  return named !== -1 && text.indexOf(SCRIPTS_DISABLED, named) !== -1;
}

function requireRewritableCmd(cmd: string, args: readonly string[]): void {
  if (!isCmdSafeBatchLaunch({ executable: cmd, args })) {
    throw new Error(
      `setup: the fixture ${cmd} has a character such as & or (, or a space together with an @, [ or ], in its path, so the host keeps its bare name or refuses its full path by design; run the harness with a TEMP folder without them`,
    );
  }
}

function requireTempWithoutSpaceRefusedCharacter(temp: string): void {
  if (/[@[\]]/u.test(temp)) {
    throw new Error(
      `setup: the TEMP folder ${temp} has an @, [ or ], which the host refuses together with the space in the fixture folder ${SPACED_CMD_FOLDER}; run the harness with a TEMP folder without them`,
    );
  }
}

function createHost(
  shellExists?: (path: string) => boolean,
  env: Record<string, string | undefined> = BASE_ENV,
): ReturnType<typeof createPtyHostProbe> {
  const host = createPtyHostProbe({
    spawn,
    env,
    shellExists,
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
}

async function resolvedChoice(
  host: ReturnType<typeof createHost>,
  ptyId: string,
  chosen: WindowsTerminalShell,
  readiness: HarnessReadinessObserver,
): Promise<void> {
  await readiness.waitForCondition(
    () => host.shellFamilyOf(ptyId) !== null,
    `shell resolution for the chosen ${chosen}`,
  );
  const unavailable = host.unavailableChoiceOf(ptyId);
  if (unavailable !== null) {
    throw new Error(
      `the chosen ${unavailable} was not found where detection looks on this computer, so the host opened the automatic shell`,
    );
  }
}

async function waitForInput(
  host: ReturnType<typeof createHost>,
  ptyId: string,
  platform: NodeJS.Platform,
  label: string,
  readiness: HarnessReadinessObserver,
): Promise<void> {
  const probe = buildInputReadyProbe(platform);
  const timing = await readiness.waitForEvaluatedInput(
    (data) => host.send({ type: 'input', ptyId, data }),
    { input: `${probe.command}\r`, marker: probe.marker },
    label,
  );
  console.log(
    `INPUT_READY ${label} firstOutputMs=${timing.firstOutputMs} firstOutput=${timing.firstOutput} readyMs=${timing.roundTripMs}`,
  );
}

function requireNoSpawnError(host: ReturnType<typeof createHost>, ptyId: string): void {
  const error = host.errorOf(ptyId);
  if (error !== null) throw new Error(`the terminal ${ptyId} failed to start: ${error}`);
}

async function main(): Promise<void> {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pty-chosen-shell-')));

  await runner.run(GIT_BASH_LAUNCH, async (deadlineAt) => {
    const launchToken = randomUUID();
    const cwdToken = randomUUID();
    writeFileSync(join(tmp, CWD_PROOF_FILE), cwdToken, 'utf8');
    const host = createHost();
    const bash = host.streamOf('bash');
    const readiness = createHarnessReadinessObserver(
      bash,
      deadlineAt,
      harnessBudget.reportDeadlineAt,
    );
    host.send({
      type: 'create',
      ptyId: 'bash',
      cwd: tmp,
      cols: 80,
      rows: 24,
      windowsShell: 'git_bash',
      launchCommand: {
        executable: 'printenv',
        args: [LAUNCH_TOKEN_NAME],
        env: { [LAUNCH_TOKEN_NAME]: launchToken },
      },
    });
    await resolvedChoice(host, 'bash', 'git_bash', readiness);
    const family = host.shellFamilyOf('bash');
    if (family !== 'bash') throw new Error(`the chosen Git Bash resolved shell family ${family}`);
    await readiness.waitForCondition(
      () => bash.read().includes(launchToken),
      'launch command output in Git Bash',
      { stallMs: HARNESS_WINDOWS_LAUNCH_STALL_MS },
    );
    await waitForInput(
      host,
      'bash',
      'linux',
      'Git Bash stays interactive after the launch',
      readiness,
    );
    host.send({
      type: 'input',
      ptyId: 'bash',
      data: `${buildCwdFileProofCommand('linux', CWD_PROOF_FILE)}\r`,
    });
    await readiness.waitForCondition(
      () => bash.read().includes(`CWD_PROOF=${cwdToken}`),
      'Git Bash reads a relative file in the folder the terminal opened in',
    );
    requireNoSpawnError(host, 'bash');
  });

  await runner.run(GIT_BASH_NATIVE_PROGRAM, async (deadlineAt) => {
    const host = createHost();
    const native = host.streamOf('bash-native');
    const readiness = createHarnessReadinessObserver(
      native,
      deadlineAt,
      harnessBudget.reportDeadlineAt,
    );
    host.send({
      type: 'create',
      ptyId: 'bash-native',
      cwd: tmp,
      cols: NATIVE_PROGRAM_COLS,
      rows: 24,
      windowsShell: 'git_bash',
      launchCommand: {
        executable: process.execPath,
        args: ['-e', NATIVE_PROGRAM_REPORT_SCRIPT, '--', ...NATIVE_PROGRAM_ARGS],
        env: { [NATIVE_PROGRAM_ENV_NAME]: NATIVE_PROGRAM_ENV_VALUE },
      },
    });
    await resolvedChoice(host, 'bash-native', 'git_bash', readiness);
    const family = host.shellFamilyOf('bash-native');
    if (family !== 'bash') throw new Error(`the chosen Git Bash resolved shell family ${family}`);
    await readiness.waitForCondition(
      () => nativeProgramReport(native.read()) !== null,
      'the native program reports the arguments and launch env it received',
      { stallMs: HARNESS_WINDOWS_LAUNCH_STALL_MS },
    );
    const encoded = nativeProgramReport(native.read()) ?? '';
    const received = Buffer.from(encoded, 'base64').toString('utf8');
    const sent = JSON.stringify({ argv: NATIVE_PROGRAM_ARGS, env: NATIVE_PROGRAM_ENV_VALUE });
    if (received !== sent) {
      throw new Error(`the native program received ${received}, but the launch sent ${sent}`);
    }
    requireNoSpawnError(host, 'bash-native');
  });

  await runner.run(COMMAND_PROMPT_LAUNCH, async (deadlineAt) => {
    const launchToken = randomUUID();
    const folder = mkdtempSync(join(tmp, 'cmd-'));
    const binDir = mkdtempSync(join(tmp, 'cmd-path-'));
    writeFileSync(
      join(folder, `${LOOKUP_PROBE_PROGRAM}.cmd`),
      `@echo ${PLANTED_PROGRAM_OUTPUT}\r\n`,
      'utf8',
    );
    writeFileSync(
      join(binDir, `${LOOKUP_PROBE_PROGRAM}.cmd`),
      `@echo off\r\nset ${LAUNCH_TOKEN_NAME}\r\n`,
      'utf8',
    );
    const pathKey = windowsPathKey(ENV_WITHOUT_PROGRAM_LOOKUP_SWITCH);
    const host = createHost(undefined, {
      ...ENV_WITHOUT_PROGRAM_LOOKUP_SWITCH,
      [pathKey]: [binDir, ENV_WITHOUT_PROGRAM_LOOKUP_SWITCH[pathKey]]
        .filter((entry) => entry !== undefined)
        .join(';'),
    });
    const cmd = host.streamOf('cmd');
    const readiness = createHarnessReadinessObserver(
      cmd,
      deadlineAt,
      harnessBudget.reportDeadlineAt,
    );
    host.send({
      type: 'create',
      ptyId: 'cmd',
      cwd: folder,
      cols: 80,
      rows: 24,
      windowsShell: 'cmd',
      launchCommand: {
        executable: LOOKUP_PROBE_PROGRAM,
        args: [],
        env: { [LAUNCH_TOKEN_NAME]: launchToken },
      },
    });
    await resolvedChoice(host, 'cmd', 'cmd', readiness);
    const family = host.shellFamilyOf('cmd');
    if (family !== 'cmd')
      throw new Error(`the chosen Command Prompt resolved shell family ${family}`);
    await readiness.waitForCondition(
      () =>
        cmd.read().includes(`${LAUNCH_TOKEN_NAME}=${launchToken}`) ||
        cmd.read().includes(PLANTED_PROGRAM_OUTPUT),
      'launch command output in Command Prompt',
      { stallMs: HARNESS_WINDOWS_LAUNCH_STALL_MS },
    );
    if (cmd.read().includes(PLANTED_PROGRAM_OUTPUT)) {
      throw new Error(
        `Command Prompt ran the ${LOOKUP_PROBE_PROGRAM}.cmd in the folder the tab opened in instead of the one on PATH`,
      );
    }
    await readiness.waitForEvaluatedInput(
      (data) => host.send({ type: 'input', ptyId: 'cmd', data }),
      { input: `${LOOKUP_PROBE_PROGRAM}\r`, marker: PLANTED_PROGRAM_OUTPUT },
      `the planted ${LOOKUP_PROBE_PROGRAM}.cmd runs by its bare name from this tab under the lookup setting the tab received`,
    );
    requireNoSpawnError(host, 'cmd');
  });

  await runner.run(MISSING_CHOICE, async (deadlineAt) => {
    const host = createHost((path) => !/[\\/]bash\.exe$/iu.test(path) && existsSync(path));
    const fallback = host.streamOf('fallback');
    const readiness = createHarnessReadinessObserver(
      fallback,
      deadlineAt,
      harnessBudget.reportDeadlineAt,
    );
    host.send({
      type: 'create',
      ptyId: 'fallback',
      cwd: tmp,
      cols: 80,
      rows: 24,
      windowsShell: 'git_bash',
    });
    await readiness.waitForCondition(
      () => host.shellFamilyOf('fallback') !== null,
      'shell resolution for a chosen Git Bash that is not installed',
    );
    const unavailable = host.unavailableChoiceOf('fallback');
    if (unavailable !== 'git_bash') {
      throw new Error(`expected a notice that Git Bash was not found, got ${unavailable}`);
    }
    const family = host.shellFamilyOf('fallback');
    if (family !== 'powershell') {
      throw new Error(`the automatic search opened shell family ${family}, not PowerShell`);
    }
    await waitForInput(
      host,
      'fallback',
      'win32',
      'the automatic shell accepts input after the fallback',
      readiness,
    );
    requireNoSpawnError(host, 'fallback');
  });

  await runner.run(GIT_BASH_CMD_ONLY_PROGRAM, async (deadlineAt) => {
    const token = randomUUID();
    const binDir = join(tmp, 'cmd-only-bin');
    mkdirSync(binDir);
    writeFileSync(join(binDir, `${CMD_ONLY_PROGRAM}.cmd`), CMD_ONLY_PROGRAM_SOURCE, 'utf8');
    const pathKey = windowsPathKey(BASE_ENV);
    const host = createHost(undefined, {
      ...BASE_ENV,
      [pathKey]: [binDir, BASE_ENV[pathKey]].filter((entry) => entry !== undefined).join(';'),
    });
    const cmdOnly = host.streamOf('bash-cmd-only');
    const readiness = createHarnessReadinessObserver(
      cmdOnly,
      deadlineAt,
      harnessBudget.reportDeadlineAt,
    );
    host.send({
      type: 'create',
      ptyId: 'bash-cmd-only',
      cwd: tmp,
      cols: 80,
      rows: 24,
      windowsShell: 'git_bash',
      launchCommand: { executable: CMD_ONLY_PROGRAM, args: [token] },
    });
    await resolvedChoice(host, 'bash-cmd-only', 'git_bash', readiness);
    const family = host.shellFamilyOf('bash-cmd-only');
    if (family !== 'bash') throw new Error(`the chosen Git Bash resolved shell family ${family}`);
    await readiness.waitForCondition(
      () => cmdOnlyReport(cmdOnly.read()) !== null,
      'the .cmd-only program prints the argument the launch passed',
      { stallMs: HARNESS_WINDOWS_LAUNCH_STALL_MS },
    );
    const received = cmdOnlyReport(cmdOnly.read());
    if (received !== token) {
      throw new Error(`the .cmd-only program printed ${received}, but the launch passed ${token}`);
    }
    requireNoSpawnError(host, 'bash-cmd-only');
  });

  await runner.run(COMMAND_PROMPT_QUOTED_PROGRAM, async (deadlineAt) => {
    const folder = mkdtempSync(join(tmp, 'cmd-quoted-'));
    const programFolder = join(folder, QUOTED_PROGRAM_FOLDER);
    mkdirSync(programFolder);
    const program = join(programFolder, basename(process.execPath));
    copyFileSync(process.execPath, program);
    const firstRunMs = Math.floor(deadlineAt - performance.now());
    if (firstRunMs <= 0) {
      throw new Error('the scenario deadline passed before the copied program could run once');
    }
    execFileSync(program, ['-e', ''], { timeout: firstRunMs, stdio: 'ignore', windowsHide: true });
    const host = createHost();
    const launches = [
      { ptyId: 'cmd-quoted-env', envValue: QUOTED_PROGRAM_ENV_VALUE },
      { ptyId: 'cmd-quoted', envValue: null },
    ];
    for (const { ptyId, envValue } of launches) {
      const quoted = host.streamOf(ptyId);
      const readiness = createHarnessReadinessObserver(
        quoted,
        deadlineAt,
        harnessBudget.reportDeadlineAt,
      );
      host.send({
        type: 'create',
        ptyId,
        cwd: folder,
        cols: NATIVE_PROGRAM_COLS,
        rows: 24,
        windowsShell: 'cmd',
        launchCommand: {
          executable: program,
          args: ['-e', NATIVE_PROGRAM_REPORT_SCRIPT, '--', ...QUOTED_PROGRAM_ARGS],
          ...(envValue === null ? {} : { env: { [NATIVE_PROGRAM_ENV_NAME]: envValue } }),
        },
      });
      await resolvedChoice(host, ptyId, 'cmd', readiness);
      const family = host.shellFamilyOf(ptyId);
      if (family !== 'cmd') {
        throw new Error(`the chosen Command Prompt resolved shell family ${family}`);
      }
      await readiness.waitForCondition(
        () => nativeProgramReport(quoted.read()) !== null,
        `the program reports the quoted arguments it received through Command Prompt (${ptyId})`,
        { stallMs: HARNESS_WINDOWS_LAUNCH_STALL_MS },
      );
      const received = Buffer.from(nativeProgramReport(quoted.read()) ?? '', 'base64').toString(
        'utf8',
      );
      const sent = JSON.stringify({ argv: QUOTED_PROGRAM_ARGS, env: envValue });
      if (received !== sent) {
        throw new Error(`the program received ${received}, but the launch sent ${sent}`);
      }
      requireNoSpawnError(host, ptyId);
    }
  });

  await runner.run(WINDOWS_POWERSHELL_PS1_SHIM_PROGRAM, async (deadlineAt) => {
    const token = randomUUID();
    const binDir = join(tmp, 'ps1-shim-bin');
    mkdirSync(binDir);
    const shim = join(binDir, `${PS1_SHIM_PROGRAM}.cmd`);
    writeFileSync(shim, CMD_ONLY_PROGRAM_SOURCE, 'utf8');
    requireRewritableCmd(shim, [token]);
    const script = join(binDir, `${PS1_SHIM_PROGRAM}.ps1`);
    writeFileSync(script, PS1_SHIM_SCRIPT_SOURCE, 'utf8');
    const envWithoutPolicy = Object.fromEntries(
      Object.entries(BASE_ENV).filter(
        ([name]) => name.toLowerCase() !== EXECUTION_POLICY_ENV_NAME.toLowerCase(),
      ),
    );
    const pathKey = windowsPathKey(envWithoutPolicy);
    const host = createHost(undefined, {
      ...envWithoutPolicy,
      [EXECUTION_POLICY_ENV_NAME]: 'Restricted',
      [pathKey]: [binDir, envWithoutPolicy[pathKey]]
        .filter((entry) => entry !== undefined)
        .join(';'),
    });
    const launches = [
      { ptyId: 'powershell-restricted-witness', executable: script, args: [] },
      { ptyId: 'powershell-ps1-shim', executable: PS1_SHIM_PROGRAM, args: [token] },
    ];
    for (const { ptyId, executable, args } of launches) {
      const stream = host.streamOf(ptyId);
      const readiness = createHarnessReadinessObserver(
        stream,
        deadlineAt,
        harnessBudget.reportDeadlineAt,
      );
      host.send({
        type: 'create',
        ptyId,
        cwd: tmp,
        cols: NATIVE_PROGRAM_COLS,
        rows: 24,
        windowsShell: 'windows_powershell',
        launchCommand: { executable, args },
      });
      await resolvedChoice(host, ptyId, 'windows_powershell', readiness);
      const family = host.shellFamilyOf(ptyId);
      if (family !== 'powershell') {
        throw new Error(`the chosen Windows PowerShell resolved shell family ${family}`);
      }
      await readiness.waitForCondition(
        () =>
          cmdOnlyReport(stream.read()) !== null ||
          visibleText(stream.read()).includes(PS1_SHIM_SCRIPT_RAN) ||
          refusedScript(stream.read(), PS1_SHIM_PROGRAM),
        `Windows PowerShell runs or refuses the launched program (${ptyId})`,
        { stallMs: HARNESS_WINDOWS_LAUNCH_STALL_MS },
      );
      const refused = refusedScript(stream.read(), PS1_SHIM_PROGRAM);
      if (executable === script) {
        if (!refused) {
          throw new Error(
            `Restricted policy not in force: Windows PowerShell ran ${PS1_SHIM_PROGRAM}.ps1 by its full path under ${EXECUTION_POLICY_ENV_NAME}=Restricted`,
          );
        }
      } else {
        if (refused || visibleText(stream.read()).includes(PS1_SHIM_SCRIPT_RAN)) {
          throw new Error(
            `Windows PowerShell took ${PS1_SHIM_PROGRAM}.ps1 instead of the .cmd beside it: ${refused ? 'the script policy refused it' : 'the script ran'}`,
          );
        }
        const received = cmdOnlyReport(stream.read());
        if (received !== token) {
          throw new Error(`the .cmd printed ${received}, but the launch passed ${token}`);
        }
      }
      requireNoSpawnError(host, ptyId);
    }
  });

  await runner.run(WINDOWS_POWERSHELL_CMD_PROGRAM_LOOKUP, async (deadlineAt) => {
    const token = randomUUID();
    const folder = mkdtempSync(join(tmp, 'ps1-lookup-'));
    const binDir = mkdtempSync(join(tmp, 'ps1-lookup-path-'));
    const shim = join(binDir, `${LOOKUP_SHIM_PROGRAM}.cmd`);
    writeFileSync(shim, `@echo off\r\n${LOOKUP_PROBE_PROGRAM} %*\r\n`, 'utf8');
    requireRewritableCmd(shim, [token]);
    writeFileSync(join(binDir, `${LOOKUP_SHIM_PROGRAM}.ps1`), PS1_SHIM_SCRIPT_SOURCE, 'utf8');
    writeFileSync(join(binDir, `${LOOKUP_PROBE_PROGRAM}.cmd`), CMD_ONLY_PROGRAM_SOURCE, 'utf8');
    writeFileSync(
      join(folder, `${LOOKUP_PROBE_PROGRAM}.cmd`),
      `@echo ${PLANTED_PROGRAM_OUTPUT}\r\n`,
      'utf8',
    );
    const pathKey = windowsPathKey(ENV_WITHOUT_PROGRAM_LOOKUP_SWITCH);
    const host = createHost(undefined, {
      ...ENV_WITHOUT_PROGRAM_LOOKUP_SWITCH,
      [pathKey]: [binDir, ENV_WITHOUT_PROGRAM_LOOKUP_SWITCH[pathKey]]
        .filter((entry) => entry !== undefined)
        .join(';'),
    });
    const ptyId = 'powershell-cmd-lookup';
    const stream = host.streamOf(ptyId);
    const readiness = createHarnessReadinessObserver(
      stream,
      deadlineAt,
      harnessBudget.reportDeadlineAt,
    );
    host.send({
      type: 'create',
      ptyId,
      cwd: folder,
      cols: NATIVE_PROGRAM_COLS,
      rows: 24,
      windowsShell: 'windows_powershell',
      launchCommand: { executable: LOOKUP_SHIM_PROGRAM, args: [token] },
    });
    await resolvedChoice(host, ptyId, 'windows_powershell', readiness);
    const family = host.shellFamilyOf(ptyId);
    if (family !== 'powershell') {
      throw new Error(`the chosen Windows PowerShell resolved shell family ${family}`);
    }
    await readiness.waitForCondition(
      () =>
        cmdOnlyReport(stream.read()) !== null ||
        visibleText(stream.read()).includes(PLANTED_PROGRAM_OUTPUT) ||
        visibleText(stream.read()).includes(PS1_SHIM_SCRIPT_RAN) ||
        refusedScript(stream.read(), LOOKUP_SHIM_PROGRAM),
      'the .cmd Windows PowerShell was handed starts the program it names',
      { stallMs: HARNESS_WINDOWS_LAUNCH_STALL_MS },
    );
    if (visibleText(stream.read()).includes(PLANTED_PROGRAM_OUTPUT)) {
      throw new Error(
        `the .cmd Windows PowerShell was handed ran the ${LOOKUP_PROBE_PROGRAM}.cmd in the folder the tab opened in instead of the one on PATH`,
      );
    }
    if (
      refusedScript(stream.read(), LOOKUP_SHIM_PROGRAM) ||
      visibleText(stream.read()).includes(PS1_SHIM_SCRIPT_RAN)
    ) {
      throw new Error(`Windows PowerShell took ${LOOKUP_SHIM_PROGRAM}.ps1 instead of the .cmd`);
    }
    const received = cmdOnlyReport(stream.read());
    if (received !== token) {
      throw new Error(`the program on PATH printed ${received}, but the launch passed ${token}`);
    }
    await readiness.waitForEvaluatedInput(
      (data) => host.send({ type: 'input', ptyId, data }),
      { input: `cmd /d /c ${LOOKUP_PROBE_PROGRAM}\r`, marker: PLANTED_PROGRAM_OUTPUT },
      `a Command Prompt started from this tab runs the planted ${LOOKUP_PROBE_PROGRAM}.cmd by its bare name, under the lookup setting the tab received`,
    );
    requireNoSpawnError(host, ptyId);
  });

  const spacedCmdLaunches = [
    {
      title: SPACED_CMD_IN_COMMAND_PROMPT,
      ptyId: 'spaced-cmd-cmd',
      chosen: 'cmd',
      family: 'cmd',
      bareName: false,
    },
    {
      title: SPACED_CMD_IN_WINDOWS_POWERSHELL,
      ptyId: 'spaced-cmd-windows-powershell',
      chosen: 'windows_powershell',
      family: 'powershell',
      bareName: false,
    },
    {
      title: SPACED_CMD_IN_POWERSHELL_7,
      ptyId: 'spaced-cmd-pwsh',
      chosen: 'pwsh',
      family: 'powershell',
      bareName: false,
    },
    {
      title: SPACED_CMD_IN_GIT_BASH,
      ptyId: 'spaced-cmd-git-bash',
      chosen: 'git_bash',
      family: 'bash',
      bareName: false,
    },
    {
      title: SPACED_CMD_ON_PATH_IN_WINDOWS_POWERSHELL,
      ptyId: 'spaced-cmd-windows-powershell-path',
      chosen: 'windows_powershell',
      family: 'powershell',
      bareName: true,
    },
  ] as const;
  for (const { title, ptyId, chosen, family, bareName } of spacedCmdLaunches) {
    await runner.run(title, async (deadlineAt) => {
      const token = randomUUID();
      const args = ['-y', token, '--cli'];
      const expected = `[-y][${token}][--cli][]`;
      const root = mkdtempSync(join(tmp, 'spaced-cmd-'));
      const programFolder = join(root, SPACED_CMD_FOLDER);
      mkdirSync(programFolder);
      const program = join(programFolder, `${SPACED_CMD_PROGRAM}.cmd`);
      writeFileSync(program, SPACED_CMD_PROGRAM_SOURCE, 'utf8');
      requireRewritableCmd(join(tmp, `${SPACED_CMD_PROGRAM}.cmd`), args);
      requireTempWithoutSpaceRefusedCharacter(tmp);
      const pathDecoyFolder = join(root, 'path-decoy');
      mkdirSync(pathDecoyFolder);
      writeFileSync(
        join(pathDecoyFolder, `${SPACED_CMD_PROGRAM}.cmd`),
        `@echo ${SPACED_CMD_PATH_DECOY_OUTPUT}\r\n`,
        'utf8',
      );
      writeFileSync(
        join(programFolder, `${SPACED_CMD_PROGRAM}.ps1`),
        PS1_SHIM_SCRIPT_SOURCE,
        'utf8',
      );
      writeFileSync(
        join(root, `${SPACED_CMD_SPLIT_PROGRAM}.cmd`),
        `@echo ${SPACED_CMD_SPLIT_OUTPUT}\r\n`,
        'utf8',
      );
      const folder = mkdtempSync(join(tmp, 'spaced-cmd-cwd-'));
      writeFileSync(
        join(folder, `${SPACED_CMD_PROGRAM}.cmd`),
        `@echo ${PLANTED_PROGRAM_OUTPUT}\r\n`,
        'utf8',
      );
      const envWithoutPolicy = Object.fromEntries(
        Object.entries(ENV_WITHOUT_PROGRAM_LOOKUP_SWITCH).filter(
          ([name]) => name.toLowerCase() !== EXECUTION_POLICY_ENV_NAME.toLowerCase(),
        ),
      );
      const pathKey = windowsPathKey(envWithoutPolicy);
      const host = createHost(undefined, {
        ...envWithoutPolicy,
        [EXECUTION_POLICY_ENV_NAME]: 'Restricted',
        [pathKey]: [bareName ? programFolder : pathDecoyFolder, envWithoutPolicy[pathKey]]
          .filter((entry) => entry !== undefined)
          .join(';'),
      });
      const stream = host.streamOf(ptyId);
      const readiness = createHarnessReadinessObserver(
        stream,
        deadlineAt,
        harnessBudget.reportDeadlineAt,
      );
      remainingGrantMs(deadlineAt, `shell resolution for the chosen ${chosen} (${ptyId})`);
      host.send({
        type: 'create',
        ptyId,
        cwd: folder,
        cols: NATIVE_PROGRAM_COLS,
        rows: 24,
        windowsShell: chosen,
        launchCommand: { executable: bareName ? SPACED_CMD_PROGRAM : program, args },
      });
      await resolvedChoice(host, ptyId, chosen, readiness);
      const resolved = host.shellFamilyOf(ptyId);
      if (resolved !== family) {
        throw new Error(`the chosen ${chosen} resolved shell family ${resolved}`);
      }
      await readiness.waitForCondition(
        () =>
          spacedCmdReport(stream.read()) !== null ||
          visibleText(stream.read()).includes(PLANTED_PROGRAM_OUTPUT) ||
          visibleText(stream.read()).includes(SPACED_CMD_PATH_DECOY_OUTPUT) ||
          visibleText(stream.read()).includes(SPACED_CMD_SPLIT_OUTPUT) ||
          visibleText(stream.read()).includes(PS1_SHIM_SCRIPT_RAN) ||
          refusedScript(stream.read(), SPACED_CMD_PROGRAM),
        `the .cmd in a folder with a space prints the arguments the launch passed (${ptyId})`,
        { stallMs: HARNESS_WINDOWS_LAUNCH_STALL_MS },
      );
      requireNoSpawnError(host, ptyId);
      const received = spacedCmdReport(stream.read());
      const text = visibleText(stream.read());
      if (text.includes(SPACED_CMD_PATH_DECOY_OUTPUT)) {
        throw new Error(
          `${chosen} looked ${SPACED_CMD_PROGRAM}.cmd up on PATH instead of running the full path in ${SPACED_CMD_FOLDER}`,
        );
      }
      if (text.includes(SPACED_CMD_SPLIT_OUTPUT)) {
        throw new Error(
          `${chosen} split the program path at the space and ran ${SPACED_CMD_SPLIT_PROGRAM}.cmd from the folder above it`,
        );
      }
      if (text.includes(PLANTED_PROGRAM_OUTPUT)) {
        throw new Error(
          `${chosen} ran the ${SPACED_CMD_PROGRAM}.cmd in the folder the tab opened in instead of the one in ${SPACED_CMD_FOLDER}`,
        );
      }
      if (refusedScript(stream.read(), SPACED_CMD_PROGRAM) || text.includes(PS1_SHIM_SCRIPT_RAN)) {
        throw new Error(`${chosen} took ${SPACED_CMD_PROGRAM}.ps1 instead of the .cmd beside it`);
      }
      if (received !== expected) {
        throw new Error(
          `the .cmd printed ${received} under ${chosen} (${ptyId}), but the launch passed ${expected}`,
        );
      }
    });
  }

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
