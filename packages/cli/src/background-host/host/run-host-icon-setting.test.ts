import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  type ControlClient,
  connectControlSocket,
  GATEWAY_BRAIN_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
  HOLD_REQUEST,
  ICON_CLOSE_ASK,
  LOCAL_HOST_SANDBOX_MARKER,
  OK_TEST_STATE_ROOT_ENV,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import type { ForwardedToolCall } from '@inkeep/openknowledge-server/brain-forwarding';
import { deviceSettingsTool } from '@inkeep/openknowledge-server/brain-mcp-device-settings';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createGatewayRoute } from '../../brain/gateway-route.ts';
import { createBrainDispatcher } from '../../brain/routing.ts';
import { PACKAGE_VERSION } from '../../constants.ts';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import { createGatewayClient } from './gateway-client.ts';
import { TEST_ICON_PROGRAM_ENV } from './launch.ts';

const SEEN_WITHIN = { timeout: 20_000, interval: 50 };

let hostHome: HostHome;
let hosts: HostProcess[];
let icons: ControlClient[];
let port: number;

beforeEach(async () => {
  hostHome = createHostHome();
  writeFileSync(join(hostHome.home, LOCAL_HOST_SANDBOX_MARKER), '');
  writeFileSync(
    iconProgram(),
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(opensFile())}, 'opened\\n');\n`,
  );
  hosts = [];
  icons = [];
  port = await freePort();
});

afterEach(async () => {
  for (const icon of icons) icon.close();
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  await stopHostAndServers(hostHome.paths);
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

const iconProgram = () => join(hostHome.home, 'icon-program.mjs');
const opensFile = () => join(hostHome.home, 'icon-opens');
const opens = () =>
  existsSync(opensFile())
    ? readFileSync(opensFile(), 'utf8').split('\n').filter(Boolean).length
    : 0;

function startAppHost(): HostProcess {
  const host = startHostProcess(
    {
      ...hostHome,
      env: {
        ...hostHome.env,
        OK_DESKTOP_E2E_SMOKE: '1',
        OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
        [OK_TEST_STATE_ROOT_ENV]: join(hostHome.home, 'test-state'),
        [TEST_ICON_PROGRAM_ENV]: iconProgram(),
      },
    },
    ['--port', String(port), '--host-kind', 'app'],
  );
  hosts.push(host);
  return host;
}

function settingsCall(start: () => void = () => undefined) {
  const deviceSettings = deviceSettingsTool();
  const client = createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => {
      start();
      return { failure: () => undefined, logWriteError: () => undefined };
    },
    waitMs: 30_000,
  });
  const dispatch = createBrainDispatcher({
    startupCwd: hostHome.home,
    home: hostHome.home,
    env: {},
    deviceSettings,
    gateway: async () =>
      createGatewayRoute({
        client,
        startupCwd: hostHome.home,
        clientCwdHeader: GATEWAY_CLIENT_CWD_HEADER,
        brainHeader: GATEWAY_BRAIN_HEADER,
        callerHeaders: { 'openknowledge-connection-type': 'cli' },
        deviceSettings,
      }),
  });
  return (op: Record<string, unknown>) =>
    dispatch({
      tool: 'settings',
      arguments: { op },
      client: undefined,
      readOnly: op.kind === 'get_device',
      signal: new AbortController().signal,
    } satisfies ForwardedToolCall);
}

const showIcon = (on: boolean) => ({ kind: 'update_device', set: { 'background.showIcon': on } });

async function connectAsAnIconProgram(build: string) {
  const icon = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'tray',
    version: build,
  });
  icons.push(icon);
  const asked: string[] = [];
  icon.answer((kind) => {
    asked.push(kind);
    if (kind === ICON_CLOSE_ASK) setImmediate(() => icon.close());
    return {};
  });
  const closed = new Promise<void>((resolve) => icon.onClose(resolve));
  return { icon, asked, closed };
}

async function answerAsTheIconProgram(): Promise<{ readonly asked: string[] }> {
  const { icon, asked } = await connectAsAnIconProgram(PACKAGE_VERSION);
  await icon.request(HOLD_REQUEST, {});
  return { asked };
}

function logEvents(): Record<string, unknown>[] {
  return readFileSync(hostHome.paths.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const unreadableReads = () =>
  logEvents().filter((entry) => entry.event === 'background-host.icon.unreadable').length;

const applied = () =>
  logEvents()
    .filter((entry) => entry.event === 'background-host.icon.apply')
    .map(({ on, by }) => ({ on, by }));

function writeByHand(contents: string): void {
  const file = thisComputersSettingsFile(hostHome.paths).path;
  writeFileSync(`${file}.edit`, contents);
  renameSync(`${file}.edit`, file);
}

async function iconReport(): Promise<unknown> {
  const control = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  try {
    return ((await control.request('status')) as { icon: unknown }).icon;
  } finally {
    control.close();
  }
}

test('with nothing running, a settings call starts the process, which opens the icon program, reports the icon showing once that program holds it, and closes it when the icon is turned off', async () => {
  const call = settingsCall(() => startAppHost());
  const turnedOn = await call(showIcon(true));
  expect(turnedOn.structuredContent).toMatchObject({
    settings: { 'background.showIcon': { value: true, source: 'chosen' } },
  });
  await expect.poll(opens, SEEN_WITHIN).toBe(1);
  await expect
    .poll(
      () => logEvents().filter((entry) => entry.event === 'background-host.icon.opener-exited'),
      SEEN_WITHIN,
    )
    .toEqual([expect.objectContaining({ exitCode: 0 })]);
  expect(await iconReport()).toEqual({ on: true, showing: false });
  const icon = await answerAsTheIconProgram();
  expect(await iconReport()).toEqual({ on: true, showing: true });

  const read = await call({ kind: 'get_device' });
  expect(read.structuredContent).toMatchObject({
    settings: { 'background.showIcon': { value: true, source: 'chosen' } },
  });

  const turnedOff = await call(showIcon(false));
  expect(turnedOff.structuredContent).toMatchObject({
    settings: { 'background.showIcon': { value: false, source: 'chosen' } },
  });
  await expect.poll(() => icon.asked, SEEN_WITHIN).toEqual([ICON_CLOSE_ASK]);
  await expect.poll(iconReport, SEEN_WITHIN).toEqual({ on: false, showing: false });
  expect(opens()).toBe(1);
}, 120_000);

test('a process that starts with the icon stored on does not open the icon program for that or for another setting’s change, and a repeated on opens it again', async () => {
  writeFileSync(thisComputersSettingsFile(hostHome.paths).path, 'background:\n  showIcon: true\n');
  const host = startAppHost();
  (await host.confirmed()).control.close();
  const call = settingsCall();
  await call({ kind: 'update_device', set: { 'diagnostics.record': false } });
  await call(showIcon(true));
  await expect.poll(applied, SEEN_WITHIN).toEqual([{ on: true, by: 'request' }]);
  await expect.poll(opens, SEEN_WITHIN).toBe(1);
  await answerAsTheIconProgram();
  await call(showIcon(true));
  await expect.poll(opens, SEEN_WITHIN).toBe(2);
}, 120_000);

test('a change written by hand to this computer’s settings file is acted on when the value differs, and an unreadable file changes nothing', async () => {
  const host = startAppHost();
  (await host.confirmed()).control.close();
  writeByHand('background:\n  showIcon: true\n');
  await expect.poll(opens, SEEN_WITHIN).toBe(1);
  const icon = await answerAsTheIconProgram();
  writeByHand('background:\n  showIcon: [\n');
  await expect.poll(unreadableReads, SEEN_WITHIN).toBeGreaterThan(0);
  expect(icon.asked).toEqual([]);
  writeByHand('background:\n  showIcon: false\n');
  await expect.poll(applied, SEEN_WITHIN).toEqual([
    { on: true, by: 'file' },
    { on: false, by: 'file' },
  ]);
  await expect.poll(() => icon.asked, SEEN_WITHIN).toEqual([ICON_CLOSE_ASK]);
  expect(opens()).toBe(1);
}, 120_000);

test('two icon changes are applied one at a time in the order received, so an off sent while the on waits for the icon program closes it after it answers', async () => {
  const host = startAppHost();
  (await host.confirmed()).control.close();
  const call = settingsCall();
  await call(showIcon(true));
  await expect.poll(opens, SEEN_WITHIN).toBe(1);
  await call(showIcon(false));
  expect(await iconReport()).toEqual({ on: false, showing: false });
  const icon = await answerAsTheIconProgram();
  await expect.poll(() => icon.asked, SEEN_WITHIN).toEqual([ICON_CLOSE_ASK]);
  expect(opens()).toBe(1);
}, 120_000);

test('a process of the command-line kind keeps no icon setting', async () => {
  const host = startHostProcess(hostHome, ['--port', String(port)]);
  hosts.push(host);
  (await host.confirmed()).control.close();
  expect(await iconReport()).toBeNull();
}, 60_000);

test('an icon program of another build that holds the process is asked to close and this build’s is opened in its place, once: one that greets as another build again is kept', async () => {
  writeFileSync(thisComputersSettingsFile(hostHome.paths).path, 'background:\n  showIcon: true\n');
  const host = startAppHost();
  const { control } = await host.confirmed();
  control.close();
  const matching = await answerAsTheIconProgram();
  expect(matching.asked).toEqual([]);
  expect(opens()).toBe(0);

  const other = await connectAsAnIconProgram('0.0.0-another-build');
  other.icon.request(HOLD_REQUEST, {}).catch(() => undefined);
  await expect.poll(() => other.asked, SEEN_WITHIN).toEqual([ICON_CLOSE_ASK]);
  await other.closed;
  await expect.poll(opens, SEEN_WITHIN).toBe(1);
  expect(matching.asked).toEqual([]);

  const opened = await connectAsAnIconProgram('0.0.0-another-build');
  await opened.icon.request(HOLD_REQUEST, {});
  await expect
    .poll(
      () => logEvents().filter((entry) => entry.event === 'background-host.icon.other-build-kept'),
      SEEN_WITHIN,
    )
    .toEqual([expect.objectContaining({ build: '0.0.0-another-build' })]);
  expect(await iconReport()).toEqual({ on: true, showing: true });
  expect(opened.asked).toEqual([]);
  expect(opens()).toBe(1);
}, 60_000);

test('when the icon is turned off while an icon program of another build is being closed, nothing is opened in its place', async () => {
  writeFileSync(thisComputersSettingsFile(hostHome.paths).path, 'background:\n  showIcon: true\n');
  const host = startAppHost();
  (await host.confirmed()).control.close();
  const other = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'tray',
    version: '0.0.0-another-build',
  });
  icons.push(other);
  const closeAsked = Promise.withResolvers<void>();
  other.answer((kind) => {
    if (kind === ICON_CLOSE_ASK) closeAsked.resolve();
    return {};
  });
  other.request(HOLD_REQUEST, {}).catch(() => undefined);
  await closeAsked.promise;

  await settingsCall()(showIcon(false));
  other.close();
  await expect.poll(applied, SEEN_WITHIN).toEqual([{ on: false, by: 'request' }]);
  expect(
    logEvents().filter((entry) => entry.event === 'background-host.icon.other-build-not-reopened'),
  ).toHaveLength(1);
  expect(opens()).toBe(0);
}, 60_000);
