import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  LOCAL_DEVICE_SETTINGS_PATH,
  LOCAL_DEVICE_START_AT_LOGIN_PATH,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LocalEndpointEventSchema,
} from '@inkeep/openknowledge-core/local-api';
import {
  type ControlClient,
  connectControlSocket,
  HOLD_REQUEST,
  ICON_CLOSE_ASK,
  LOCAL_ENDPOINT_REQUEST,
  LOCAL_HOST_SANDBOX_MARKER,
  LocalEndpointReplySchema,
  type LocalEndpointValue,
  OK_TEST_STATE_ROOT_ENV,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import type WebSocket from 'ws';
import { EXIT } from '../../brain/generator/exit-codes.ts';
import { runBrainCli } from '../../brain-cli.ts';
import { PACKAGE_VERSION } from '../../constants.ts';
import {
  openPageSession,
  openPageSocket,
  type PageSession,
} from '../endpoint/page-stand-in.test-helper.ts';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  holdStopBeforeExit,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import { TEST_STOP_HOLD_ENV } from './holds.ts';
import { TEST_ICON_PROGRAM_ENV } from './launch.ts';
import { LOGIN_PROGRAM_WAIT_MS, TEST_LOGIN_ITEM_TOOL_ENV } from './start-at-login.ts';

const SEEN_WITHIN = { timeout: 20_000, interval: 50 };

type SystemOutcome = 'registered' | 'needs_approval' | 'not_registered' | 'refuse';

interface ToolPlan {
  readonly system: 'registered' | 'needs_approval' | 'not_registered' | 'unknown';
  readonly register: SystemOutcome;
  readonly unregister: SystemOutcome;
  readonly held?: boolean | 'status' | 'register' | 'unregister';
  readonly unanswered?: readonly ('status' | 'register' | 'unregister')[];
}

let hostHome: HostHome;
let hosts: HostProcess[];
let clients: ControlClient[];
let sessions: PageSession[];
let sockets: WebSocket[];

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  onTestFinished(() => vi.unstubAllEnvs());
  hostHome = createHostHome();
  writeFileSync(join(hostHome.home, LOCAL_HOST_SANDBOX_MARKER), '');
  writeFileSync(
    tool(),
    `import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
const [command] = process.argv.slice(2);
appendFileSync(${JSON.stringify(pidsFile())}, \`\${command} \${process.pid}\\n\`);
appendFileSync(${JSON.stringify(order())}, \`\${command}\\n\`);
const gate = ${JSON.stringify(gateFile())};
const held = () => {
  const holding = JSON.parse(readFileSync(${JSON.stringify(planFile())}, 'utf8')).held;
  return (holding === true || holding === command) && !existsSync(gate);
};
if (held()) {
  await new Promise((released) => {
    const bound = setTimeout(() => process.exit(2), ${LOGIN_PROGRAM_WAIT_MS});
    const watcher = watch(${JSON.stringify(hostHome.home)}, () => {
      if (held()) return;
      clearTimeout(bound);
      watcher.close();
      released();
    });
    if (!held()) {
      clearTimeout(bound);
      watcher.close();
      released();
    }
  });
}
const plan = JSON.parse(readFileSync(${JSON.stringify(planFile())}, 'utf8'));
const say = (satisfied) => {
  appendFileSync(${JSON.stringify(order())}, \`\${command} answered\\n\`);
  process.stdout.write(\`\${JSON.stringify(satisfied ? { system: plan.system } : { error: { code: 1, description: 'macOS did not make the change', domain: 'SMAppServiceErrorDomain' }, system: plan.system })}\\n\`);
  process.exit(satisfied ? 0 : 1);
};
const unanswered = (plan.unanswered ?? []).includes(command);
if (command === 'status') {
  if (unanswered) process.exit(2);
  say(true);
}
const outcome = command === 'register' ? plan.register : plan.unregister;
if (outcome === 'refuse') say(false);
plan.system = outcome;
writeFileSync(${JSON.stringify(planFile())}, JSON.stringify(plan));
if (unanswered) process.exit(2);
say(true);
`,
  );
  writeFileSync(iconProgram(), '');
  plan({ system: 'not_registered', register: 'registered', unregister: 'not_registered' });
  hosts = [];
  clients = [];
  sessions = [];
  sockets = [];
});

afterEach(async () => {
  writeFileSync(gateFile(), '');
  for (const socket of sockets) socket.terminate();
  await Promise.all(sessions.map((session) => session.close()));
  for (const client of clients) client.close();
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  await stopHostAndServers(hostHome.paths);
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

const tool = () => join(hostHome.home, 'login-item-stand-in.mjs');
const planFile = () => join(hostHome.home, 'login-item-plan.json');
const order = () => join(hostHome.home, 'order');
const gateFile = () => join(hostHome.home, 'login-item-gate');
const pidsFile = () => join(hostHome.home, 'login-item-pids');
const iconProgram = () => join(hostHome.home, 'icon-program.mjs');
const plan = (next: ToolPlan) => writeFileSync(planFile(), JSON.stringify(next));
const holdLoginProgram = (command: ToolPlan['held'] = true) =>
  writeFileSync(
    planFile(),
    JSON.stringify({
      ...(JSON.parse(readFileSync(planFile(), 'utf8')) as ToolPlan),
      held: command,
    }),
  );
const releaseLoginProgram = () => writeFileSync(gateFile(), '');
const systemNow = () => (JSON.parse(readFileSync(planFile(), 'utf8')) as ToolPlan).system;
const recorded = () =>
  existsSync(order()) ? readFileSync(order(), 'utf8').split('\n').filter(Boolean) : [];
const steps = () => recorded().filter((line) => !line.endsWith(' answered'));
const hostRecords = () =>
  readFileSync(hostHome.paths.logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
const outcomesFor = (chosen: string) =>
  hostRecords()
    .filter(
      (record) =>
        record.event === 'background-host.start-at-login.changed' && record.chosen === chosen,
    )
    .map((record) => record.outcome);
const programPid = (command: string) => {
  const line = readFileSync(pidsFile(), 'utf8')
    .split('\n')
    .filter((entry) => entry.startsWith(`${command} `))
    .at(-1);
  if (line === undefined) throw new Error(`no ${command} program was started`);
  return Number(line.slice(command.length + 1));
};
const programRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const launcherFile = () =>
  join(hostHome.home, '.openknowledge-cloud', 'background', 'start-at-login.json');
const settingsPath = () => thisComputersSettingsFile(hostHome.paths).path;
const settingsReadsArmed = () => join(hostHome.home, 'settings-reads-armed');
const settingsReadGate = () => join(hostHome.home, 'settings-read-gate');
const hookSeen = () => join(hostHome.home, 'hook-seen');
const seenByHook = () => (existsSync(hookSeen()) ? readFileSync(hookSeen(), 'utf8') : '');

function iconOnBeforeStart(): void {
  writeFileSync(settingsPath(), 'background:\n  showIcon: true\n');
}

function iconSettingInFile(on: boolean): void {
  writeFileSync(settingsPath(), `background:\n  showIcon: ${on}\n`);
}

function keptBeforeStart(chosen: 'off' | 'background' | 'app'): void {
  mkdirSync(dirname(launcherFile()), { recursive: true });
  writeFileSync(launcherFile(), `${JSON.stringify({ chosen })}\n`, { mode: 0o600 });
}

function holdSettingsReadsHook(): string {
  const hook = join(hostHome.home, 'hold-settings-reads.mjs');
  writeFileSync(
    hook,
    `import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const settings = ${JSON.stringify(settingsPath())};
const armed = ${JSON.stringify(settingsReadsArmed())};
const gate = ${JSON.stringify(settingsReadGate())};
const seen = ${JSON.stringify(hookSeen())};
const stopHold = ${JSON.stringify(hostHome.env[TEST_STOP_HOLD_ENV] ?? '')};
const { existsSync, appendFileSync, readFileSync } = fs;
const readFile = fsp.readFile;
let heldOnce = false;
fsp.readFile = function (path, ...rest) {
  const mode = existsSync(armed) ? readFileSync(armed, 'utf8') : '';
  if (String(path) !== settings || mode === '' || existsSync(gate) || (mode === 'once' && heldOnce))
    return readFile.call(this, path, ...rest);
  heldOnce = true;
  appendFileSync(seen, 'settings read held\\n');
  return new Promise((resolve, reject) => {
    const poll = setInterval(() => {
      if (!existsSync(gate)) return;
      clearInterval(poll);
      readFile.call(this, path, ...rest).then((value) => {
        resolve(value);
        setImmediate(() => appendFileSync(seen, 'settings read returned\\n'));
      }, reject);
    }, 20);
    poll.unref();
  });
};
fs.existsSync = function (path) {
  if (stopHold !== '' && String(path) === stopHold) appendFileSync(seen, 'stop reached its hold\\n');
  return existsSync(path);
};
syncBuiltinESMExports();
`,
  );
  return hook;
}

async function startAppHost(
  withTool = true,
  before: readonly string[] = [],
): Promise<LocalEndpointValue> {
  const host = startHostProcess(
    {
      ...hostHome,
      env: {
        ...hostHome.env,
        OK_DESKTOP_E2E_SMOKE: '1',
        OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
        [OK_TEST_STATE_ROOT_ENV]: join(hostHome.home, 'test-state'),
        [TEST_ICON_PROGRAM_ENV]: iconProgram(),
        ...(withTool ? { [TEST_LOGIN_ITEM_TOOL_ENV]: tool() } : {}),
      },
    },
    ['--port', String(await freePort()), '--host-kind', 'app'],
    { before },
  );
  hosts.push(host);
  const { control } = await host.confirmed();
  control.close();
  const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  return LocalEndpointReplySchema.parse(await app.request(LOCAL_ENDPOINT_REQUEST, {}));
}

async function page(value: LocalEndpointValue) {
  const session = await openPageSession(value);
  sessions.push(session);
  const call = async (method: 'GET' | 'PUT' | 'PATCH', path: string, body?: unknown) => {
    const answer = await session.request({
      method,
      path,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    return { status: answer.status, body: JSON.parse(answer.body) as Record<string, unknown> };
  };
  return {
    read: () => call('GET', LOCAL_DEVICE_START_AT_LOGIN_PATH),
    choose: (chosen: string) => call('PUT', LOCAL_DEVICE_START_AT_LOGIN_PATH, { chosen }),
    showIcon: (on: boolean) =>
      call('PATCH', LOCAL_DEVICE_SETTINGS_PATH, { set: { 'background.showIcon': on } }),
  };
}

async function cli(argv: string[]) {
  let out = '';
  let err = '';
  const code = await runBrainCli(argv, {
    cwd: hostHome.home,
    home: hostHome.home,
    env: hostHome.env,
    io: {
      out: (text) => {
        out += text;
      },
      err: (text) => {
        err += text;
      },
    },
  });
  return { code, out, err };
}

test('the endpoint tells a window it offers Start at login, the window reads it, and each value it chooses is answered with what the system then reports and kept where the login launcher reads it', async () => {
  iconOnBeforeStart();
  const value = await startAppHost();
  expect(value.offersStartAtLogin).toBe(true);
  const startAtLogin = await page(value);

  expect(await startAtLogin.read()).toEqual({
    status: 200,
    body: { chosen: 'off', system: 'not_registered' },
  });

  expect(await startAtLogin.choose('background')).toEqual({
    status: 200,
    body: { chosen: 'background', system: 'registered' },
  });
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'background' });
  if (process.platform !== 'win32') expect(statSync(launcherFile()).mode & 0o777).toBe(0o600);

  const registeredSoFar = steps().length;
  expect(await startAtLogin.choose('app')).toEqual({
    status: 200,
    body: { chosen: 'app', system: 'registered' },
  });
  expect(steps().slice(registeredSoFar)).toEqual(['status']);
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'app' });

  expect(await startAtLogin.choose('off')).toEqual({
    status: 200,
    body: { chosen: 'off', system: 'not_registered' },
  });
  expect(systemNow()).toBe('not_registered');
  expect(steps()).toEqual(['status', 'status', 'register', 'status', 'unregister']);
}, 60_000);

test('a change macOS holds for approval is answered as a state that keeps the chosen value', async () => {
  plan({ system: 'not_registered', register: 'needs_approval', unregister: 'not_registered' });
  const startAtLogin = await page(await startAppHost());
  const control = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  clients.push(control);
  const off = { chosen: 'off', system: 'not_registered' };
  expect.soft(await control.request('start-at-login', {})).toEqual({ kind: 'answer', ...off });
  expect
    .soft(JSON.parse((await cli(['start-at-login', 'status', '--format', 'json'])).out))
    .toEqual(off);
  expect.soft(JSON.parse((await cli(['ps', '--json'])).out).startAtLogin).toEqual(off);

  const held = { chosen: 'app', system: 'needs_approval' };
  expect(await startAtLogin.choose('app')).toEqual({ status: 200, body: held });
  expect(await startAtLogin.read()).toEqual({ status: 200, body: held });
  expect.soft(await control.request('start-at-login', {})).toEqual({ kind: 'answer', ...held });
  expect.soft(JSON.parse((await cli(['start-at-login', 'status', '--json'])).out)).toEqual(held);
  expect.soft(JSON.parse((await cli(['ps', '--format', 'json'])).out).startAtLogin).toEqual(held);
}, 60_000);

test('menu bar only with the icon off, and a change the system refuses, are refused with their reason and change nothing', async () => {
  const startAtLogin = await page(await startAppHost());

  const iconOff = await startAtLogin.choose('background');
  expect(iconOff.status).toBe(409);
  expect(iconOff.body).toMatchObject({ code: 'START_AT_LOGIN_ICON_OFF' });
  expect(iconOff.body).not.toHaveProperty('data');
  expect(steps()).toEqual([]);
  expect(existsSync(launcherFile())).toBe(false);

  expect((await startAtLogin.choose('app')).body).toEqual({ chosen: 'app', system: 'registered' });
  plan({ system: 'registered', register: 'registered', unregister: 'refuse' });

  const refused = await startAtLogin.choose('off');
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: 'START_AT_LOGIN_SYSTEM_REFUSED' });
  expect(String(refused.body.message)).toContain('macOS did not make the change');
  expect(await startAtLogin.read()).toEqual({
    status: 200,
    body: { chosen: 'app', system: 'registered' },
  });
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'app' });

  const invalid = await startAtLogin.choose('sometimes');
  expect(invalid.status).toBe(400);
}, 60_000);

test('a change the program ends without answering is answered as made when the system then reads registered', async () => {
  const startAtLogin = await page(await startAppHost());
  plan({
    system: 'not_registered',
    register: 'registered',
    unregister: 'not_registered',
    unanswered: ['register'],
  });

  expect(await startAtLogin.choose('app')).toEqual({
    status: 200,
    body: { chosen: 'app', system: 'registered' },
  });
  expect(steps()).toEqual(['status', 'register', 'status']);
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'app' });
}, 60_000);

test('a change the program ends without answering is refused with the earlier value kept when the system then reads not registered', async () => {
  const startAtLogin = await page(await startAppHost());
  plan({
    system: 'not_registered',
    register: 'not_registered',
    unregister: 'not_registered',
    unanswered: ['register'],
  });

  const refused = await startAtLogin.choose('app');
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: 'START_AT_LOGIN_SYSTEM_REFUSED' });
  expect(steps()).toEqual(['status', 'register', 'status']);
  expect(await startAtLogin.read()).toEqual({
    status: 200,
    body: { chosen: 'off', system: 'not_registered' },
  });
}, 60_000);

test('a change whose program and the read after it both end without answering is answered as an outcome that is not known, with the earlier value kept', async () => {
  const startAtLogin = await page(await startAppHost());
  plan({
    system: 'not_registered',
    register: 'registered',
    unregister: 'not_registered',
    unanswered: ['status', 'register'],
  });

  const unknown = await startAtLogin.choose('app');
  expect(unknown.status).toBe(504);
  expect(unknown.body).toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' });
  expect(unknown.body).not.toHaveProperty('data');
  expect(String(unknown.body.message)).toMatch(
    /^It is not known whether Start at login changed: .+\. Read it again to see what the system has\.$/,
  );
  expect(steps()).toEqual(['status', 'register', 'status']);
  expect(await startAtLogin.read()).toEqual({
    status: 200,
    body: { chosen: 'off', system: 'unknown' },
  });

  const command = await cli(['start-at-login', 'app', '--json']);
  expect(command.code).toBe(EXIT.service);
  expect(JSON.parse(command.out)).toMatchObject({
    error: {
      code: 'write_outcome_unknown',
      message: expect.stringMatching(/^It is not known whether Start at login changed: /),
    },
  });
}, 60_000);

test('turning the icon off while menu bar only is chosen unregisters, reads the result back, then closes the icon, and leaves Start at login off', async () => {
  iconOnBeforeStart();
  const value = await startAppHost();
  const startAtLogin = await page(value);
  const icon = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'tray',
    version: 'test',
  });
  clients.push(icon);
  const closes: string[] = [];
  icon.answer((kind) => {
    if (kind === ICON_CLOSE_ASK) closes.push(`close after ${recorded().join(',')}`);
    return {};
  });
  expect((await startAtLogin.choose('background')).body).toEqual({
    chosen: 'background',
    system: 'registered',
  });

  holdLoginProgram();
  const turningOff = startAtLogin.showIcon(false);
  await expect.poll(() => recorded().at(-1), SEEN_WITHIN).toBe('unregister');
  releaseLoginProgram();
  expect((await turningOff).status).toBe(200);
  await expect.poll(() => closes, SEEN_WITHIN).toHaveLength(1);
  expect(closes).toEqual([
    'close after status,status answered,register,register answered,unregister,unregister answered',
  ]);
  expect(await startAtLogin.read()).toEqual({
    status: 200,
    body: { chosen: 'off', system: 'not_registered' },
  });
}, 60_000);

test('a Start at login change is judged against the icon as it stood when the change arrived, and an icon turned off after it then sets Start at login off', async () => {
  iconOnBeforeStart();
  const startAtLogin = await page(await startAppHost());
  expect((await startAtLogin.choose('app')).body).toEqual({ chosen: 'app', system: 'registered' });
  const stepsBefore = steps().length;
  holdLoginProgram();
  const reading = startAtLogin.read();
  await expect.poll(() => steps().length, SEEN_WITHIN).toBe(stepsBefore + 1);

  const choosing = startAtLogin.choose('background');
  const turningOff = startAtLogin.showIcon(false);
  releaseLoginProgram();

  expect((await reading).status).toBe(200);
  expect(await choosing).toEqual({
    status: 200,
    body: { chosen: 'background', system: 'registered' },
  });
  expect((await turningOff).status).toBe(200);
  await expect
    .poll(async () => (await startAtLogin.read()).body, SEEN_WITHIN)
    .toEqual({ chosen: 'off', system: 'not_registered' });
}, 60_000);

test('a stop that arrives while a Start at login change is still running ends the process only after the system has answered the change', async () => {
  const startAtLogin = await page(await startAppHost());
  const [host] = hosts;
  if (host === undefined) throw new Error('no host process was started');
  const stepsBefore = steps().length;
  holdLoginProgram('register');
  void startAtLogin.choose('app').catch(() => undefined);
  await expect.poll(() => steps().slice(stepsBefore), SEEN_WITHIN).toEqual(['status', 'register']);

  const control = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  const controlClosed = new Promise<void>((closed) => control.onClose(closed));
  await control.request('stop');
  await controlClosed;
  await expect
    .poll(
      () =>
        hostRecords().some(
          (record) => record.event === 'background-host.start-at-login.stop-waits',
        ),
      SEEN_WITHIN,
    )
    .toBe(true);
  releaseLoginProgram();
  await host.exited;

  const records = hostRecords();
  const changed = records.findIndex(
    (record) =>
      record.event === 'background-host.start-at-login.changed' &&
      record.chosen === 'app' &&
      record.outcome === 'changed',
  );
  const stopped = records.findIndex((record) => record.msg === 'host stopped');
  expect(changed).toBeGreaterThanOrEqual(0);
  expect(stopped).toBeGreaterThan(changed);
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'app' });
  expect(systemNow()).toBe('registered');
}, 60_000);

test('a stop that arrives while the login program never answers a Start at login change ends that program before the process exits, records one outcome that is not known, and keeps the earlier choice', async () => {
  const startAtLogin = await page(await startAppHost());
  const [host] = hosts;
  if (host === undefined) throw new Error('no host process was started');
  holdLoginProgram();
  void startAtLogin.choose('app').catch(() => undefined);
  await expect.poll(() => steps(), SEEN_WITHIN).toEqual(['status']);

  const control = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  const controlClosed = new Promise<void>((closed) => control.onClose(closed));
  await control.request('stop');
  await controlClosed;
  expect(await host.exited).toBe(0);

  expect(programRunning(programPid('status'))).toBe(false);
  const records = hostRecords();
  const unknown = records.findIndex(
    (record) =>
      record.event === 'background-host.start-at-login.changed' &&
      record.chosen === 'app' &&
      record.outcome === 'unknown',
  );
  const stopped = records.findIndex((record) => record.msg === 'host stopped');
  expect(unknown).toBeGreaterThanOrEqual(0);
  expect(stopped).toBeGreaterThan(unknown);
  expect(outcomesFor('app')).toEqual(['unknown']);
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'off' });
}, 60_000);

test('a change held at its first call when the stop stops waiting for it makes no later call once its program is released, and records only that outcome', async () => {
  const startAtLogin = await page(await startAppHost());
  const [host] = hosts;
  if (host === undefined) throw new Error('no host process was started');
  holdLoginProgram();
  void startAtLogin.choose('app').catch(() => undefined);
  await expect.poll(() => steps(), SEEN_WITHIN).toEqual(['status']);

  const held = await holdStopBeforeExit(hostHome, host);
  await expect.poll(() => outcomesFor('app'), SEEN_WITHIN).toEqual(['unknown']);
  expect(programRunning(programPid('status'))).toBe(false);
  releaseLoginProgram();
  await held.release();
  expect(await host.exited).toBe(0);

  expect(steps()).toEqual(['status']);
  expect(outcomesFor('app')).toEqual(['unknown']);
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'off' });
  expect(systemNow()).toBe('not_registered');
}, 60_000);

test('a change waiting behind a held read when the stop stops waiting never starts', async () => {
  const startAtLogin = await page(await startAppHost());
  const [host] = hosts;
  if (host === undefined) throw new Error('no host process was started');
  holdLoginProgram();
  void startAtLogin.read().catch(() => undefined);
  await expect.poll(() => steps(), SEEN_WITHIN).toEqual(['status']);
  void startAtLogin.choose('app').catch(() => undefined);

  const control = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  const controlClosed = new Promise<void>((closed) => control.onClose(closed));
  await control.request('stop');
  await controlClosed;
  expect(await host.exited).toBe(0);

  expect(programRunning(programPid('status'))).toBe(false);
  expect(steps()).toEqual(['status']);
  expect(existsSync(launcherFile())).toBe(false);
  expect(outcomesFor('app')).toEqual([]);
}, 60_000);

test('a stop that stops waiting while the icon turned off is setting Start at login off keeps it off', async () => {
  iconOnBeforeStart();
  const startAtLogin = await page(await startAppHost());
  const [host] = hosts;
  if (host === undefined) throw new Error('no host process was started');
  expect((await startAtLogin.choose('background')).status).toBe(200);

  holdLoginProgram();
  void startAtLogin.showIcon(false).catch(() => undefined);
  await expect.poll(() => steps().at(-1), SEEN_WITHIN).toBe('unregister');

  const control = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  const controlClosed = new Promise<void>((closed) => control.onClose(closed));
  await control.request('stop');
  await controlClosed;
  expect(await host.exited).toBe(0);

  expect(programRunning(programPid('unregister'))).toBe(false);
  expect(outcomesFor('off')).toEqual(['unknown']);
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'off' });
}, 60_000);

test('an icon change still waiting its turn when the stop stops waiting for Start at login leaves the settings file as it was', async () => {
  iconOnBeforeStart();
  const startAtLogin = await page(await startAppHost());
  const [host] = hosts;
  if (host === undefined) throw new Error('no host process was started');
  expect((await startAtLogin.choose('background')).status).toBe(200);
  const settingsBefore = readFileSync(settingsPath(), 'utf8');

  holdLoginProgram();
  void startAtLogin.read().catch(() => undefined);
  await expect.poll(() => steps(), SEEN_WITHIN).toEqual(['status', 'register', 'status']);
  void startAtLogin.showIcon(false).catch(() => undefined);

  const control = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  const controlClosed = new Promise<void>((closed) => control.onClose(closed));
  await control.request('stop');
  await controlClosed;
  expect(await host.exited).toBe(0);

  expect(readFileSync(settingsPath(), 'utf8')).toBe(settingsBefore);
  expect(steps()).toEqual(['status', 'register', 'status']);
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'background' });
}, 60_000);

test('a stop whose cut cannot end a held Start at login step leaves that step behind with a line saying so, runs its later steps and exits inside its budget', async () => {
  iconOnBeforeStart();
  const startAtLogin = await page(await startAppHost(true, ['--import', holdSettingsReadsHook()]));
  const [host] = hosts;
  if (host === undefined) throw new Error('no host process was started');
  writeFileSync(settingsReadsArmed(), 'once');
  void startAtLogin.choose('background').catch(() => undefined);
  await expect.poll(seenByHook, SEEN_WITHIN).toContain('settings read held');

  const control = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  const controlClosed = new Promise<void>((closed) => control.onClose(closed));
  await control.request('stop');
  await controlClosed;
  expect(await host.exited).toBe(0);

  const records = hostRecords();
  const left = records.findIndex(
    (record) => record.event === 'background-host.start-at-login.left-unfinished',
  );
  const stopped = records.findIndex((record) => record.msg === 'host stopped');
  expect(left).toBeGreaterThanOrEqual(0);
  expect(stopped).toBeGreaterThan(left);
  expect(steps()).toEqual([]);
}, 60_000);

test('a change handed to Start at login after the stop has passed its Start at login step is not taken', async () => {
  iconOnBeforeStart();
  const startAtLogin = await page(await startAppHost(true, ['--import', holdSettingsReadsHook()]));
  const [host] = hosts;
  if (host === undefined) throw new Error('no host process was started');
  expect((await startAtLogin.choose('background')).body).toEqual({
    chosen: 'background',
    system: 'registered',
  });
  const stepsBefore = steps();

  writeFileSync(settingsReadsArmed(), 'all');
  iconSettingInFile(false);
  await expect.poll(seenByHook, SEEN_WITHIN).toContain('settings read held');
  const held = await holdStopBeforeExit(hostHome, host);
  await expect.poll(seenByHook, SEEN_WITHIN).toContain('stop reached its hold');
  writeFileSync(settingsReadGate(), '');
  await expect
    .poll(
      () =>
        hostRecords().some(
          (record) =>
            record.event === 'background-host.icon.failed' ||
            (record.event === 'background-host.start-at-login.changed' && record.chosen === 'off'),
        ),
      SEEN_WITHIN,
    )
    .toBe(true);
  await held.release();
  expect(await host.exited).toBe(0);

  expect(
    hostRecords().some(
      (record) =>
        record.event === 'background-host.icon.apply' &&
        record.by === 'file' &&
        record.on === false,
    ),
  ).toBe(true);
  expect(steps()).toEqual(stepsBefore);
  expect(outcomesFor('off')).toEqual([]);
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'background' });
}, 60_000);

const hookLines = (line: string) =>
  seenByHook()
    .split('\n')
    .filter((entry) => entry === line).length;

test('a start whose read of the icon setting returns after the stop has passed its Start at login step keeps Menu bar only and asks the system nothing', async () => {
  iconSettingInFile(false);
  keptBeforeStart('background');
  plan({ system: 'registered', register: 'registered', unregister: 'not_registered' });
  writeFileSync(settingsReadsArmed(), 'all');
  await startAppHost(true, ['--import', holdSettingsReadsHook()]);
  const [host] = hosts;
  if (host === undefined) throw new Error('no host process was started');
  await expect.poll(seenByHook, SEEN_WITHIN).toContain('settings read held');

  const held = await holdStopBeforeExit(hostHome, host);
  await expect.poll(seenByHook, SEEN_WITHIN).toContain('stop reached its hold');
  const heldReads = hookLines('settings read held');
  writeFileSync(settingsReadGate(), '');
  await expect.poll(() => hookLines('settings read returned'), SEEN_WITHIN).toBe(heldReads);
  await held.release();
  expect(await host.exited).toBe(0);

  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'background' });
  expect(steps()).toEqual([]);
  expect(outcomesFor('off')).toEqual([]);
  expect(systemNow()).toBe('registered');
}, 60_000);

test('an Off for the icon handed over while the stop waits for a held Start at login step is not taken, and the stop ends that wait in time', async () => {
  iconOnBeforeStart();
  const startAtLogin = await page(await startAppHost(true, ['--import', holdSettingsReadsHook()]));
  const [host] = hosts;
  if (host === undefined) throw new Error('no host process was started');
  expect((await startAtLogin.choose('background')).status).toBe(200);
  holdLoginProgram('status');
  void startAtLogin.choose('background').catch(() => undefined);
  await expect.poll(() => steps(), SEEN_WITHIN).toEqual(['status', 'register', 'status']);

  writeFileSync(settingsReadsArmed(), 'all');
  iconSettingInFile(false);
  await expect.poll(seenByHook, SEEN_WITHIN).toContain('settings read held');
  const control = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  const controlClosed = new Promise<void>((closed) => control.onClose(closed));
  await control.request('stop');
  await controlClosed;
  await expect
    .poll(
      () =>
        hostRecords().some(
          (record) => record.event === 'background-host.start-at-login.stop-waits',
        ),
      SEEN_WITHIN,
    )
    .toBe(true);
  writeFileSync(settingsReadGate(), '');
  await expect
    .poll(
      () =>
        hostRecords().some(
          (record) =>
            record.event === 'background-host.icon.apply' &&
            record.by === 'file' &&
            record.on === false,
        ),
      SEEN_WITHIN,
    )
    .toBe(true);
  releaseLoginProgram();
  expect(await host.exited).toBe(0);

  expect(steps()).toEqual(['status', 'register', 'status']);
  expect(outcomesFor('background')).toEqual(['changed', 'changed']);
  expect(outcomesFor('off')).toEqual([]);
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'background' });
  expect(systemNow()).toBe('registered');
  expect(
    hostRecords().some(
      (record) => record.event === 'background-host.start-at-login.left-unfinished',
    ),
  ).toBe(false);
}, 60_000);

test('a process that starts with the icon setting off while Start at login keeps Menu bar only sets it to Off and asks the system to unregister, before any other change', async () => {
  iconSettingInFile(false);
  keptBeforeStart('background');
  plan({ system: 'registered', register: 'registered', unregister: 'not_registered' });
  const startAtLogin = await page(await startAppHost());

  expect(await startAtLogin.read()).toEqual({
    status: 200,
    body: { chosen: 'off', system: 'not_registered' },
  });
  expect(steps()).toEqual(['unregister', 'status']);
  expect(outcomesFor('off')).toEqual(['changed']);
  expect(JSON.parse(readFileSync(launcherFile(), 'utf8'))).toEqual({ chosen: 'off' });
}, 60_000);

test('a process that starts with the icon setting off and Menu bar only kept keeps Off when the system will not unregister', async () => {
  iconSettingInFile(false);
  keptBeforeStart('background');
  plan({ system: 'registered', register: 'registered', unregister: 'refuse' });
  const startAtLogin = await page(await startAppHost());

  expect(await startAtLogin.read()).toEqual({
    status: 200,
    body: { chosen: 'off', system: 'registered' },
  });
  expect(steps()).toEqual(['unregister', 'status']);
  expect(outcomesFor('off')).toEqual(['refused']);
}, 60_000);

test('a process that starts while this computer’s settings cannot be read leaves Menu bar only kept and asks the system nothing', async () => {
  writeFileSync(settingsPath(), 'background:\n  showIcon: [\n');
  keptBeforeStart('background');
  plan({ system: 'registered', register: 'registered', unregister: 'not_registered' });
  const startAtLogin = await page(await startAppHost());

  expect(await startAtLogin.read()).toEqual({
    status: 200,
    body: { chosen: 'background', system: 'registered' },
  });
  expect(steps()).toEqual(['status']);
  expect(
    hostRecords().filter((record) => record.event === 'background-host.start-at-login.changed'),
  ).toEqual([]);
}, 60_000);

test.each([
  { iconOn: true, chosen: 'background', system: 'registered' },
  { iconOn: false, chosen: 'app', system: 'registered' },
  { iconOn: false, chosen: 'off', system: 'not_registered' },
] as const)(
  'a process that starts with the icon setting on=$iconOn and $chosen kept changes nothing and asks the system nothing',
  async ({ iconOn, chosen, system }) => {
    iconSettingInFile(iconOn);
    keptBeforeStart(chosen);
    plan({ system, register: 'registered', unregister: 'not_registered' });
    const startAtLogin = await page(await startAppHost());

    expect(await startAtLogin.read()).toEqual({ status: 200, body: { chosen, system } });
    expect(steps()).toEqual(['status']);
    expect(
      hostRecords().filter((record) => record.event === 'background-host.start-at-login.changed'),
    ).toEqual([]);
  },
  60_000,
);

test('an icon turned off and on again while the icon program is still opening does not undo a later Menu bar only', async () => {
  const startAtLogin = await page(await startAppHost());
  const icon = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'tray',
    version: PACKAGE_VERSION,
  });
  clients.push(icon);
  let holding = false;
  const closes: boolean[] = [];
  icon.answer((kind) => {
    if (kind === ICON_CLOSE_ASK) closes.push(holding);
    return {};
  });

  expect((await startAtLogin.showIcon(true)).status).toBe(200);
  expect((await startAtLogin.showIcon(false)).status).toBe(200);
  expect((await startAtLogin.showIcon(true)).status).toBe(200);
  expect((await startAtLogin.choose('background')).body).toEqual({
    chosen: 'background',
    system: 'registered',
  });

  holding = true;
  await icon.request(HOLD_REQUEST, {});
  await expect.poll(() => closes, SEEN_WITHIN).toEqual([true]);
  expect(await startAtLogin.read()).toEqual({
    status: 200,
    body: { chosen: 'background', system: 'registered' },
  });
  expect(steps()).not.toContain('unregister');
}, 60_000);

test('when the system keeps the registration as the icon is turned off, Start at login reads off with the system still registered, and choosing off again asks the system again', async () => {
  iconOnBeforeStart();
  const startAtLogin = await page(await startAppHost());
  expect((await startAtLogin.choose('background')).status).toBe(200);
  plan({ system: 'registered', register: 'registered', unregister: 'refuse' });

  expect((await startAtLogin.showIcon(false)).status).toBe(200);
  await expect
    .poll(async () => (await startAtLogin.read()).body, SEEN_WITHIN)
    .toEqual({ chosen: 'off', system: 'registered' });

  plan({ system: 'registered', register: 'registered', unregister: 'not_registered' });
  expect(await startAtLogin.choose('off')).toEqual({
    status: 200,
    body: { chosen: 'off', system: 'not_registered' },
  });
}, 60_000);

test('a change sends the endpoint’s settings event', async () => {
  iconOnBeforeStart();
  const value = await startAppHost();
  const startAtLogin = await page(value);
  const opened = await openPageSocket(value, { path: LOCAL_ENDPOINT_EVENTS_PATH });
  if (opened.kind !== 'open') throw new Error(`the event stream was refused (${opened.status})`);
  sockets.push(opened.socket);
  const types: string[] = [];
  opened.socket.on('message', (data) =>
    types.push(LocalEndpointEventSchema.parse(JSON.parse(String(data))).type),
  );

  await startAtLogin.choose('background');
  await expect.poll(() => types, SEEN_WITHIN).toContain('settings');
}, 60_000);

test('the command reaches the same operation over the control connection, in text and json, with refusals as the command line’s refusal', async () => {
  const startAtLogin = await page(await startAppHost());

  plan({ system: 'unknown', register: 'registered', unregister: 'not_registered' });
  const unreadable = await cli(['start-at-login', 'status']);
  expect(unreadable.code).toBe(0);
  expect(unreadable.out).toBe(
    'Start at login: Off. What the system has registered could not be read.\n',
  );

  const iconOff = await cli(['start-at-login', 'background', '--format', 'json']);
  expect(iconOff.code).toBe(65);
  expect(JSON.parse(iconOff.out)).toMatchObject({ error: { code: 'icon_off' } });
  const iconOffText = await cli(['start-at-login', 'background']);
  expect(iconOffText.code).toBe(65);
  expect(iconOffText.err).toContain('the icon is off');

  const chosen = await cli(['start-at-login', 'app', '--json']);
  expect(chosen.code).toBe(0);
  expect(JSON.parse(chosen.out)).toEqual({ chosen: 'app', system: 'registered' });
  expect((await startAtLogin.read()).body).toEqual({ chosen: 'app', system: 'registered' });

  const status = await cli(['start-at-login', 'status']);
  expect(status.code).toBe(0);
  expect(status.out).toBe('Start at login: Open the app.\n');

  plan({ system: 'registered', register: 'registered', unregister: 'refuse' });
  const refused = await cli(['start-at-login', 'off', '--format', 'json']);
  expect(refused.code).toBe(65);
  expect(JSON.parse(refused.out)).toMatchObject({ error: { code: 'system_refused' } });

  const ps = JSON.parse((await cli(['ps', '--format', 'json'])).out);
  expect(ps).toMatchObject({
    running: true,
    startAtLogin: { chosen: 'app', system: 'registered' },
  });
}, 90_000);

test('a process that cannot register the app at login tells a window it offers no Start at login, serves none, and the command says so', async () => {
  const value = await startAppHost(false);
  expect(value.offersStartAtLogin).toBe(false);
  const session = await openPageSession(value);
  sessions.push(session);
  expect((await session.request({ path: LOCAL_DEVICE_START_AT_LOGIN_PATH })).status).toBe(404);

  const status = await cli(['start-at-login', 'status', '--format', 'json']);
  expect(status.code).toBe(65);
  expect(JSON.parse(status.out)).toMatchObject({ error: { code: 'start-at-login-not-offered' } });
}, 60_000);
