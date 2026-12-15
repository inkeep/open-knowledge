import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, inject, test } from 'vitest';
import type {} from '../../../../../../test-support/test-home.ts';
import { checkWindowsLoginChanges } from './start-at-login.test-helper.ts';
import { answerStartAtLoginArgument, type LoginItemApi } from './start-at-login.ts';

const windows = process.platform === 'win32';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const APPROVED_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
const PRODUCT = `OpenKnowledge Cloud Login Item Check ${process.pid}`;
const EXECUTABLE = 'C:\\Program Files\\OpenKnowledge Cloud\\OpenKnowledge Cloud.exe';
const REG = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
const DIAGNOSTICS_DIR = join(process.cwd(), 'test-results');
const ELECTRON_VERSION = createRequire(import.meta.url)('electron/package.json').version as string;
const DIAGNOSTIC_TAIL_LENGTH = 4096;

function crashDumpFiles(root: string, prefix = ''): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const relative = join(prefix, entry.name);
    if (entry.isDirectory()) return crashDumpFiles(join(root, entry.name), relative);
    return entry.name.endsWith('.dmp') ? [relative] : [];
  });
}

function diagnosticLogTail(file: string): string {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, DIAGNOSTIC_TAIL_LENGTH));
    const length = readSync(fd, tail, 0, tail.length, Math.max(0, size - tail.length));
    return tail.subarray(0, length).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unavailable(error: unknown): string {
  return `unavailable: ${failureMessage(error)}`;
}

function collected<T>(collect: () => T, onFailure: (error: unknown) => T): T {
  try {
    return collect();
  } catch (error) {
    return onFailure(error);
  }
}

const RUNNER = `const { app, crashReporter } = require('electron');
const { writeFileSync } = require('node:fs');
const [name, identity, call, options, out, crashDumps, stage] = process.argv.slice(-7);
app.setName(name);
app.setPath('crashDumps', crashDumps);
crashReporter.start({ uploadToServer: false });
writeFileSync(stage, 'startup');
app.on('will-quit', () => writeFileSync(stage, 'will-quit'));
app.on('quit', () => writeFileSync(stage, 'quit'));
app.whenReady().then(() => {
  writeFileSync(stage, 'ready');
  app.setAppUserModelId(identity);
  const parsed = JSON.parse(options);
  writeFileSync(stage, 'before-api');
  const result = call === 'set' ? (app.setLoginItemSettings(parsed), null) : app.getLoginItemSettings(parsed);
  writeFileSync(stage, 'after-api');
  writeFileSync(out, JSON.stringify(result));
  writeFileSync(stage, 'before-quit');
  setImmediate(() => app.quit());
});
`;

let dir = '';

beforeAll(() => {
  if (!windows) return;
  dir = mkdtempSync(join(tmpdir(), 'ok-login-item-'));
  mkdirSync(DIAGNOSTICS_DIR, { recursive: true });
  writeFileSync(join(dir, 'runner.cjs'), RUNNER);
});

afterAll(() => {
  if (!windows) return;
  spawnSync(REG, ['delete', RUN_KEY, '/v', PRODUCT, '/f']);
  spawnSync(REG, ['delete', APPROVED_KEY, '/v', PRODUCT, '/f']);
  rmSync(dir, { recursive: true, force: true });
});

const NATIVE_PATH_PROBE = `$clock = [Diagnostics.Stopwatch]::StartNew()
$ErrorActionPreference = 'Stop'
$evidencePath = $args[0]
$budget = [int]$args[1]
$report = [ordered]@{
  schemaVersion = 1
  state = 'unavailable'
  pid = $PID
  processBits = [IntPtr]::Size * 8
  powershellVersion = $PSVersionTable.PSVersion.ToString()
  userProfilePresent = $null -ne [Environment]::GetEnvironmentVariable('USERPROFILE')
  userProfileEqualsHome = [string]::Equals($env:USERPROFILE, $env:HOME, [StringComparison]::OrdinalIgnoreCase)
  observations = @()
  errorType = $null
}
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
namespace OkWindowsLoginProbe {
    public static class Native {
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        public static extern int SHGetFolderPathW(IntPtr hwnd, int csidl, IntPtr token, uint flags, StringBuilder path);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        public static extern uint GetFileAttributesW(string path);
        public static Timer BoundLifetime(int milliseconds) {
            return new Timer(_ => Environment.Exit(1), null, milliseconds, Timeout.Infinite);
        }
    }
}
'@
  $remaining = $budget - $clock.ElapsedMilliseconds
  if ($remaining -le 0) {
    $report.state = 'budget-exhausted'
  } else {
    $lifetime = [OkWindowsLoginProbe.Native]::BoundLifetime([int]$remaining)
    $ownedProfileRoot = [IO.Path]::GetFullPath($env:HOME).TrimEnd([IO.Path]::DirectorySeparatorChar)
    foreach ($csidlFlag in @(0, 0x4000)) {
      $buffer = [Text.StringBuilder]::new(260)
      $hresult = [OkWindowsLoginProbe.Native]::SHGetFolderPathW([IntPtr]::Zero, (0x001a -bor $csidlFlag), [IntPtr]::Zero, 0, $buffer)
      $resolved = $buffer.ToString()
      $row = [ordered]@{
        mode = if ($csidlFlag -eq 0) { 'current' } else { 'dont-verify-current' }
        hresult = '0x{0:X8}' -f $hresult
        pathReturned = $resolved.Length -gt 0
        lexicallyWithinOwnedHome = $null
        attributesState = 'no-path'
        attributesError = $null
      }
      if ($resolved.Length -gt 0) {
        $row.lexicallyWithinOwnedHome = $resolved.Equals($ownedProfileRoot, [StringComparison]::OrdinalIgnoreCase) -or $resolved.StartsWith($ownedProfileRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
        $attributes = [OkWindowsLoginProbe.Native]::GetFileAttributesW($resolved)
        $attributeError = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
        if ($attributes -eq [uint32]::MaxValue) {
          $row.attributesState = 'unavailable'
          $row.attributesError = '0x{0:X8}' -f $attributeError
        } elseif (($attributes -band 0x10) -ne 0) {
          $row.attributesState = 'directory'
        } else {
          $row.attributesState = 'not-directory'
        }
      }
      $report.observations += $row
    }
    $report.state = 'observed'
  }
} catch {
  $report.errorType = $_.Exception.GetType().FullName
}
[IO.File]::WriteAllText($evidencePath, ($report | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
if ($report.state -ne 'observed') { exit 1 }
`;

function nativePathProbe(
  invocation: string,
  environment: NodeJS.ProcessEnv,
  deadline: number,
): string {
  const script = join(dir, 'native-path-probe.ps1');
  const receipt = join(DIAGNOSTICS_DIR, `electron-login-item-${invocation}-native-path-probe.json`);
  const launchingHome = inject('okLaunchingHome');
  if (launchingHome === undefined) {
    writeFileSync(
      receipt,
      JSON.stringify(
        {
          schemaVersion: 1,
          invocation,
          state: 'unavailable',
          reason: 'missing-launching-home',
          arms: [],
        },
        null,
        2,
      ),
    );
    return receipt;
  }
  writeFileSync(script, NATIVE_PATH_PROBE);
  const launchingProfile: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(environment).filter(([name]) => name.toUpperCase() !== 'USERPROFILE'),
    ),
    USERPROFILE: launchingHome,
  };
  const arms = [
    { name: 'inherited-profile', env: environment },
    { name: 'launcher-profile-control', env: launchingProfile },
  ].map(({ name, env }) => {
    const timeout = Math.floor(deadline - performance.now());
    const changedEnvironmentNames = [
      ...new Set([...Object.keys(environment), ...Object.keys(env)]),
    ].filter((key) => environment[key] !== env[key]);
    if (timeout <= 0) return { name, state: 'budget-exhausted', changedEnvironmentNames };
    const output = join(DIAGNOSTICS_DIR, `electron-login-item-${invocation}-native-${name}.json`);
    const observed: SpawnSyncReturns<string> = spawnSync(
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, output, String(timeout)],
      { encoding: 'utf8', env, timeout },
    );
    return {
      name,
      state: 'returned',
      changedEnvironmentNames,
      allowanceMs: timeout,
      pid: observed.pid,
      status: observed.status,
      signal: observed.signal,
      errorName: observed.error?.name ?? null,
      errorCode:
        observed.error !== undefined &&
        'code' in observed.error &&
        typeof observed.error.code === 'string'
          ? observed.error.code
          : null,
      output,
      outputPresent: existsSync(output),
      stdoutBytes: Buffer.byteLength(observed.stdout ?? ''),
      stderrBytes: Buffer.byteLength(observed.stderr ?? ''),
    };
  });
  writeFileSync(
    receipt,
    JSON.stringify(
      { schemaVersion: 1, invocation, state: 'recorded', reason: null, arms },
      null,
      2,
    ),
  );
  return receipt;
}

function inElectron(identity: string, call: 'set' | 'get', options: unknown): unknown {
  const electron = createRequire(import.meta.url)('electron') as string;
  const invocation = `${process.pid}-${call}-${Date.now()}`;
  const out = join(dir, `${call}-${Date.now()}.json`);
  const crashDumps = join(DIAGNOSTICS_DIR, `electron-login-item-${invocation}-crash-dumps`);
  mkdirSync(crashDumps, { recursive: true });
  const stage = join(DIAGNOSTICS_DIR, `electron-login-item-${invocation}-stage.txt`);
  const diagnostics = join(DIAGNOSTICS_DIR, `electron-login-item-${invocation}.json`);
  const chromiumLog = join(DIAGNOSTICS_DIR, `electron-login-item-${invocation}-chromium.log`);
  const childEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL/i.test(name),
    ),
  );
  const timeout = 60_000;
  const deadline = performance.now() + timeout;
  const ran: SpawnSyncReturns<string> = spawnSync(
    electron,
    [
      '--enable-logging=file',
      `--log-file=${chromiumLog}`,
      join(dir, 'runner.cjs'),
      PRODUCT,
      identity,
      call,
      JSON.stringify(options),
      out,
      crashDumps,
      stage,
    ],
    { encoding: 'utf8', env: childEnv, timeout },
  );
  const report = {
    call,
    electron,
    electronVersion: ELECTRON_VERSION,
    crashDumpsDirectory: crashDumps,
    chromiumLog,
    chromiumLogTail: collected(() => diagnosticLogTail(chromiumLog), unavailable),
    status: ran.status,
    signal: ran.signal,
    error: ran.error?.message ?? null,
    stdout: ran.stdout ?? '',
    stderr: ran.stderr ?? '',
    stage: collected(() => readFileSync(stage, 'utf8'), unavailable),
    crashDumps: collected(
      () => crashDumpFiles(crashDumps),
      (error) => [unavailable(error)],
    ),
  };
  let receiptError: string | null = null;
  try {
    writeFileSync(diagnostics, JSON.stringify(report, null, 2));
  } catch (error) {
    receiptError = failureMessage(error);
  }
  if (ran.status !== 0) {
    const nativeProbe = collected(
      () => nativePathProbe(invocation, childEnv, deadline),
      (error) => `unavailable:${error instanceof Error ? error.name : 'unknown'}`,
    );
    const stageValue = report.stage.trim() || 'none';
    const stdoutTail = report.stdout.slice(-DIAGNOSTIC_TAIL_LENGTH);
    const stderrTail = report.stderr.slice(-DIAGNOSTIC_TAIL_LENGTH);
    throw new Error(
      `Electron ${call} exited status=${String(ran.status)} signal=${ran.signal ?? 'none'} stage=${stageValue} error=${ran.error?.message ?? 'none'} stdoutTail=${JSON.stringify(stdoutTail)} stderrTail=${JSON.stringify(stderrTail)} chromiumLog=${chromiumLog} chromiumLogTail=${JSON.stringify(report.chromiumLogTail)} diagnostics=${diagnostics} receiptError=${receiptError ?? 'none'} crashDumpsDirectory=${crashDumps} crashDumps=${report.crashDumps.join(', ') || 'none'} nativePathProbe=${nativeProbe}`,
    );
  }
  if (receiptError !== null)
    process.stderr.write(`Electron ${call} diagnostics unavailable: ${receiptError}\n`);
  return JSON.parse(readFileSync(out, 'utf8'));
}

function electronLoginItems(): LoginItemApi {
  let identity = '';
  return {
    setAppUserModelId(id: string) {
      identity = id;
    },
    getLoginItemSettings: (options) =>
      inElectron(identity, 'get', options) as ReturnType<LoginItemApi['getLoginItemSettings']>,
    setLoginItemSettings: (settings) => {
      inElectron(identity, 'set', settings);
    },
  };
}

function readCommand(): string | null {
  const read = spawnSync(REG, ['query', RUN_KEY, '/v', PRODUCT], { encoding: 'utf8' });
  if (read.status !== 0) return null;
  return /REG_SZ\s+(.+)$/m.exec(read.stdout)?.[1]?.trim() ?? null;
}

test.skipIf(!windows)(
  'on Windows each Start at login value is the one Run value under the product name, with the background argument for menu bar only and without it for open the app; a switch between them rewrites it, off removes it, and each answer says what the registry then holds',
  () => {
    checkWindowsLoginChanges(
      EXECUTABLE,
      (value) =>
        answerStartAtLoginArgument(value, {
          executable: EXECUTABLE,
          productName: PRODUCT,
          loginItems: electronLoginItems(),
        }),
      readCommand,
    );
  },
  240_000,
);
