import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { INSTANCE_SECRET_HEADER } from '@inkeep/openknowledge-core/local-api';
import { STOP_RETIRE_WAIT_MS } from '@inkeep/openknowledge-core/server';
import { writeShutdownReceipt } from '@inkeep/openknowledge-server';
import pino from 'pino';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { outsideTempDir } from '../../../test-support/temp-dir.test-helper.ts';
import {
  SPAWN_STARTUP_DEADLINE_MS,
  SPAWN_WAIT_EXTENSION_FACTOR,
} from '../src/shared/boot-narration.ts';
import { UNREACHABLE_CLOUD_ORIGIN } from '../tests/smoke/_helpers/desktop-target.ts';
import { preservePtyEvidence, readPtyPhaseRecords } from './pty-phase-evidence.mjs';
import {
  describeDriverTimeoutBudget,
  endWhatTheSmokeStarted,
  PACKAGED_BOOT_ENVELOPE_MS,
  PACKAGED_DISCOVERY_OVERRUN_MS,
  PACKAGED_DRIVER_MARGIN_MS,
  PACKAGED_DRIVER_TIMEOUT_MS,
  PACKAGED_PTY_ECHO_BUDGET_MS,
  packagedBrainLockPath,
  packagedDiscoveryDeadlineMs,
  packagedDriverSpawnOptions,
  packagedStartupBoundMs,
  removeSmokeFixture,
  retireBrain,
  runWindowsPackageTerminalSmoke,
  SMOKE_BRAIN_HEADING,
  SMOKE_BRAIN_PAGE,
  seedWindowsPtySmokeBrain,
  TEARDOWN_EXIT_WAIT_MS,
  windowsPackageAppEnv,
  windowsPackageLaunchArgs,
  windowsPtyDriverEnv,
} from './smoke-windows-terminal-package.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const driverPath = join(scriptDir, 'smoke-terminal-package-cdp.py');
const harnessPath = join(scriptDir, 'smoke-windows-terminal-package.mjs');
const pythonBin = process.env.OK_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
const DEAD_CDP_LIST_URL = 'http://127.0.0.1:9/json/list';

function runPython(args, env) {
  try {
    return {
      code: 0,
      output: execFileSync(pythonBin, args, {
        encoding: 'utf8',
        env: { ...process.env, ...env, PYTHONDONTWRITEBYTECODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 25_000,
      }),
    };
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(
        `no python interpreter at ${pythonBin}; the harness resolves env.OK_PYTHON ?? 'python', set OK_PYTHON to match`,
      );
    }
    return { code: error.status ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

function websocketStub(body) {
  return `def create_connection(url, timeout=None, origin=None):\n    ${body}\n`;
}

const CHATTY_PEER_STUB = [
  'import json',
  '',
  'class _Chatty:',
  '    def __init__(self, timeout):',
  '        self.timeout = timeout',
  '    def settimeout(self, value):',
  '        self.timeout = value',
  '    def send(self, payload):',
  '        pass',
  '    def recv(self):',
  '        return json.dumps({"id": 99, "method": "Runtime.consoleAPICalled"})',
  '    def close(self):',
  '        pass',
  '',
  'def create_connection(url, timeout=None, origin=None):',
  '    return _Chatty(timeout)',
  '',
].join('\n');

const WINDOW_RECORDING_STUB = [
  'import json, time',
  '',
  'class _Recorder:',
  '    def __init__(self):',
  '        self.seen = []',
  '        self.reads = 0',
  '    def settimeout(self, value):',
  '        self.seen.append(value)',
  '    def send(self, payload):',
  '        pass',
  '    def recv(self):',
  '        self.reads += 1',
  '        if self.reads >= 4:',
  '            raise RuntimeError("WINDOWS=" + json.dumps(self.seen))',
  '        time.sleep(0.05)',
  '        return json.dumps({"id": 99, "method": "Runtime.consoleAPICalled"})',
  '    def close(self):',
  '        pass',
  '',
  'def create_connection(url, timeout=None, origin=None):',
  '    return _Recorder()',
  '',
].join('\n');

const SPENT_ON_CONNECT_STUB = [
  'import json, time',
  '',
  'class _Idle:',
  '    def settimeout(self, value):',
  '        pass',
  '    def send(self, payload):',
  '        raise AssertionError("send ran after the deadline was already spent")',
  '    def recv(self):',
  '        return json.dumps({"id": 99})',
  '    def close(self):',
  '        print("CLOSED")',
  '',
  'def create_connection(url, timeout=None, origin=None):',
  '    time.sleep(0.4)',
  '    return _Idle()',
  '',
].join('\n');

function stubRootWithModule(source) {
  const stubRoot = mkdtempSync(join(tmpdir(), 'ok-cdp-driver-stub-'));
  fixtures.push(stubRoot);
  writeFileSync(join(stubRoot, 'websocket.py'), source);
  return stubRoot;
}

function stubRootWith(body) {
  return stubRootWithModule(websocketStub(body));
}
function brainPageEnv() {
  const { OK_SMOKE_APP_ORIGIN, OK_SMOKE_BRAIN_DOC_HASH, OK_SMOKE_BRAIN_HEADING } =
    windowsPtyDriverEnv({});
  return { OK_SMOKE_APP_ORIGIN, OK_SMOKE_BRAIN_DOC_HASH, OK_SMOKE_BRAIN_HEADING };
}

function openPickedBrainSnippet() {
  const run = runPython(
    [
      '-c',
      [
        'import importlib.util, sys, types',
        "sys.modules['websocket'] = types.ModuleType('websocket')",
        `spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(driverPath)})`,
        'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
        'sys.stdout.write(m.OPEN_PICKED_BRAIN)',
      ].join('\n'),
    ],
    {},
  );
  if (run.code !== 0) throw new Error(`snippet extraction failed: ${run.output}`);
  return run.output;
}

function runOpenPickedBrain(localBrains) {
  const window = { okDesktop: { localBrains } };
  return new Function('window', 'crypto', `return (\n${openPickedBrainSnippet()}\n);`)(window, {
    randomUUID: () => 'waiter',
  });
}

const MEASURED_SPAWN_TO_CDP_MS = 3_920;
const MEASURED_CDP_TO_EDITOR_MS = 5_940;

const fixtures = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

function ptyEchoSnippet(trace = false) {
  const extractor = [
    'import contextlib, importlib.util, io, sys, types',
    "sys.modules['websocket'] = types.ModuleType('websocket')",
    `spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(driverPath)})`,
    'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
    'seen = {}',
    'def fake(socket_url, expression, timeout=5):',
    "    if 'e' not in seen: seen['e'] = expression",
    "    return {'platform': 'win32'}",
    'm.evaluate_value = fake',
    "with contextlib.redirect_stdout(io.StringIO()): m.evaluate_pty_echo('ws://stub')",
    "sys.stdout.write(seen['e'])",
  ].join('\n');
  const run = runPython(['-c', extractor], {
    OK_SMOKE_ECHO_DEADLINE_MS: '10500',
    OK_PTY_PHASE_TRACE: trace ? '1' : '',
  });
  if (run.code !== 0) throw new Error(`snippet extraction failed: ${run.output}`);
  return run.output;
}

const STUB_PTY_ID = '5f1c2a70-3b6e-4d2f-9a11-7c0e5d8b4321';
const OTHER_PTY_ID = '0c4a9e18-77d5-4a63-8f20-1b93e6c5a7d4';
const STUB_EXIT_CODE = 3;

function stubRenderer({ duringStart = [] } = {}) {
  const channels = { data: [], exit: [], notice: [] };
  const subscribed = { data: 0, exit: 0, notice: 0 };
  let subscribedAtCreate = null;
  const subscribe = (channel) => (listener) => {
    channels[channel].push(listener);
    subscribed[channel] += 1;
    return () => {
      const at = channels[channel].indexOf(listener);
      if (at !== -1) channels[channel].splice(at, 1);
    };
  };
  const deliver = (channel, payload) => {
    for (const listener of channels[channel].slice()) listener(payload);
  };
  const dispatch = (step) => {
    if (typeof step === 'string') return deliver('data', { ptyId: STUB_PTY_ID, data: step });
    if (step.exit !== undefined) return deliver('exit', step.exit);
    return deliver('notice', step.notice);
  };
  return {
    subscriptionAudit: () => ({
      subscribed: { ...subscribed },
      subscribedAtCreate,
      active: {
        data: channels.data.length,
        exit: channels.exit.length,
        notice: channels.notice.length,
      },
    }),
    okDesktop: {
      config: { ptyAvailable: true },
      platform: 'win32',
      terminal: {
        onData: subscribe('data'),
        onExit: subscribe('exit'),
        onNotice: subscribe('notice'),
        async create() {
          subscribedAtCreate = { ...subscribed };
          return { ok: true, ptyId: STUB_PTY_ID };
        },
        async start() {
          for (const step of duringStart) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            dispatch(step);
          }
          return { ok: true };
        },
        async kill() {},
      },
    },
  };
}

function runPtyEchoSnippet(window, trace = false) {
  return new Function('window', `return (\n${ptyEchoSnippet(trace)}\n);`)(window);
}

function rejectionOf(pending) {
  return pending.then(
    (value) => {
      throw new Error(
        `the renderer expression resolved instead of timing out: ${JSON.stringify(value)}`,
      );
    },
    (reason) => reason,
  );
}

function timeoutFields(message) {
  const parsed =
    /^PTY echo timed out; output=("(?:[^"\\]|\\.)*"); timings=(\{.*?\}); endings=(\[.*\]); notices=(\[.*\])$/.exec(
      message,
    );
  if (parsed === null) {
    throw new Error(
      `the PTY echo timeout error named no ending: it must carry output, timings, endings and notices in that order, and it read ${message}`,
    );
  }
  return {
    output: JSON.parse(parsed[1]),
    timings: JSON.parse(parsed[2]),
    endings: JSON.parse(parsed[3]),
    notices: JSON.parse(parsed[4]),
  };
}

async function timedOutWith(duringStart) {
  const reason = await rejectionOf(runPtyEchoSnippet(stubRenderer({ duringStart })));
  return timeoutFields(reason.message);
}

async function terminalSubsystemLogReader() {
  const module = await import(pathToFileURL(harnessPath).href);
  expect(
    typeof module.readTerminalSubsystemLog,
    'the packaged Windows smoke must export a reader for the log the terminal subsystem actually writes, so a failing run can print it',
  ).toBe('function');
  return module.readTerminalSubsystemLog;
}

async function terminalSubsystemLogReaderOverNewestFirstListing() {
  vi.resetModules();
  vi.doMock('node:fs', async (importOriginal) => {
    const fs = await importOriginal();
    return {
      ...fs,
      readdirSync: (...args) =>
        fs
          .readdirSync(...args)
          .sort()
          .reverse(),
    };
  });
  try {
    return await terminalSubsystemLogReader();
  } finally {
    vi.doUnmock('node:fs');
    vi.resetModules();
  }
}

const NEWER_LOG = 'desktop.2026-09-24.log';
const OLDER_LOG = 'desktop.2026-09-23.log';
const UNREADABLE_LOG = 'desktop.2026-09-22.log';
const LAUNCHED_AT = Date.UTC(2026, 8, 23, 23, 59);
const BEFORE_LAUNCH = '2026-09-23T23:58:00.000Z';
const YESTERDAY_AFTER_LAUNCH = '2026-09-23T23:59:30.000Z';
const AFTER_LAUNCH = '2026-09-24T00:00:30.000Z';

function logsDirOf(home) {
  return join(home, '.openknowledge', 'logs');
}

function writeLogFile(logsDir, name, lines) {
  writeFileSync(join(logsDir, name), `${lines.join('\n')}\n`);
}

function homeWithLogs(lines, previousDayLines = null) {
  const home = mkdtempSync(join(tmpdir(), 'ok-win-pty-home-'));
  fixtures.push(home);
  const logsDir = logsDirOf(home);
  mkdirSync(logsDir, { recursive: true });
  if (previousDayLines !== null) writeLogFile(logsDir, OLDER_LOG, previousDayLines);
  writeLogFile(logsDir, NEWER_LOG, lines);
  return home;
}

const CONPTY_INIT = '\u001b[1t\u001b[c';
const MARKER_LINE = 'OK_PACKAGED_PTY_ECHO\r\n';
const RENDERER_TIMER_MS = 500;
const OVERSIZED_TERMINAL_LOG_LINES = 400;

describe('packaged Windows terminal smoke driver', () => {
  test('seeds a brain folder holding the document the driver waits for', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-win-pty-smoke-test-'));
    fixtures.push(root);
    const { projectDir: brainDir, userDataDir } = seedWindowsPtySmokeBrain(root);

    expect(readFileSync(join(brainDir, SMOKE_BRAIN_PAGE), 'utf8')).toBe(
      `# ${SMOKE_BRAIN_HEADING}\n`,
    );
    expect(userDataDir).toBe(join(root, 'user-data'));
  });

  test('launches the packaged app through a loopback-only CDP endpoint', () => {
    const args = windowsPackageLaunchArgs('C:\\Temp\\User Data');

    expect(args).toContain('--remote-debugging-address=127.0.0.1');
    expect(args).toContain('--remote-debugging-port=9222');
    expect(args).toContain('--user-data-dir=C:\\Temp\\User Data');
  });

  test("hands the packaged app its brain folder through the folder picker's test seam", () => {
    expect(windowsPackageAppEnv('C:\\Temp\\Project', {})).toMatchObject({
      OK_DESKTOP_E2E_SMOKE: '1',
      OK_DESKTOP_TEST_PICKED_PATH: 'C:\\Temp\\Project',
    });
  });

  test('gives the packaged app the closed Cloud origin unless the run names its own', () => {
    const originFor = (env) => windowsPackageAppEnv('C:\\Temp\\Project', env).OK_CLOUD_ORIGIN;

    expect(originFor({})).toBe(UNREACHABLE_CLOUD_ORIGIN);
    expect(originFor({ OK_CLOUD_ORIGIN: ' ' })).toBe(UNREACHABLE_CLOUD_ORIGIN);
    expect(originFor({ OK_CLOUD_ORIGIN: 'https://cloud.example.test' })).toBe(
      'https://cloud.example.test',
    );
  });

  test('points the CDP driver at the app address and the document the seed writes', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-win-pty-smoke-test-'));
    fixtures.push(root);
    const { projectDir: brainDir } = seedWindowsPtySmokeBrain(root);
    const env = windowsPtyDriverEnv({});

    expect(env.OK_SMOKE_APP_ORIGIN).toBe('ok-app://localhost');
    expect(env.OK_SMOKE_BRAIN_DOC_HASH).toBe('#/start.md');
    expect(readFileSync(join(brainDir, SMOKE_BRAIN_PAGE), 'utf8')).toContain(
      env.OK_SMOKE_BRAIN_HEADING,
    );
  });

  test('confirms the picked folder by its selection id and names the brain it opened', async () => {
    const asked = [];
    const brainId = await runOpenPickedBrain({
      openFolder: async (request) => {
        asked.push(['openFolder', request]);
        return request.selection === undefined
          ? { kind: 'selected', id: 'pick-1', folder: '/picked/notes' }
          : { kind: 'ready', brainId: 'brain-ready', origin: 'http://127.0.0.1:1' };
      },
      open: async () => {
        throw new Error('a ready folder needs no open by id');
      },
    });

    expect(brainId).toBe('brain-ready');
    expect(asked).toEqual([
      ['openFolder', { waiterId: 'waiter' }],
      ['openFolder', { waiterId: 'waiter', selection: { id: 'pick-1' } }],
    ]);
  });

  test('opens by id a picked folder that is already a brain, and names that brain', async () => {
    const asked = [];
    const brainId = await runOpenPickedBrain({
      openFolder: async () => ({
        kind: 'brain',
        brain: { host: 'device', brainId: 'brain-known' },
      }),
      open: async (request) => {
        asked.push(request);
        return { kind: 'ready', brainId: 'brain-known', origin: 'http://127.0.0.1:1' };
      },
    });

    expect(brainId).toBe('brain-known');
    expect(asked).toEqual([{ waiterId: 'waiter', brainId: 'brain-known' }]);
  });

  test('refuses an open of the picked folder that names no brain on this computer', async () => {
    await expect(
      runOpenPickedBrain({
        openFolder: async () => ({ kind: 'cancelled' }),
        open: async () => {
          throw new Error('nothing to open by id');
        },
      }),
    ).rejects.toThrow('opening the picked folder answered {"kind":"cancelled"}');
  });

  test('waits until the window shows the opened brain at its route with the seeded heading', () => {
    const { code, output } = runPython(
      [
        '-c',
        [
          'import importlib.util, sys, types',
          "sys.modules['websocket'] = types.ModuleType('websocket')",
          `spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(driverPath)})`,
          'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          'seen = []',
          'answers = iter([True, False, "TypeError", True])',
          'def evaluate(socket_url, expression, timeout=5):',
          '    seen.append(expression)',
          '    answer = next(answers)',
          '    if answer == "TypeError": raise TypeError("context destroyed by the navigation")',
          '    return answer',
          'm.evaluate_value = evaluate',
          'm.time.sleep = lambda seconds: None',
          "m.show_brain('ws://stub', 'brain-1', m.time.monotonic() + 60)",
          "print('PROBES=' + str(len(seen)))",
          "print('NAVIGATED=' + seen[0])",
          "print('PROBE=' + seen[-1])",
        ].join('\n'),
      ],
      brainPageEnv(),
    );

    expect(code, output).toBe(0);
    expect(output).toContain('PROBES=4');
    expect(output).toContain(
      `NAVIGATED=(location.assign("ok-app://localhost/this-device/brain-1/${documentLinkHash(SMOKE_BRAIN_PAGE)}"), true)`,
    );
    expect(output).toContain(
      `PROBE=location.pathname === "/this-device/brain-1/" && document.body.innerText.includes("${SMOKE_BRAIN_HEADING}")`,
    );
  });

  test('names the brain and the route it waited for when the window never shows it', () => {
    const { code, output } = runPython(
      [
        '-c',
        [
          'import importlib.util, sys, types',
          "sys.modules['websocket'] = types.ModuleType('websocket')",
          `spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(driverPath)})`,
          'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          'clock = iter([0, 0, 0, 3])',
          'm.time.monotonic = lambda: next(clock)',
          'm.time.sleep = lambda seconds: None',
          'm.evaluate_value = lambda socket_url, expression, timeout=5: False',
          'try:',
          "    m.show_brain('ws://stub', 'brain-1', 2)",
          'except RuntimeError as error:',
          "    print('ERROR=' + str(error))",
        ].join('\n'),
      ],
      brainPageEnv(),
    );

    expect(code, output).toBe(0);
    expect(output).toContain(
      `ERROR=the main window did not show brain brain-1 at /this-device/brain-1/ with '${SMOKE_BRAIN_HEADING}' before the discovery budget ran out; last probe answered False`,
    );
  });

  test('refuses to start when the harness did not hand it the brain page inputs', () => {
    const stubRoot = stubRootWith('raise OSError');
    const { code, output } = runPython([driverPath], {
      PYTHONPATH: stubRoot,
      OK_SMOKE_CDP_LIST_URL: DEAD_CDP_LIST_URL,
      OK_SMOKE_APP_ORIGIN: '',
      OK_SMOKE_BRAIN_DOC_HASH: '',
      OK_SMOKE_BRAIN_HEADING: '',
    });
    expect(code).toBe(1);
    expect(output).toContain(
      'ERROR: packaged PTY smoke misconfigured: OK_SMOKE_APP_ORIGIN is not set',
    );
    expect(output).not.toContain('the debug endpoint never answered');
  });

  test("runs the executable its build variant names, not another variant's", async () => {
    const packageDir = mkdtempSync(join(tmpdir(), 'ok-win-pty-variant-'));
    fixtures.push(packageDir);
    writeFileSync(join(packageDir, 'OpenKnowledge.exe'), 'fixture');

    await expect(
      runWindowsPackageTerminalSmoke({
        packageDir,
        platform: 'win32',
        env: { OK_DESKTOP_VARIANT: 'cloud' },
      }),
    ).rejects.toThrow(
      `packaged executable not found: ${join(packageDir, 'OpenKnowledge Cloud.exe')}`,
    );
  });

  test('fails closed when invoked anywhere except a real Windows runner', async () => {
    await expect(runWindowsPackageTerminalSmoke({ platform: 'linux' })).rejects.toThrow(
      /must run on Windows/,
    );
  });

  test('requires the CDP driver to exercise its Windows branch', () => {
    expect(windowsPtyDriverEnv({ SENTINEL: 'preserved' })).toEqual({
      SENTINEL: 'preserved',
      OK_PTY_PHASE_TRACE: '1',
      OK_SMOKE_EXPECT_PLATFORM: 'win32',
      OK_SMOKE_DISCOVERY_DEADLINE_MS: String(packagedDiscoveryDeadlineMs()),
      OK_SMOKE_ECHO_DEADLINE_MS: String(PACKAGED_PTY_ECHO_BUDGET_MS),
      OK_SMOKE_APP_ORIGIN: 'ok-app://localhost',
      OK_SMOKE_BRAIN_DOC_HASH: documentLinkHash(SMOKE_BRAIN_PAGE),
      OK_SMOKE_BRAIN_HEADING: SMOKE_BRAIN_HEADING,
    });
  });

  test('hands the CDP driver only env keys that driver reads', () => {
    const driver = readFileSync(driverPath, 'utf8');
    for (const key of Object.keys(windowsPtyDriverEnv({}))) {
      expect(driver).toMatch(new RegExp(`os\\.environ(?:\\.get\\(|\\[)"${key}"`));
    }
  });

  test('forwards that env and the driver budget to the spawn it actually makes', () => {
    const options = packagedDriverSpawnOptions('C:\\pkg', { SENTINEL: 'preserved' });
    expect(options.cwd).toBe('C:\\pkg');
    expect(options.timeout).toBe(PACKAGED_DRIVER_TIMEOUT_MS);
    expect(options.env).toEqual(windowsPtyDriverEnv({ SENTINEL: 'preserved' }));
  });

  test('spawns the packaged app without the first-launch MCP consent dialog over its terminal', async () => {
    const { runMcpWiringOnFirstLaunch } = await import('../src/main/mcp-wiring.ts');
    const spawned = windowsPackageAppEnv('C:\\Temp\\Project', {});
    const handle = runMcpWiringOnFirstLaunch({
      isPackaged: true,
      executablePath: 'C:\\Program Files\\OpenKnowledge\\OpenKnowledge.exe',
      home: 'C:\\Users\\runner',
      platform: 'win32',
      ipcMain: {
        handle() {
          throw new Error('first-launch MCP wiring armed');
        },
        removeHandler() {},
      },
      reclaimDisableEnv: spawned.OPENKNOWLEDGE_RECLAIM_DISABLE ?? null,
      cli: { detectInstalledEditors: () => [], allEditorIds: [], editorTargets: {} },
      pathInstall: {
        computeDescriptor: () => ({
          shellDetected: false,
          rcFilesToTouch: [],
          alreadyInstalled: true,
        }),
      },
      skills: { computeDescriptors: () => [] },
      fs: { existsSync: () => false },
      logger: { info() {}, warn() {}, error() {}, event() {} },
    });
    expect(handle.armed).toBe(false);
  });

  test('spawns the packaged app at a log level that keeps the records its failure path reads back', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-win-pty-logger-home-'));
    fixtures.push(home);
    const spawned = windowsPackageAppEnv(join(home, 'project'), {
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      OPENKNOWLEDGE_LOG_LEVEL: 'error',
      HOME: home,
      USERPROFILE: home,
    });

    vi.resetModules();
    for (const [key, value] of Object.entries(spawned)) {
      if (key !== 'OK_DESKTOP_E2E_SMOKE') vi.stubEnv(key, value);
    }
    try {
      const { getRootDesktopLogger } = await import('../src/main/desktop-logger.ts');
      const logger = getRootDesktopLogger();
      const destination = logger[pino.symbols.streamSym];
      const closed = once(destination, 'close');
      destination.end();
      await closed;

      expect(
        existsSync(logsDirOf(home)),
        'the logger resolves its directory from the home this cell stubbed, so a run that did not open it there wrote its records somewhere else and settles nothing about the level',
      ).toBe(true);
      expect(
        { warn: logger.isLevelEnabled('warn'), info: logger.isLevelEnabled('info') },
        `the packaged app inherits whatever environment the runner hands the smoke, the terminal and pty-host subsystems log only at warn and info, and this one resolved to ${logger.level}, which empties the corpus the failure path reads back and leaves it reporting that the app logged nothing about the subsystem this smoke drives`,
      ).toEqual({ warn: true, info: true });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  test('stops re-arming the read window when its own deadline is spent', () => {
    const stubRoot = stubRootWithModule(CHATTY_PEER_STUB);
    const startedAt = Date.now();
    const { code, output } = runPython(
      [
        '-c',
        [
          'import importlib.util,sys',
          `spec=importlib.util.spec_from_file_location("cdp",${JSON.stringify(driverPath)})`,
          'm=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          'try:',
          '    m.evaluate_value("ws://127.0.0.1:9/devtools/page/x", "1", timeout=1.5)',
          'except Exception as error:',
          '    print(f"{type(error).__name__}: {error}")',
        ].join('\n'),
      ],
      { PYTHONPATH: stubRoot },
    );
    const elapsed = Date.now() - startedAt;
    expect(code).toBe(0);
    expect(output).toContain('ReplyPhaseTimeoutError: no CDP reply for id=1 within 1.5s');
    expect(elapsed).toBeGreaterThanOrEqual(1_400);
    expect(elapsed).toBeLessThan(20_000);
  });

  test('closes the socket instead of sending when the connect spent the deadline', () => {
    const stubRoot = stubRootWithModule(SPENT_ON_CONNECT_STUB);
    const { code, output } = runPython(
      [
        '-c',
        [
          'import importlib.util,sys',
          `spec=importlib.util.spec_from_file_location("cdp",${JSON.stringify(driverPath)})`,
          'm=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          'try:',
          '    m.evaluate_value("ws://127.0.0.1:9/devtools/page/x", "1", timeout=0.3)',
          'except Exception as error:',
          '    print(f"{type(error).__name__}: {error}")',
        ].join('\n'),
      ],
      { PYTHONPATH: stubRoot },
    );
    expect(code).toBe(0);
    expect(output).toContain(
      'ConnectPhaseTimeoutError: connect and handshake spent the whole 0.3s budget',
    );
    expect(output).toContain('CLOSED');
    expect(output).not.toContain('send ran after the deadline');
  });

  test('arms a shrinking socket window before every read', () => {
    const stubRoot = stubRootWithModule(WINDOW_RECORDING_STUB);
    const { code, output } = runPython(
      [
        '-c',
        [
          'import importlib.util,sys',
          `spec=importlib.util.spec_from_file_location("cdp",${JSON.stringify(driverPath)})`,
          'm=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          'try:',
          '    m.evaluate_value("ws://127.0.0.1:9/devtools/page/x", "1", timeout=5)',
          'except Exception as error:',
          '    print(f"{error}")',
        ].join('\n'),
      ],
      { PYTHONPATH: stubRoot },
    );
    expect(code).toBe(0);
    const windows = JSON.parse(/WINDOWS=(\[[^\]]*\])/.exec(output)?.[1] ?? '[]');
    expect(windows.length).toBe(5);
    expect(windows[0] - windows[windows.length - 1]).toBeGreaterThanOrEqual(0.1);
  });

  test.each([['9000'], ['10000']])(
    'refuses echo budget %s before it spends the discovery budget',
    (budget) => {
      const stubRoot = stubRootWith('raise OSError');
      const { code, output } = runPython([driverPath], {
        PYTHONPATH: stubRoot,
        OK_SMOKE_ECHO_DEADLINE_MS: budget,
        OK_SMOKE_CDP_LIST_URL: DEAD_CDP_LIST_URL,
      });
      expect(code).toBe(1);
      expect(output).toContain('ERROR: packaged PTY smoke misconfigured:');
      expect(output).toContain('leaves no room for the renderer');
      expect(output).not.toContain('Traceback');
      expect(output).not.toContain('no main window debug target appeared');
    },
  );

  test('accepts the smallest echo budget that leaves the renderer its margin', () => {
    const stubRoot = stubRootWith('raise OSError');
    const { code, output } = runPython(
      [
        '-c',
        [
          'import importlib.util,sys',
          `spec=importlib.util.spec_from_file_location("cdp",${JSON.stringify(driverPath)})`,
          'm=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          'print(f"RENDERER_TIMER={m.renderer_echo_timeout_ms()}")',
        ].join('\n'),
      ],
      { PYTHONPATH: stubRoot, OK_SMOKE_ECHO_DEADLINE_MS: '10001' },
    );
    expect(code).toBe(0);
    expect(output).toMatch(/RENDERER_TIMER=1(?![0-9])/);
  });

  test('hands the renderer echo timer the socket budget it must beat', () => {
    const stubRoot = stubRootWith('raise RuntimeError(f"SOCKET_TIMEOUT={timeout}")');
    const { code, output } = runPython(
      [
        '-c',
        [
          'import importlib.util,sys',
          `spec=importlib.util.spec_from_file_location("cdp",${JSON.stringify(driverPath)})`,
          'm=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          'try:',
          '    m.evaluate_pty_echo("ws://127.0.0.1:9/devtools/page/x")',
          'except Exception as error:',
          '    print(error)',
        ].join('\n'),
      ],
      { PYTHONPATH: stubRoot, OK_SMOKE_ECHO_DEADLINE_MS: String(PACKAGED_PTY_ECHO_BUDGET_MS) },
    );
    expect(code).toBe(0);
    expect(output).toMatch(
      new RegExp(`SOCKET_TIMEOUT=${(PACKAGED_PTY_ECHO_BUDGET_MS / 1000).toFixed(1)}(?![0-9])`),
    );
    expect(output).toContain(`of a ${PACKAGED_PTY_ECHO_BUDGET_MS / 1000}s budget`);
    expect(output).toContain('renderer_timer=20s');
  });

  test('reaches the app budget through a plain node import of the app module', () => {
    const output = execFileSync(
      process.execPath,
      [
        '-e',
        `import(${JSON.stringify(pathToFileURL(harnessPath).href)}).then((m) => console.log(m.packagedDiscoveryDeadlineMs()))`,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(output.trim()).toBe(String(packagedDiscoveryDeadlineMs()));
  });

  test('spends the deadline it was handed before reporting the phase it reached', () => {
    const stubRoot = stubRootWith('raise OSError');
    const { code, output } = runPython([driverPath], {
      ...brainPageEnv(),
      PYTHONPATH: stubRoot,
      OK_SMOKE_DISCOVERY_DEADLINE_MS: '1200',
      OK_SMOKE_CDP_LIST_URL: DEAD_CDP_LIST_URL,
    });
    expect(code).not.toBe(0);
    expect(output).toContain('the debug endpoint never answered');
    const elapsed = output.match(/gave up after (\d+\.\d)s of a 1s budget/);
    expect(elapsed).not.toBeNull();
    expect(Number(elapsed[1])).toBeGreaterThanOrEqual(1.2);
  });

  test('waits as long as the packaged app is allowed to keep starting its server', () => {
    expect(packagedStartupBoundMs()).toBe(SPAWN_STARTUP_DEADLINE_MS * SPAWN_WAIT_EXTENSION_FACTOR);
    expect(packagedDiscoveryDeadlineMs()).toBe(
      packagedStartupBoundMs() + PACKAGED_BOOT_ENVELOPE_MS,
    );
    expect(PACKAGED_BOOT_ENVELOPE_MS).toBeGreaterThanOrEqual(
      MEASURED_SPAWN_TO_CDP_MS + MEASURED_CDP_TO_EDITOR_MS,
    );
  });

  test('moves with the spawn deadline the packaged path enforces', () => {
    expect(packagedDiscoveryDeadlineMs(20_000) - packagedDiscoveryDeadlineMs(15_000)).toBe(
      5_000 * SPAWN_WAIT_EXTENSION_FACTOR,
    );
    expect(packagedDiscoveryDeadlineMs(15_000)).toBe(
      15_000 * SPAWN_WAIT_EXTENSION_FACTOR + PACKAGED_BOOT_ENVELOPE_MS,
    );
  });

  test('moves with the extension factor the packaged path enforces', () => {
    expect(packagedDiscoveryDeadlineMs(SPAWN_STARTUP_DEADLINE_MS, 4)).toBe(
      SPAWN_STARTUP_DEADLINE_MS * 4 + PACKAGED_BOOT_ENVELOPE_MS,
    );
    expect(
      packagedDiscoveryDeadlineMs(SPAWN_STARTUP_DEADLINE_MS, SPAWN_WAIT_EXTENSION_FACTOR + 1) -
        packagedDiscoveryDeadlineMs(),
    ).toBe(SPAWN_STARTUP_DEADLINE_MS);
  });

  test('kills the driver only after every phase budget plus a margin has run out', () => {
    expect(PACKAGED_DRIVER_TIMEOUT_MS).toBe(
      packagedDiscoveryDeadlineMs() +
        PACKAGED_PTY_ECHO_BUDGET_MS +
        PACKAGED_DISCOVERY_OVERRUN_MS +
        PACKAGED_DRIVER_MARGIN_MS,
    );
  });

  test('measures each phase from when the snippet started, not from an absolute clock', async () => {
    const result = await runPtyEchoSnippet(
      stubRenderer({ duringStart: [CONPTY_INIT, MARKER_LINE] }),
    );
    const { createdMs, firstByteMs, markerMs } = result.timings;
    for (const value of [createdMs, firstByteMs, markerMs]) {
      expect(typeof value).toBe('number');
      expect(value).toBeLessThan(RENDERER_TIMER_MS);
    }
    expect(createdMs).toBeLessThanOrEqual(firstByteMs);
    expect(firstByteMs).toBeLessThan(markerMs);
  });

  test('reports the same measurements on the line it prints when nothing echoes, and says no ending arrived', async () => {
    const pending = runPtyEchoSnippet(stubRenderer());
    await expect(pending).rejects.toThrow(
      /PTY echo timed out; output=""; timings=\{"createdMs":\d+,"firstByteMs":null,"markerMs":null\}/,
    );

    const { endings, notices } = timeoutFields((await rejectionOf(pending)).message);
    expect(
      { endings, notices },
      'an empty endings list is the datum that separates a shell that is alive and silent from every death, so it must be reported rather than omitted',
    ).toEqual({ endings: [], notices: [] });
  });

  test('subscribes to every ending channel before it creates the pty, and releases all three when it settles', async () => {
    const renderer = stubRenderer({ duringStart: [CONPTY_INIT, MARKER_LINE] });

    await runPtyEchoSnippet(renderer);

    expect(renderer.subscriptionAudit()).toEqual({
      subscribed: { data: 1, exit: 1, notice: 1 },
      subscribedAtCreate: { data: 1, exit: 1, notice: 1 },
      active: { data: 0, exit: 0, notice: 0 },
    });
  });

  test('names the preload member it could not subscribe to, instead of leaving the driver waiting on the socket', async () => {
    const renderer = stubRenderer();
    delete renderer.okDesktop.terminal.onExit;
    const STILL_PENDING = Symbol('still pending');

    const settled = await Promise.race([
      rejectionOf(runPtyEchoSnippet(renderer)),
      new Promise((resolve) => setTimeout(() => resolve(STILL_PENDING), RENDERER_TIMER_MS * 4)),
    ]);

    expect(
      settled,
      'a preload that does not expose a channel must settle the expression with its own cause; staying pending spends the whole CDP budget and prints a reply timeout carrying no cause at all',
    ).not.toBe(STILL_PENDING);
    expect(settled.message).toMatch(/onExit/);
    expect(
      {
        subscribed: renderer.subscriptionAudit().subscribed,
        active: renderer.subscriptionAudit().active,
      },
      'the channel it did subscribe to before the throw has to come back off; taking all three in one call loses the first release when the second throws, and that listener outlives the expression that installed it',
    ).toEqual({
      subscribed: { data: 1, exit: 0, notice: 0 },
      active: { data: 0, exit: 0, notice: 0 },
    });
  });

  test('names a shell that never attached on the line it prints', async () => {
    const { endings, notices } = await timedOutWith([
      { exit: { ptyId: STUB_PTY_ID, neverStarted: true } },
    ]);

    expect({ endings, notices }).toEqual({
      endings: [{ ptyId: STUB_PTY_ID, neverStarted: true, atMs: expect.any(Number) }],
      notices: [],
    });
  });

  test('names an attached shell that exited, with the code it exited on', async () => {
    const { endings } = await timedOutWith([
      CONPTY_INIT,
      { exit: { ptyId: STUB_PTY_ID, exitCode: STUB_EXIT_CODE, signal: null } },
    ]);

    expect(endings).toEqual([
      { ptyId: STUB_PTY_ID, exitCode: STUB_EXIT_CODE, signal: null, atMs: expect.any(Number) },
    ]);
  });

  test('separates a dead pty host from a shell that never attached and from a shell that exited', async () => {
    const { endings } = await timedOutWith([
      { exit: { ptyId: STUB_PTY_ID, neverStarted: true, hostExited: true } },
    ]);

    expect(endings).toEqual([
      { ptyId: STUB_PTY_ID, neverStarted: true, hostExited: true, atMs: expect.any(Number) },
    ]);
  });

  test('names a shell notice and the reason it carried', async () => {
    const { endings, notices } = await timedOutWith([
      { notice: { ptyId: STUB_PTY_ID, notice: 'support-file-degraded', reason: 'write-failed' } },
    ]);

    expect({ endings, notices }).toEqual({
      endings: [],
      notices: [
        {
          ptyId: STUB_PTY_ID,
          notice: 'support-file-degraded',
          reason: 'write-failed',
          atMs: expect.any(Number),
        },
      ],
    });
  });

  test('keeps an ending whose ptyId does not match the pty it created', async () => {
    const { endings } = await timedOutWith([
      { exit: { ptyId: OTHER_PTY_ID, exitCode: STUB_EXIT_CODE, signal: null } },
    ]);

    expect(
      endings,
      'dropping an ending is the defect under repair, so an ending for another pty is reported with its own ptyId rather than filtered away',
    ).toEqual([
      { ptyId: OTHER_PTY_ID, exitCode: STUB_EXIT_CODE, signal: null, atMs: expect.any(Number) },
    ]);
  });

  test('reports what it saw before the marker on the run that echoed, and records nothing after it settles', async () => {
    const result = await runPtyEchoSnippet(
      stubRenderer({
        duringStart: [
          { notice: { ptyId: STUB_PTY_ID, notice: 'shell-resolved', shellFamily: 'cmd' } },
          CONPTY_INIT,
          MARKER_LINE,
          { exit: { ptyId: STUB_PTY_ID, exitCode: 0, signal: null } },
        ],
      }),
    );

    expect({ endings: result.endings, notices: result.notices }).toEqual({
      endings: [],
      notices: [
        {
          ptyId: STUB_PTY_ID,
          notice: 'shell-resolved',
          shellFamily: 'cmd',
          atMs: expect.any(Number),
        },
      ],
    });
  });

  test('prints what the observer recorded beside the timings on the run that passed', () => {
    const { code, output } = runPython(
      [
        '-c',
        [
          'import importlib.util, sys, types',
          "sys.modules['websocket'] = types.ModuleType('websocket')",
          `spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(driverPath)})`,
          'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          "m.find_main_window_websocket = lambda started, deadline: 'ws://stub'",
          "m.open_picked_brain = lambda socket_url, deadline: 'brain-1'",
          'm.show_brain = lambda socket_url, brain_id, deadline: None',
          'm.evaluate_pty_echo = lambda socket_url: {',
          "    'platform': 'win32',",
          "    'timings': {'createdMs': 1, 'firstByteMs': 2, 'markerMs': 3},",
          "    'endings': [],",
          "    'notices': [{'ptyId': 'p', 'notice': 'shell-resolved', 'shellFamily': 'cmd', 'atMs': 2}],",
          '}',
          'raise SystemExit(m.main())',
        ].join('\n'),
      ],
      {
        ...brainPageEnv(),
        OK_SMOKE_EXPECT_PLATFORM: 'win32',
        OK_SMOKE_ECHO_DEADLINE_MS: String(PACKAGED_PTY_ECHO_BUDGET_MS),
      },
    );

    expect(code).toBe(0);
    expect(
      output,
      'a green run is the cheapest proof that the ending channels are live, which it can only give by printing what they delivered',
    ).toContain(
      'timings={"createdMs": 1, "firstByteMs": 2, "markerMs": 3}; endings=[]; ' +
        'notices=[{"ptyId": "p", "notice": "shell-resolved", "shellFamily": "cmd", "atMs": 2}]',
    );
  });

  test('surfaces the terminal and pty-host lines the app wrote to its own log', async () => {
    const read = await terminalSubsystemLogReader();
    const unrelated = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 30,
      subsystem: 'app',
      event: 'terminal-load-failed',
    });
    const spawnError = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 40,
      subsystem: 'terminal',
      event: 'terminal-manager-spawn-error',
      shellNeverAttached: true,
      exitCode: -1,
      elapsedMs: 42,
      killRequested: false,
    });
    const hostLine = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 40,
      subsystem: 'pty-host',
      event: 'pty-host-unexpected-message',
    });
    const eventless = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 40,
      subsystem: 'terminal',
      cli: 'claude',
      msg: 'cli-preflight: unknown cli discriminant',
    });

    const surfaced = read(LAUNCHED_AT, homeWithLogs([unrelated, spawnError, hostLine, eventless]));

    expect(surfaced).toContain(spawnError);
    expect(surfaced).toContain(hostLine);
    expect(
      surfaced,
      'the terminal subsystem names an event on most of its records but not all of them, so a reader that selects on the event name instead of the subsystem drops the warnings that carry no event and the triager loses them',
    ).toContain(eventless);
    expect(outsideTempDir(surfaced)).not.toContain('terminal-load-failed');
  });

  test('says it looked and where when the logs directory is not there', async () => {
    const read = await terminalSubsystemLogReader();
    const absent = join(tmpdir(), `ok-win-pty-home-absent-${process.pid}`);
    expect(existsSync(absent)).toBe(false);

    const surfaced = read(LAUNCHED_AT, absent);

    expect(surfaced.trim()).not.toBe('');
    expect(surfaced).toContain(logsDirOf(absent));
  });

  test('says it looked and where when the logs it found carry no terminal line', async () => {
    const read = await terminalSubsystemLogReader();
    const home = homeWithLogs([
      JSON.stringify({
        time: AFTER_LAUNCH,
        level: 30,
        subsystem: 'app',
        event: 'theme-source-set',
      }),
    ]);
    const absent = join(tmpdir(), `ok-win-pty-home-absent-${process.pid}`);

    const surfaced = read(LAUNCHED_AT, home);

    expect(surfaced.trim()).not.toBe('');
    expect(surfaced).toContain(logsDirOf(home));
    expect(outsideTempDir(surfaced)).not.toContain('theme-source-set');
    expect(
      surfaced.replaceAll(home, '<home>'),
      'a directory that holds no terminal line is a different observation from a directory that is not there, so the two cannot print the same sentence',
    ).not.toBe(read(LAUNCHED_AT, absent).replaceAll(absent, '<home>'));
  });

  test('bounds what it surfaces to the newest lines the terminal subsystem wrote', async () => {
    const read = await terminalSubsystemLogReader();
    const line = (index) =>
      JSON.stringify({
        time: AFTER_LAUNCH,
        level: 40,
        subsystem: 'terminal',
        event: 'terminal-manager-host-exited',
        index,
      });
    const written = Array.from({ length: OVERSIZED_TERMINAL_LOG_LINES }, (_, index) => line(index));

    const surfaced = read(LAUNCHED_AT, homeWithLogs(written));

    expect(surfaced).toContain(line(OVERSIZED_TERMINAL_LOG_LINES - 1));
    expect(surfaced).not.toContain(line(0));
  });

  test('skips a line it cannot parse and still surfaces the terminal lines around it', async () => {
    const read = await terminalSubsystemLogReader();
    const tornEvent = 'terminal-manager-write-interrupted';
    const before = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 40,
      subsystem: 'terminal',
      event: 'terminal-manager-spawn-error',
      shellNeverAttached: true,
    });
    const after = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 40,
      subsystem: 'pty-host',
      event: 'pty-host-exited',
      code: 1,
    });
    const complete = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 40,
      subsystem: 'terminal',
      event: tornEvent,
      elapsedMs: 42,
    });
    const torn = complete.slice(0, complete.lastIndexOf(',"elapsedMs"'));

    const surfaced = read(LAUNCHED_AT, homeWithLogs([before, torn, after]));

    expect(surfaced).toContain(before);
    expect(surfaced).toContain(after);
    expect(
      surfaced,
      'a half-written record carries no subsystem the reader can select on, and printing the fragment puts a parse artefact where the triager is looking for the lines that explain the run',
    ).not.toContain(tornEvent);
  });

  test('surfaces every log file the directory holds, oldest first', async () => {
    const read = await terminalSubsystemLogReaderOverNewestFirstListing();
    const yesterday = JSON.stringify({
      time: YESTERDAY_AFTER_LAUNCH,
      level: 40,
      subsystem: 'terminal',
      event: 'terminal-manager-host-exited',
      day: 'yesterday',
    });
    const today = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 40,
      subsystem: 'terminal',
      event: 'terminal-manager-host-exited',
      day: 'today',
    });

    const surfaced = read(LAUNCHED_AT, homeWithLogs([today], [yesterday]));

    expect(surfaced).toContain(yesterday);
    expect(surfaced).toContain(today);
    expect(
      surfaced.indexOf(yesterday),
      'the app names its log file once, for the day it started, so a run that crosses midnight leaves two of them; splicing the older day in after the newer one reads to a triager as a clock running backwards',
    ).toBeLessThan(surfaced.indexOf(today));
  });

  test('bounds the newest lines across every log file, not within each one', async () => {
    const read = await terminalSubsystemLogReaderOverNewestFirstListing();
    const line = (index) =>
      JSON.stringify({
        time: AFTER_LAUNCH,
        level: 40,
        subsystem: 'terminal',
        event: 'terminal-manager-host-exited',
        index,
      });
    const yesterday = JSON.stringify({
      time: YESTERDAY_AFTER_LAUNCH,
      level: 40,
      subsystem: 'terminal',
      event: 'terminal-manager-host-exited',
      day: 'yesterday',
    });
    const written = Array.from({ length: OVERSIZED_TERMINAL_LOG_LINES }, (_, index) => line(index));

    const surfaced = read(LAUNCHED_AT, homeWithLogs(written, [yesterday]));

    expect(surfaced).toContain(line(OVERSIZED_TERMINAL_LOG_LINES - 1));
    expect(
      surfaced,
      'a bound spent once per file keeps yesterday alive at the cost of the lines this run wrote, which is the opposite of the trade a triager reading a failed run needs',
    ).not.toContain(yesterday);
  });

  test('says what it looked at and where when the logs path cannot be listed', async () => {
    const read = await terminalSubsystemLogReader();
    const home = mkdtempSync(join(tmpdir(), 'ok-win-pty-home-'));
    fixtures.push(home);
    mkdirSync(join(home, '.openknowledge'));
    const notADirectory = logsDirOf(home);
    writeFileSync(notADirectory, 'a path that exists, is readable, and is not a directory\n');
    expect(
      existsSync(notADirectory),
      'the path has to exist, or the reader answers from its absence branch and this cell never reaches the listing it is here to drive',
    ).toBe(true);

    const surfaced = read(LAUNCHED_AT, home);

    expect(surfaced.trim()).not.toBe('');
    expect(
      surfaced,
      'the reader runs inside the supervisor catch that is about to print why the driver failed, so a filesystem error let loose here replaces that diagnostic with its own',
    ).toContain(notADirectory);
  });

  test('surfaces the terminal records in the logs it can read when another log cannot be read', async () => {
    const read = await terminalSubsystemLogReader();
    const record = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 40,
      subsystem: 'terminal',
      event: 'terminal-manager-spawn-error',
      shellNeverAttached: true,
    });
    const home = homeWithLogs([record]);
    mkdirSync(join(logsDirOf(home), UNREADABLE_LOG));

    const surfaced = read(LAUNCHED_AT, home);

    expect(surfaced).toContain(record);
    expect(
      surfaced,
      'a log the reader could not open may hold the record that explains the run, so the triager has to be told which one is missing',
    ).toContain(UNREADABLE_LOG);
  });

  test('names the log it could not read when the logs it could read carry no terminal record', async () => {
    const read = await terminalSubsystemLogReader();
    const home = homeWithLogs([
      JSON.stringify({
        time: AFTER_LAUNCH,
        level: 30,
        subsystem: 'app',
        event: 'theme-source-set',
      }),
    ]);
    mkdirSync(join(logsDirOf(home), UNREADABLE_LOG));

    const surfaced = read(LAUNCHED_AT, home);

    expect(
      surfaced,
      'with nothing found in the logs it could read, the log it could not open is the only place the record that explains the run can still be, so leaving it unnamed reads as a terminal subsystem that stayed quiet',
    ).toContain(UNREADABLE_LOG);
  });

  test('prints the terminal records this launch wrote, and none from before it, when the driver fails', async () => {
    const earlierSession = JSON.stringify({
      time: BEFORE_LAUNCH,
      level: 40,
      subsystem: 'terminal',
      event: 'terminal-manager-spawn-error',
      shellNeverAttached: true,
    });
    const thisLaunch = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 40,
      subsystem: 'pty-host',
      event: 'pty-host-exited',
      code: 1,
    });
    const home = homeWithLogs([earlierSession, thisLaunch]);
    const packageDir = join(home, 'win-unpacked');
    mkdirSync(packageDir);
    writeFileSync(join(packageDir, 'OpenKnowledge.exe'), 'fixture');
    vi.resetModules();
    vi.doMock('node:child_process', async (importOriginal) => ({
      ...(await importOriginal()),
      spawn: () => ({ pid: undefined }),
      spawnSync: () => ({
        error: Object.assign(new Error('fixture python ENOENT'), { code: 'ENOENT' }),
      }),
    }));
    const { runWindowsPackageTerminalSmoke: run } = await import(
      './smoke-windows-terminal-package.mjs'
    );

    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(LAUNCHED_AT);
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        run({
          packageDir,
          diagnosticsDir: join(home, 'evidence'),
          platform: 'win32',
          env: process.env,
          python: join(home, 'no-python-here'),
        }),
      ).rejects.toThrow(/could not run packaged PTY CDP driver/);
      const stderr = printed.mock.calls.map((call) => call.join(' ')).join('\n');

      expect(stderr).toContain(thisLaunch);
      expect(
        stderr,
        'the app shares one log file per day across every session on the host, so a record from before this launch printed beside its own reads to a triager as something this run did',
      ).not.toContain(earlierSession);
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
      printed.mockRestore();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  test('reads the logs the app writes beneath the home directory when it is called without one', async () => {
    const read = await terminalSubsystemLogReader();
    const hostLine = JSON.stringify({
      time: AFTER_LAUNCH,
      level: 40,
      subsystem: 'pty-host',
      event: 'pty-host-exited',
      code: 1,
    });
    const fakeHome = homeWithLogs([hostLine]);

    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('USERPROFILE', fakeHome);
    try {
      expect(
        homedir(),
        'the home directory has to resolve to the fixture before the reader is called, or calling it without one reads whatever this machine has in its own ~/.openknowledge/logs',
      ).toBe(fakeHome);

      expect(read(LAUNCHED_AT)).toContain(hostLine);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('names every phase budget in seconds when the kill fires', () => {
    expect(describeDriverTimeoutBudget()).toBe(
      'the packaged PTY CDP driver outlived its 168s budget ' +
        '(130s discovery + 30s echo + 3s overrun + 5s margin), ' +
        'so one phase overran and was killed before it could report itself',
    );
  });
});

test.each([false, true])(
  'keeps the real renderer echo result while phase tracing is %s',
  async (enabled) => {
    const window = stubRenderer();
    let deliver;
    const subscribe = window.okDesktop.terminal.onData;
    window.okDesktop.terminal.onData = (listener) => {
      deliver = listener;
      return subscribe(listener);
    };
    window.okDesktop.terminal.start = async () => {
      deliver({ ptyId: STUB_PTY_ID, data: MARKER_LINE });
      return { ok: true };
    };
    const result = await runPtyEchoSnippet(window, enabled);
    expect(result.output).toBe(MARKER_LINE);
    expect(result.platform).toBe('win32');
    expect(window.subscriptionAudit().active).toEqual({ data: 0, exit: 0, notice: 0 });
    if (!enabled) expect(Object.hasOwn(window, '__okPtyPhaseTrace')).toBe(false);
    else {
      const pairs = window.__okPtyPhaseTrace.map(({ phase, edge }) => `${phase}:${edge}`);
      for (const phase of ['evaluation', 'create', 'start', 'cleanup']) {
        expect(pairs).toContain(`${phase}:begin`);
        expect(pairs).toContain(`${phase}:end`);
      }
      expect(pairs).toContain('first-data:point');
      expect(pairs).toContain('renderer-data-received:point');
      expect(window.__okPtyPhaseTrace.find((record) => record.phase === 'start')).toMatchObject({
        ptyId: STUB_PTY_ID,
      });
    }
  },
);

test('records renderer receipt of output for another session in the same window before the session filter drops it', async () => {
  const window = stubRenderer();
  let deliver;
  const subscribe = window.okDesktop.terminal.onData;
  window.okDesktop.terminal.onData = (listener) => {
    deliver = listener;
    return subscribe(listener);
  };
  window.okDesktop.terminal.start = async () => {
    deliver({ ptyId: OTHER_PTY_ID, data: 'other session$ ' });
    deliver({ ptyId: STUB_PTY_ID, data: MARKER_LINE });
    return { ok: true };
  };

  const result = await runPtyEchoSnippet(window, true);

  expect(result.output).toBe(MARKER_LINE);
  const phasesFor = (ptyId) =>
    window.__okPtyPhaseTrace
      .filter((record) => record.ptyId === ptyId)
      .map(({ phase, edge }) => `${phase}:${edge}`);
  expect(phasesFor(OTHER_PTY_ID)).toEqual(['renderer-data-received:point']);
  expect(phasesFor(STUB_PTY_ID)).toEqual(
    expect.arrayContaining(['renderer-data-received:point', 'first-data:point']),
  );
});

test('does not refresh the echo budget to collect a renderer trace or replace its failure', () => {
  const result = runPython(
    [
      '-c',
      [
        'import importlib.util, sys, types',
        'sys.stderr = sys.stdout',
        "sys.modules['websocket'] = types.ModuleType('websocket')",
        `spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(driverPath)})`,
        'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
        'clock = iter([0, 31, 31])',
        'm.time.monotonic = lambda: next(clock)',
        'calls = []',
        'def evaluate(*args, **kwargs):',
        '    calls.append(args)',
        "    raise RuntimeError('original echo failure')",
        'm.evaluate_value = evaluate',
        'try:',
        "    m.evaluate_pty_echo('ws://stub')",
        'except RuntimeError as error:',
        "    print('ORIGINAL=' + str(error.__cause__))",
        "print('CALLS=' + str(len(calls)))",
      ].join('\n'),
    ],
    { OK_PTY_PHASE_TRACE: '1', OK_SMOKE_ECHO_DEADLINE_MS: '30000' },
  );
  expect(result.code).toBe(0);
  expect(result.output).toContain('CALLS=1');
  expect(result.output).toContain('ORIGINAL=original echo failure');
  expect(result.output).toContain(
    '{"event": "pty-phase-trace-unavailable", "errorType": "TimeoutError"',
  );
});

test.each([
  {
    traceRead: 'answers',
    replies: (echo, trace) => [echo, trace],
    survivors: (trace) => trace,
    rendererSpans: ['cleanup', 'create', 'evaluation', 'start'],
    unavailable: false,
  },
  {
    traceRead: 'fails',
    replies: (echo) => [echo],
    survivors: () => [],
    rendererSpans: [],
    unavailable: true,
  },
])(
  'retains the renderer phase records the driver prints when its trace read $traceRead',
  async ({ replies, survivors, rendererSpans, unavailable }) => {
    const window = stubRenderer();
    let deliver;
    const subscribe = window.okDesktop.terminal.onData;
    window.okDesktop.terminal.onData = (listener) => {
      deliver = listener;
      return subscribe(listener);
    };
    window.okDesktop.terminal.start = async () => {
      deliver({ ptyId: STUB_PTY_ID, data: MARKER_LINE });
      return { ok: true };
    };
    const echo = await runPtyEchoSnippet(window, true);
    const trace = window.__okPtyPhaseTrace;
    expect(trace.length).toBeGreaterThan(0);

    const driver = spawnSync(
      pythonBin,
      [
        '-c',
        [
          'import importlib.util, json, sys, types',
          "sys.modules['websocket'] = types.ModuleType('websocket')",
          `spec = importlib.util.spec_from_file_location('d', ${JSON.stringify(driverPath)})`,
          'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          'replies = json.load(sys.stdin)',
          'm.time.monotonic = lambda: 0.0',
          "m.find_main_window_websocket = lambda started, deadline: 'ws://stub'",
          "m.open_picked_brain = lambda socket_url, deadline: 'brain-1'",
          'm.show_brain = lambda socket_url, brain_id, deadline: None',
          'def evaluate(socket_url, expression, timeout=5):',
          '    if not replies:',
          "        raise RuntimeError('the renderer trace read failed')",
          '    return replies.pop(0)',
          'm.evaluate_value = evaluate',
          'raise SystemExit(m.main())',
        ].join('\n'),
      ],
      {
        encoding: 'utf8',
        env: windowsPtyDriverEnv({ ...process.env, PYTHONDONTWRITEBYTECODE: '1' }),
        input: JSON.stringify(replies(echo, trace)),
      },
    );
    expect(driver.error).toBeUndefined();
    expect(driver.status, driver.stderr).toBe(0);

    const root = mkdtempSync(join(tmpdir(), 'ok-renderer-envelope-'));
    fixtures.push(root);
    const logDir = join(root, 'logs');
    const logPath = join(root, 'stdio.log');
    mkdirSync(logDir);
    writeFileSync(logPath, '');
    const destination = preservePtyEvidence({
      diagnosticsDir: join(root, 'retained'),
      logPath,
      logDir,
      userDataDir: join(root, 'profile'),
      launchedAt: 0,
      appPid: process.pid,
      driver,
    });
    const retained = readPtyPhaseRecords(
      readFileSync(join(destination, 'phase-trace.jsonl'), 'utf8'),
    );
    const summary = JSON.parse(readFileSync(join(destination, 'phase-summary.json'), 'utf8'));
    const manifest = JSON.parse(readFileSync(join(destination, 'manifest.json'), 'utf8'));

    expect(retained.filter((record) => record.producer === 'renderer')).toEqual(survivors(trace));
    expect(
      summary.completed
        .filter((span) => span.producer === 'renderer')
        .map((span) => span.phase)
        .sort(),
    ).toEqual(rendererSpans);
    expect(summary.missingProducers.includes('renderer')).toBe(unavailable);
    expect(manifest.rendererCollectionUnavailable).toBe(unavailable);
  },
);

const APP_PID = 4242;
const SERVER_PID = 4343;
const SERVER_STARTED_AT = '2026-11-16T12:00:00.000Z';
const SERVER_START_MS = Date.parse(SERVER_STARTED_AT);

function heldApp({ exitsWhenEnded }) {
  const app = Object.assign(new EventEmitter(), {
    pid: APP_PID,
    exitCode: null,
    signalCode: null,
  });
  const endedTrees = [];
  const endAppTree = (pid) => {
    endedTrees.push(pid);
    if (exitsWhenEnded) {
      setImmediate(() => {
        app.exitCode = 1;
        app.emit('exit', 1, null);
      });
    }
    return { status: 0 };
  };
  return { app, endAppTree, endedTrees };
}

function seedBrainDir({ recordsServer }) {
  const brainDir = mkdtempSync(join(tmpdir(), 'ok-win-pty-teardown-'));
  fixtures.push(brainDir);
  const lockPath = join(brainDir, '.openknowledge', 'local', 'server.lock');
  if (recordsServer) {
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: SERVER_PID,
        hostname: hostname(),
        port: 4100,
        startedAt: SERVER_STARTED_AT,
        worktreeRoot: brainDir,
        processStart: { startedAtMs: SERVER_START_MS },
        host: 'app',
        parentPid: APP_PID,
        channel: 'cloud',
      }),
    );
  }
  return { projectDir: brainDir, lockPath };
}

function serverProcess({ running }) {
  const server = { running };
  const judge = {
    platform: process.platform,
    isAlive: (pid) => pid === SERVER_PID && server.running,
    readProcessStart: (pid) =>
      pid === SERVER_PID && server.running
        ? { startedAtMs: SERVER_START_MS, clock: 'creation' }
        : null,
  };
  return { server, judge };
}

function stopRequestThat({ stopsServer, server, refused = false }) {
  const asked = [];
  const stopBrain = async (lockPath, announce = () => {}) => {
    const request = `POST /v1/local/server/retire to the brain server ${lockPath} records`;
    announce(request);
    asked.push(lockPath);
    if (stopsServer) server.running = false;
    return {
      request,
      outcome: refused
        ? { kind: 'refused', reason: 'rejected', message: 'The brain server refused to stop.' }
        : { kind: 'timeout' },
    };
  };
  return { stopBrain, asked };
}

function eventsOnly() {
  return { now: () => 0, sleep: () => new Promise(() => {}) };
}

function virtualTime() {
  const clock = {
    elapsed: 0,
    now: () => clock.elapsed,
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        setImmediate(() => {
          if (signal?.aborted) return;
          clock.elapsed += ms;
          resolve();
        });
      }),
  };
  return clock;
}

describe('the packaged brain lock the teardown reads', () => {
  test("reads the packaged Cloud app's lock under the Cloud home, not in the brain folder", () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-win-pty-lock-'));
    fixtures.push(root);
    const home = join(root, 'home');
    const brainDir = join(root, 'project');
    mkdirSync(home);
    mkdirSync(brainDir);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', undefined);
    try {
      const cloudLock = packagedBrainLockPath(brainDir, 'C:\\apps\\OpenKnowledge Cloud.exe');
      expect(cloudLock.startsWith(join(home, '.openknowledge-cloud'))).toBe(true);
      expect(cloudLock.startsWith(brainDir)).toBe(false);
      expect(cloudLock.endsWith(join('.openknowledge', 'local', 'server.lock'))).toBe(true);
      expect(packagedBrainLockPath(brainDir, 'C:\\apps\\OpenKnowledge.exe')).toBe(
        join(brainDir, '.openknowledge', 'local', 'server.lock'),
      );
      expect(process.env.OPENKNOWLEDGE_CHANNEL).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('packaged Windows terminal smoke teardown', () => {
  test("names the brain server's stop request in the log before it sends it, so a request that hangs is named by the step's log", async () => {
    const { app, endAppTree } = heldApp({ exitsWhenEnded: true });
    const { lockPath } = seedBrainDir({ recordsServer: true });
    const { server, judge } = serverProcess({ running: true });
    const events = [];

    await endWhatTheSmokeStarted({
      app,
      lockPath,
      endAppTree,
      judge,
      clock: eventsOnly(),
      stopBrain: async (path, announce) => {
        announce(`POST /v1/local/server/retire to the brain server ${path} records`);
        events.push('the stop ran');
        server.running = false;
        return { request: 'POST /v1/local/server/retire', outcome: { kind: 'timeout' } };
      },
      log: (line) => events.push(line),
    });

    const named = events.findIndex((event) =>
      event.startsWith(
        `Packaged PTY teardown: asking the brain server to stop: POST /v1/local/server/retire to the brain server ${lockPath} records`,
      ),
    );
    expect(named, events.join('\n')).toBeGreaterThan(-1);
    expect(named).toBeLessThan(events.indexOf('the stop ran'));
  });

  test("still ends the app's process tree when the failed run's own diagnostics throw", async () => {
    const packageDir = mkdtempSync(join(tmpdir(), 'ok-win-pty-diagnostics-'));
    fixtures.push(packageDir);
    writeFileSync(join(packageDir, 'OpenKnowledge.exe'), 'fixture');
    const diagnosticsDir = mkdtempSync(join(tmpdir(), 'ok-win-pty-diagnostics-out-'));
    fixtures.push(diagnosticsDir);
    const { app, endAppTree, endedTrees } = heldApp({ exitsWhenEnded: true });
    const warned = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((line) => warned.push(String(line)));
    try {
      await expect(
        runWindowsPackageTerminalSmoke({
          packageDir,
          diagnosticsDir,
          platform: 'win32',
          env: {},
          launch: {
            spawnApp: () => app,
            runDriver: () => ({ status: 1, signal: null, stdout: '', stderr: '' }),
          },
          diagnostics: {
            printAppLog: () => {
              throw new Error('the app log could not be read');
            },
            printTerminalLog: () => {
              throw new Error('the terminal log could not be read');
            },
          },
          teardown: { endAppTree, clock: eventsOnly(), log: () => {} },
        }),
      ).rejects.toThrow('packaged PTY CDP driver exited 1');
    } finally {
      warn.mockRestore();
    }

    expect(endedTrees).toEqual([APP_PID]);
    expect(warned.join('\n')).toContain('the app log could not be read');
    expect(warned.join('\n')).toContain('the terminal log could not be read');
  });

  test("records that a brain server outlived the app's process tree, then asks it to stop and waits for it to exit before reporting success", async () => {
    const { app, endAppTree, endedTrees } = heldApp({ exitsWhenEnded: true });
    const { lockPath } = seedBrainDir({ recordsServer: true });
    const { server, judge } = serverProcess({ running: true });
    const { stopBrain, asked } = stopRequestThat({ stopsServer: true, server });
    const lines = [];

    const problems = await endWhatTheSmokeStarted({
      app,
      lockPath,
      endAppTree,
      stopBrain,
      judge,
      clock: eventsOnly(),
      log: (line) => lines.push(line),
    });

    expect(problems).toEqual([]);
    expect(endedTrees).toEqual([APP_PID]);
    expect(asked).toEqual([lockPath]);
    const probe = lines.findIndex((line) => line.startsWith('Packaged PTY teardown probe:'));
    const exited = lines.findIndex((line) => line.includes(`the app (pid ${APP_PID}) exited`));
    const stopped = lines.findIndex((line) => line.includes('asking the brain server to stop'));
    const ended = lines.findIndex((line) => line.includes('after its stop request'));
    expect(
      [exited, probe, stopped, ended].every((at) => at !== -1),
      lines.join('\n'),
    ).toBe(true);
    expect(
      exited < probe && probe < stopped && stopped < ended,
      `the teardown must end the tree and see the app exit, then probe the lock, then stop the brain, then see it gone: ${lines.join('\n')}`,
    ).toBe(true);
    expect(lines[probe]).toContain(
      `pid ${SERVER_PID}, started ${SERVER_STARTED_AT}) is still running`,
    );
    expect(lines[probe]).toContain(JSON.stringify({ startedAtMs: SERVER_START_MS }));
    expect(lines[probe]).toContain(`"parentPid":${APP_PID}`);
    expect(lines[ended]).toContain('is no longer running');
  });

  test("records that the brain server ended with the app's process tree and asks no stop", async () => {
    const { app, endAppTree } = heldApp({ exitsWhenEnded: true });
    const { lockPath } = seedBrainDir({ recordsServer: true });
    const { judge } = serverProcess({ running: false });
    const { stopBrain, asked } = stopRequestThat({ stopsServer: false });
    const lines = [];

    const problems = await endWhatTheSmokeStarted({
      app,
      lockPath,
      endAppTree,
      stopBrain,
      judge,
      clock: eventsOnly(),
      log: (line) => lines.push(line),
    });

    expect(problems).toEqual([]);
    expect(asked).toEqual([]);
    expect(lines.find((line) => line.startsWith('Packaged PTY teardown probe:'))).toContain(
      `pid ${SERVER_PID}, started ${SERVER_STARTED_AT}) is no longer running`,
    );
  });

  test('records a fixture whose brain never wrote a server lock and asks no stop', async () => {
    const { app, endAppTree } = heldApp({ exitsWhenEnded: true });
    const { lockPath } = seedBrainDir({ recordsServer: false });
    const { judge } = serverProcess({ running: false });
    const { stopBrain, asked } = stopRequestThat({ stopsServer: false });
    const lines = [];

    const problems = await endWhatTheSmokeStarted({
      app,
      lockPath,
      endAppTree,
      stopBrain,
      judge,
      clock: eventsOnly(),
      log: (line) => lines.push(line),
    });

    expect(problems).toEqual([]);
    expect(asked).toEqual([]);
    expect(lines.find((line) => line.startsWith('Packaged PTY teardown probe:'))).toContain(
      `no server.lock at ${lockPath}`,
    );
  });

  test('fails naming the brain server when it is still running a full exit wait after its stop request', async () => {
    const { app, endAppTree } = heldApp({ exitsWhenEnded: true });
    const { lockPath } = seedBrainDir({ recordsServer: true });
    const { server, judge } = serverProcess({ running: true });
    const { stopBrain, asked } = stopRequestThat({ stopsServer: false, server });
    const clock = virtualTime();

    const problems = await endWhatTheSmokeStarted({
      app,
      lockPath,
      endAppTree,
      stopBrain,
      judge,
      clock,
      log: () => {},
    });

    expect(asked).toEqual([lockPath]);
    expect(
      clock.elapsed,
      "the red must come from the product's own retire allowance running out, not from a single look straight after the stop",
    ).toBeGreaterThanOrEqual(STOP_RETIRE_WAIT_MS);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(
      `pid ${SERVER_PID}, started ${SERVER_STARTED_AT}) is still running`,
    );
    expect(problems[0]).toContain(`${STOP_RETIRE_WAIT_MS / 1000}s after its stop request`);
  });

  test('fails naming the app when it has not exited within the exit wait after its process tree was ended', async () => {
    const { app, endAppTree } = heldApp({ exitsWhenEnded: false });
    const { lockPath } = seedBrainDir({ recordsServer: false });
    const { judge } = serverProcess({ running: false });
    const { stopBrain } = stopRequestThat({ stopsServer: false });
    const clock = virtualTime();

    const problems = await endWhatTheSmokeStarted({
      app,
      lockPath,
      endAppTree,
      stopBrain,
      judge,
      clock,
      log: () => {},
    });

    expect(clock.elapsed).toBe(TEARDOWN_EXIT_WAIT_MS);
    expect(problems).toEqual([
      `the packaged app (pid ${APP_PID}) had not exited ${TEARDOWN_EXIT_WAIT_MS / 1000}s after its process tree was ended`,
    ]);
  });

  test('fails when the brain server refuses its stop request, even though it then exited', async () => {
    const { app, endAppTree } = heldApp({ exitsWhenEnded: true });
    const { lockPath } = seedBrainDir({ recordsServer: true });
    const { server, judge } = serverProcess({ running: true });
    const { stopBrain } = stopRequestThat({ stopsServer: true, server, refused: true });

    const problems = await endWhatTheSmokeStarted({
      app,
      lockPath,
      endAppTree,
      stopBrain,
      judge,
      clock: eventsOnly(),
      log: () => {},
    });

    expect(problems).toEqual([`the brain server ${lockPath} records refused its stop request`]);
  });

  test('fails naming the missing secret when no stop request could be sent, and claims no request in its problems', async () => {
    const { app, endAppTree } = heldApp({ exitsWhenEnded: true });
    const { lockPath } = seedBrainDir({ recordsServer: true });
    const { judge } = serverProcess({ running: true });
    const clock = virtualTime();

    const problems = await endWhatTheSmokeStarted({
      app,
      lockPath,
      endAppTree,
      stopBrain: retireBrain,
      judge,
      clock,
      log: () => {},
    });

    expect(problems).toEqual([
      `the teardown sent no stop request to the brain server ${lockPath} records, since there is no ${join(dirname(lockPath), 'retire.secret')}, and left it running`,
    ]);
  });

  test("logs the brain server's own shutdown receipt once it has ended, with every phase error it records", async () => {
    const { app, endAppTree } = heldApp({ exitsWhenEnded: true });
    const { lockPath } = seedBrainDir({ recordsServer: true });
    const { server, judge } = serverProcess({ running: true });
    const { stopBrain } = stopRequestThat({ stopsServer: true, server });
    await writeShutdownReceipt(dirname(lockPath), {
      phaseErrors: ['projection settle timed out', 'history close failed'],
    });
    const lines = [];

    const problems = await endWhatTheSmokeStarted({
      app,
      lockPath,
      endAppTree,
      stopBrain,
      judge,
      clock: eventsOnly(),
      log: (line) => lines.push(line),
    });

    expect(problems).toEqual([]);
    const receipt = lines.find((line) => line.includes('shutdown receipt'));
    expect(receipt, lines.join('\n')).toContain('unclean');
    expect(receipt).toContain('projection settle timed out');
    expect(receipt).toContain('history close failed');
  });

  test('fails naming the lock when it cannot be read, since no stop request can be addressed', async () => {
    const { app, endAppTree } = heldApp({ exitsWhenEnded: true });
    const { lockPath } = seedBrainDir({ recordsServer: false });
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, '{"pid":');
    const { judge } = serverProcess({ running: false });
    const { stopBrain, asked } = stopRequestThat({ stopsServer: false });

    const problems = await endWhatTheSmokeStarted({
      app,
      lockPath,
      endAppTree,
      stopBrain,
      judge,
      clock: eventsOnly(),
      log: () => {},
    });

    expect(asked).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`the server.lock at ${lockPath} could not be read`);
  });

  test('sends the stop request to the address the lock records, with the secret kept beside the lock', async () => {
    const { lockPath } = seedBrainDir({ recordsServer: false });
    const seen = [];
    const server = createServer((request, response) => {
      seen.push({
        method: request.method,
        url: request.url,
        secret: request.headers[INSTANCE_SECRET_HEADER.toLowerCase()],
      });
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"accepted":true}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: SERVER_PID, port, startedAt: SERVER_STARTED_AT }),
      );
      writeFileSync(join(dirname(lockPath), 'retire.secret'), 'fixture-secret\n');
      const announced = [];

      const stop = await retireBrain(lockPath, (request) => announced.push(request));

      expect(stop.outcome).toEqual({ kind: 'timeout', targetPid: SERVER_PID });
      expect(seen).toEqual([
        { method: 'POST', url: '/v1/local/server/retire', secret: 'fixture-secret' },
      ]);
      expect(announced).toEqual([
        `POST /v1/local/server/retire to the brain server ${lockPath} records`,
      ]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('removes the fixture, and names the fixture and the reason when it cannot be removed', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-win-pty-fixture-'));
    fixtures.push(root);
    writeFileSync(join(root, 'openknowledge.log'), 'app output');

    expect(removeSmokeFixture(root)).toBeNull();
    expect(existsSync(root)).toBe(false);

    const held = mkdtempSync(join(tmpdir(), 'ok-win-pty-fixture-held-'));
    fixtures.push(held);
    const refusal = Object.assign(new Error(`EPERM: operation not permitted, rmdir '${held}'`), {
      code: 'EPERM',
    });
    expect(
      removeSmokeFixture(held, () => {
        throw refusal;
      }),
    ).toBe(
      `could not remove the packaged PTY smoke fixture ${held} after its teardown: ${refusal.message}`,
    );
  });

  test('fails the run with both the driver failure and the teardown failure when the app outlives the exit wait', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-win-pty-teardown-run-'));
    fixtures.push(home);
    const packageDir = join(home, 'win-unpacked');
    mkdirSync(packageDir);
    writeFileSync(join(packageDir, 'OpenKnowledge.exe'), 'fixture');
    let profile;
    vi.resetModules();
    vi.doMock('node:child_process', async (importOriginal) => ({
      ...(await importOriginal()),
      spawn: (_file, args) => {
        profile = args
          .find((arg) => arg.startsWith('--user-data-dir='))
          .slice('--user-data-dir='.length);
        return Object.assign(new EventEmitter(), {
          pid: APP_PID,
          exitCode: null,
          signalCode: null,
        });
      },
      spawnSync: (file) =>
        file === 'taskkill'
          ? { status: 0 }
          : { error: Object.assign(new Error('fixture python ENOENT'), { code: 'ENOENT' }) },
    }));
    const { runWindowsPackageTerminalSmoke: run } = await import(
      './smoke-windows-terminal-package.mjs'
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const clock = virtualTime();
    try {
      const rejection = await run({
        packageDir,
        diagnosticsDir: join(home, 'evidence'),
        platform: 'win32',
        env: process.env,
        python: join(home, 'no-python-here'),
        teardown: { clock, log: () => {} },
      }).then(
        () => {
          throw new Error('the run passed although its app never exited');
        },
        (reason) => reason,
      );

      expect(rejection.message).toContain('could not run packaged PTY CDP driver');
      expect(rejection.message).toContain(
        `the packaged app (pid ${APP_PID}) had not exited ${TEARDOWN_EXIT_WAIT_MS / 1000}s after its process tree was ended`,
      );
      expect(
        existsSync(dirname(profile)),
        'the fixture is still removed after a red teardown',
      ).toBe(false);
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
});
