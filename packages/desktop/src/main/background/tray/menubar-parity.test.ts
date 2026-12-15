import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundCopy,
  type ControlClient,
  connectControlSocket,
  GATEWAY_DISCOVERY_VERSION,
  inspectGatewayOwner,
  MENU_COPY,
  type MenuBarReply,
  menuLayout,
  readGatewayDiscovery,
  readStartBrainServerReply,
  START_BRAIN_SERVER_REQUEST,
} from '@inkeep/openknowledge-core/server';
import { openLocalBrain, recordImportedBrain } from '@inkeep/openknowledge-local-brain';
import {
  assessLockHolder,
  processStartToken,
  readProcessLockDetailed,
  readProcessStart,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  holdStopBeforeExit,
  pointRecordWrittenBeforeTheLastRestartAt,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../../../../../cli/src/background-host/testing/host-process.test-helper.ts';
import {
  type TrayFixtureItem,
  trayFixture,
} from '../../../../scripts/background-presentation/menu-fixture.ts';
import { olderProtocol, serveLiveHostRewritingHello } from './live-host-hello.test-helper.ts';
import { parseMenuView, trayMenuHost } from './tray-view.ts';

const gatewayLock = { assess: assessLockHolder, holds: verdictHoldsLock };

const menubar = resolve(import.meta.dirname, '../../../../menubar');
const runs = process.platform === 'darwin';
const PRODUCT = DESKTOP_PRODUCTS.cloud.productName;
let probe = '';
let hostHome: HostHome;
let hosts: HostProcess[];
let clients: ControlClient[];
let sleepers: ChildProcess[];

beforeAll(() => {
  if (!runs) return;
  execFileSync('swift', ['build', '--product', 'OKMenuBarProbe'], {
    cwd: menubar,
    stdio: 'ignore',
  });
  probe = resolve(
    execFileSync('swift', ['build', '--show-bin-path'], { cwd: menubar, encoding: 'utf8' }).trim(),
    'OKMenuBarProbe',
  );
}, 600_000);

beforeEach(() => {
  hostHome = createHostHome();
  hosts = [];
  clients = [];
  sleepers = [];
});

afterEach(async () => {
  for (const client of clients) client.close();
  for (const sleeper of sleepers) sleeper.kill('SIGKILL');
  try {
    await stopHostAndServers(hostHome.paths);
  } finally {
    for (const host of hosts) {
      host.sigkill();
      await host.exited;
    }
  }
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

interface NativeItem {
  readonly kind: 'separator' | 'heading' | 'item';
  readonly title: string;
  readonly subtitle: string | null;
  readonly toolTip: string | null;
  readonly enabled: boolean;
  readonly command: { readonly kind: string } | null;
  readonly submenu: readonly NativeItem[] | null;
  readonly icon: string | null;
  readonly tone: string | null;
}

interface ProbeMenu {
  readonly mode: string;
  readonly state: string;
  readonly glyph: string;
  readonly accessibilityLabel: string;
  readonly items: readonly { readonly kind: string }[];
  readonly native: readonly NativeItem[];
}

const probeArgs = (flags: readonly string[]) => [
  'layout',
  hostHome.home,
  DESKTOP_PRODUCTS.cloud.userHomeDirName,
  PRODUCT,
  '--native',
  ...flags,
];

function probeMenu(...flags: string[]): ProbeMenu {
  return JSON.parse(execFileSync(probe, probeArgs(flags), { encoding: 'utf8' })) as ProbeMenu;
}

async function probeMenuServedByThisProcess(...flags: string[]): Promise<ProbeMenu> {
  const { stdout } = await promisify(execFile)(probe, probeArgs(flags), {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return JSON.parse(stdout) as ProbeMenu;
}

function asTray(native: readonly NativeItem[]): unknown[] {
  return native.map((item) => {
    if (item.kind === 'separator') return { separator: true };
    const label =
      item.subtitle === null
        ? item.title
        : backgroundCopy('rowLine', { label: item.title, detail: item.subtitle });
    return {
      label: label.replaceAll('&', '&&'),
      icon: item.icon,
      tone: item.tone,
      enabled: item.enabled,
      action: item.command?.kind === 'activate-owner' ? null : item.command,
      submenu: item.submenu === null ? null : asTray(item.submenu),
    };
  });
}

const swiftAsTray = (menu: ProbeMenu) => withoutLogPath(asTray(menu.native));

function withoutLogPath(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutLogPath);
  if (value === null || typeof value !== 'object') return value;
  const entries = Object.entries(value).filter(
    ([key]) => !(key === 'path' && (value as { kind?: unknown }).kind === 'show-log'),
  );
  return Object.fromEntries(entries.map(([key, entry]) => [key, withoutLogPath(entry)]));
}

function nativeRowsNamed(items: readonly NativeItem[], name: string): NativeItem[] {
  return items.flatMap((item) => [
    ...(item.kind === 'item' && item.title === name ? [item] : []),
    ...(item.submenu === null ? [] : nativeRowsNamed(item.submenu, name)),
  ]);
}

function trayRowsNamed(items: readonly TrayFixtureItem[], name: string): TrayFixtureItem[] {
  return items.flatMap((item) =>
    'separator' in item
      ? []
      : [
          ...(item.label === name || item.label.startsWith(`${name} · `) ? [item] : []),
          ...(item.submenu === null ? [] : trayRowsNamed(item.submenu, name)),
        ],
  );
}

const labelsOf = (items: readonly TrayFixtureItem[]) =>
  items.map((item) => ('separator' in item ? '---' : item.label));

function shownLabels(items: readonly TrayFixtureItem[]): string[] {
  return items.flatMap((item) =>
    'separator' in item
      ? []
      : [
          item.label.replaceAll('&&', '&'),
          ...(item.submenu === null ? [] : shownLabels(item.submenu)),
        ],
  );
}

async function bothClientsWithNoConnection() {
  const paths = hostHome.paths;
  const owner = await inspectGatewayOwner(paths, {
    client: 'tray',
    version: 'test',
    lock: gatewayLock,
  });
  if (owner.kind === 'owner') clients.push(owner.control);
  const swift = probeMenu();
  const now = Date.now();
  const layout = menuLayout(
    trayMenuHost({
      view: null,
      newerHost: false,
      unverified: owner.kind === 'unverified',
      launchLimit: null,
    }),
    {
      product: PRODUCT,
      platform: 'darwin',
      logPath: paths.logPath,
      now,
    },
  );
  return { owner: owner.kind, swift, layout };
}

function lockVerdictForTheRecord() {
  const record = readGatewayDiscovery(hostHome.paths);
  if (record === null) throw new Error('no background process record to judge');
  return assessLockHolder(record).verdict;
}

function rewriteRecord(changes: Record<string, unknown>) {
  const record = JSON.parse(readFileSync(hostHome.paths.discoveryPath, 'utf8')) as Record<
    string,
    unknown
  >;
  writeFileSync(hostHome.paths.discoveryPath, JSON.stringify({ ...record, ...changes }), {
    mode: 0o600,
  });
}

async function localFolderBrain(name: string): Promise<{ folder: string; projectId: string }> {
  const folder = join(hostHome.home, 'Documents', name);
  mkdirSync(join(folder, '.openknowledge'), { recursive: true });
  writeFileSync(join(folder, '.openknowledge', 'config.yml'), '');
  writeFileSync(join(folder, 'note.md'), `# ${name}\n`);
  const previousChannel = process.env.OPENKNOWLEDGE_CHANNEL;
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.OPENKNOWLEDGE_CHANNEL = 'cloud';
  process.env.HOME = hostHome.home;
  process.env.USERPROFILE = hostHome.home;
  try {
    const brain = await openLocalBrain({
      projectDir: folder,
      folder,
      stateRoot: hostHome.paths.stateRoot,
    });
    brain.close();
    await recordImportedBrain({
      projectsRoot: join(hostHome.paths.stateRoot, 'brains'),
      projectId: brain.projectId,
      contentRoot: folder,
    });
    return { folder, projectId: brain.projectId };
  } finally {
    if (previousChannel === undefined) delete process.env.OPENKNOWLEDGE_CHANNEL;
    else process.env.OPENKNOWLEDGE_CHANNEL = previousChannel;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  }
}

test.skipIf(!runs)(
  'the Swift menu bar and the tray render the same items in the same order from what one real host sends',
  async () => {
    const notes = await localFolderBrain('notes');
    await localFolderBrain('ideas');
    const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
    hosts.push(host);
    const { discovery, control } = await host.confirmed();
    clients.push(control);
    const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    clients.push(app);
    await app.request('app-windows', { projects: [{ kind: 'local', path: notes.folder }] });
    const pipe = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    sleepers.push(pipe);
    const beat = await fetch(`${discovery.url}/_ok/agent`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${host.token()}`,
        'openknowledge-session-id': 'session-1',
        'openknowledge-session-name': 'claude-code',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ pipePid: pipe.pid }),
    });
    expect(beat.status).toBe(204);
    const called = await fetch(`${discovery.url}/mcp`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        authorization: `Bearer ${host.token()}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'openknowledge-session-id': 'session-1',
        'openknowledge-session-name': 'claude-code',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'exec', arguments: { brain: 'projects/ideas', command: 'ls' } },
      }),
    });
    await called.text();
    expect(called.status).toBe(200);

    const primary = probeMenu();
    const reply = (await control.request('menu-bar', {})) as MenuBarReply;
    const tray = trayFixture(reply.layout);
    expect(labelsOf(tray)).toEqual([
      PRODUCT,
      '---',
      'Brains',
      'notes',
      '---',
      `Open ${PRODUCT}`,
      'Settings…',
      '---',
      `Quit ${PRODUCT}`,
    ]);
    expect(primary).toMatchObject({
      mode: 'running',
      state: reply.layout.state,
      glyph: reply.layout.glyph,
      accessibilityLabel: reply.layout.accessibilityLabel,
    });
    expect(swiftAsTray(primary)).toEqual(withoutLogPath(tray));
  },
  180_000,
);

test.skipIf(!runs || process.getuid?.() === 0)(
  'a local brain whose start was refused reads Couldn’t open, not Ready, on the Swift menu bar and the tray, item for item, with no problem rows',
  async () => {
    const folder = join(hostHome.home, 'Documents', 'field-notes');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'hello.md'), '# Hello\n\nA note.\n');
    const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
    hosts.push(host);
    const { control } = await host.confirmed();
    clients.push(control);
    const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    clients.push(app);
    const start = async () =>
      readStartBrainServerReply(
        await app.request(START_BRAIN_SERVER_REQUEST, {
          mode: 'start-or-reuse',
          waiterId: randomUUID(),
          target: { kind: 'folder', folder },
          serverOptions: { terminalAuthAvailable: false },
        }),
      );
    const opened = await start();
    if (opened.kind !== 'ready')
      throw new Error(`the folder did not open: ${JSON.stringify(opened)}`);
    await app.request('app-windows', { projects: [{ kind: 'local', path: folder }] });
    expect(await control.request('stop-project', { name: 'field-notes' })).toMatchObject({
      kind: 'stopped',
    });
    const principal = join(opened.lockDir, 'principal.json');
    const mode = statSync(principal).mode & 0o777;
    chmodSync(principal, 0o000);
    try {
      const refused = await start();
      expect(refused).toMatchObject({
        kind: 'failed',
        failure: { kind: 'project-open-refused' },
      });
      const message = refused.kind === 'failed' ? refused.failure.message : '';
      const reply = (await control.request('menu-bar', {})) as MenuBarReply;
      const swift = probeMenu();
      const tray = trayFixture(reply.layout);
      const swiftRows = nativeRowsNamed(swift.native, 'field-notes');
      const trayRows = trayRowsNamed(tray, 'field-notes');
      expect(swiftRows.length).toBeGreaterThan(0);
      expect(trayRows.length).toBeGreaterThan(0);
      expect({
        swift: swiftRows.map((row) => row.subtitle),
        tray: trayRows.map((row) => ('separator' in row ? row : row.label)),
      }).toEqual({
        swift: swiftRows.map(() => 'Couldn’t open'),
        tray: trayRows.map(() => 'field-notes · Couldn’t open'),
      });
      expect(swiftAsTray(swift)).toEqual(withoutLogPath(tray));
      expect(shownLabels(tray).some((label) => label.includes(message))).toBe(false);
    } finally {
      chmodSync(principal, mode);
    }
  },
  180_000,
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  "a refused local brain reads Couldn’t open, without the refusal's message, in the Electron tray's own reading of the host's menu view and in the host's menu-bar layout",
  async () => {
    const folder = join(hostHome.home, 'Documents', 'field-notes');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'hello.md'), '# Hello\n\nA note.\n');
    const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
    hosts.push(host);
    const { control } = await host.confirmed();
    clients.push(control);
    const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    clients.push(app);
    const start = async () =>
      readStartBrainServerReply(
        await app.request(START_BRAIN_SERVER_REQUEST, {
          mode: 'start-or-reuse',
          waiterId: randomUUID(),
          target: { kind: 'folder', folder },
          serverOptions: { terminalAuthAvailable: false },
        }),
      );
    const opened = await start();
    if (opened.kind !== 'ready')
      throw new Error(`the folder did not open: ${JSON.stringify(opened)}`);
    await app.request('app-windows', { projects: [{ kind: 'local', path: folder }] });
    expect(await control.request('stop-project', { name: 'field-notes' })).toMatchObject({
      kind: 'stopped',
    });
    const principal = join(opened.lockDir, 'principal.json');
    const mode = statSync(principal).mode & 0o777;
    chmodSync(principal, 0o000);
    try {
      const refused = await start();
      if (refused.kind !== 'failed')
        throw new Error(`the refused folder opened: ${JSON.stringify(refused)}`);
      expect(refused.failure.kind).toBe('project-open-refused');
      const { message } = refused.failure;
      const now = Date.now();
      const view = parseMenuView(await control.request('menu-view', {}), () => undefined);
      const trayOwnLayout = menuLayout(
        trayMenuHost({ view, newerHost: false, unverified: false, launchLimit: null }),
        {
          product: PRODUCT,
          platform: process.platform === 'darwin' ? 'darwin' : 'linux',
          logPath: hostHome.paths.logPath,
          now,
        },
      );
      const reply = (await control.request('menu-bar', {})) as MenuBarReply;
      const read = (layout: MenuBarReply['layout']) => {
        const items = trayFixture(layout);
        return {
          rows: trayRowsNamed(items, 'field-notes').map((row) =>
            'separator' in row ? row : row.label,
          ),
          whole: shownLabels(items).some((label) => label.includes(message)),
        };
      };
      const tray = read(trayOwnLayout);
      expect(tray.rows.length).toBeGreaterThan(0);
      expect({ tray, menuBar: read(reply.layout) }).toEqual({
        tray: { rows: tray.rows.map(() => 'field-notes · Couldn’t open'), whole: false },
        menuBar: { rows: tray.rows.map(() => 'field-notes · Couldn’t open'), whole: false },
      });
    } finally {
      chmodSync(principal, mode);
    }
  },
  180_000,
);

test.skipIf(!runs)(
  'with no host answering and no launch refused, the Swift menu bar process and the tray show the same Starting menu',
  () => {
    const paths = hostHome.paths;
    const swift = probeMenu();
    const now = Date.now();
    const layout = menuLayout(
      trayMenuHost({ view: null, newerHost: false, unverified: false, launchLimit: null }),
      {
        product: PRODUCT,
        platform: 'darwin',
        logPath: paths.logPath,
        now,
      },
    );
    expect([swift.mode, swift.state, layout.state]).toEqual(['starting', 'starting', 'starting']);
    expect([swift.glyph, swift.accessibilityLabel]).toEqual([
      layout.glyph,
      layout.accessibilityLabel,
    ]);
    expect(swiftAsTray(swift)).toEqual(withoutLogPath(trayFixture(layout)));
  },
  120_000,
);

test.skipIf(!runs)(
  'a background process on a newer protocol shows Version mismatch with Reopen on both clients, read from the same discovery file',
  async () => {
    const paths = hostHome.paths;
    const newer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    sleepers.push(newer);
    mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      paths.discoveryPath,
      JSON.stringify({ discoveryVersion: GATEWAY_DISCOVERY_VERSION + 1, pid: newer.pid }),
      { mode: 0o600 },
    );
    const owner = await inspectGatewayOwner(paths, {
      client: 'tray',
      version: 'test',
      lock: gatewayLock,
    });
    expect(owner.kind).toBe('too-new');
    const now = Date.now();
    const layout = menuLayout(
      trayMenuHost({
        view: null,
        newerHost: owner.kind === 'too-new',
        unverified: false,
        launchLimit: null,
      }),
      {
        product: PRODUCT,
        platform: 'darwin',
        logPath: paths.logPath,
        now,
      },
    );
    const swift = probeMenu();
    expect([swift.mode, swift.state, layout.state]).toEqual([
      'version-mismatch',
      'version-mismatch',
      'version-mismatch',
    ]);
    expect(swift.glyph).toBe('red');
    expect(labelsOf(trayFixture(layout))).toContain('Reopen Menu Bar');
    expect(swiftAsTray(swift)).toEqual(withoutLogPath(trayFixture(layout)));
  },
  60_000,
);

test.skipIf(!runs)(
  'a background process that refuses the client protocol shows Version mismatch with Reopen on the macOS menu bar and on the Windows and Linux tray, item for item',
  async () => {
    const paths = hostHome.paths;
    await serveLiveHostRewritingHello(paths, olderProtocol);
    const swift = await probeMenuServedByThisProcess();
    const owner = await inspectGatewayOwner(paths, {
      client: 'tray',
      version: 'test',
      lock: gatewayLock,
    });
    expect(owner.kind).toBe('too-new');
    const now = Date.now();
    const host = trayMenuHost({
      view: null,
      newerHost: owner.kind === 'too-new',
      unverified: owner.kind === 'unverified',
      launchLimit: null,
    });
    const trayOn = (platform: 'darwin' | 'linux' | 'win32') => {
      const layout = menuLayout(host, {
        product: PRODUCT,
        platform,
        logPath: paths.logPath,
        now,
      });
      expect(layout.state, platform).toBe('version-mismatch');
      return withoutLogPath(trayFixture(layout));
    };
    expect([swift.mode, swift.state]).toEqual(['version-mismatch', 'version-mismatch']);
    expect(swift.glyph).toBe('red');
    const swiftItems = swiftAsTray(swift);
    expect(swiftItems).toEqual(trayOn('darwin'));
    const asTrayClient = JSON.parse(
      JSON.stringify(swiftItems)
        .replace(MENU_COPY.reopenMenuBar, MENU_COPY.reopenTray)
        .replace(MENU_COPY.updateDetail('menu bar'), MENU_COPY.updateDetail('tray')),
    ) as unknown;
    expect(labelsOf(trayOn('linux') as TrayFixtureItem[])).toContain(MENU_COPY.reopenTray);
    expect(trayOn('linux')).toEqual(asTrayClient);
    expect(trayOn('win32')).toEqual(asTrayClient);
  },
  60_000,
);

test.skipIf(!runs)(
  'a background process that wrote its record and stops answering reads as unverified on both clients, and once it is finishing its stop neither client reads it as unverified',
  async () => {
    const paths = hostHome.paths;
    const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
    hosts.push(host);
    const { control } = await host.confirmed();
    control.close();
    expect(readGatewayDiscovery(paths)).toMatchObject({ pid: host.child.pid });
    expect(readGatewayDiscovery(paths)?.draining).toBeUndefined();
    expect(lockVerdictForTheRecord()).toBe('writer');

    const awaySocket = `${paths.controlSocketPath}.away`;
    renameSync(paths.controlSocketPath, awaySocket);
    let unanswered: Awaited<ReturnType<typeof bothClientsWithNoConnection>>;
    try {
      unanswered = await bothClientsWithNoConnection();
    } finally {
      renameSync(awaySocket, paths.controlSocketPath);
    }
    expect(unanswered.owner).toBe('unverified');
    expect([unanswered.swift.mode, unanswered.swift.state, unanswered.layout.state]).toEqual([
      'unverified',
      'unverified',
      'unverified',
    ]);
    expect(swiftAsTray(unanswered.swift)).toEqual(withoutLogPath(trayFixture(unanswered.layout)));

    const held = await holdStopBeforeExit(hostHome, host);
    expect(lockVerdictForTheRecord()).toBe('writer');
    const stopping = await bothClientsWithNoConnection();
    await held.assertSecondPart();
    expect(stopping.owner).toBe('stopping');
    expect(stopping.layout.state).not.toBe('unverified');
    expect([stopping.swift.mode, stopping.swift.state]).toEqual([
      stopping.layout.state,
      stopping.layout.state,
    ]);
    expect(swiftAsTray(stopping.swift)).toEqual(withoutLogPath(trayFixture(stopping.layout)));
    await held.release();
    await host.exited;
  },
  120_000,
);

test.skipIf(!runs)(
  'a record left by a background process that ended, whose process id now belongs to a process that did not write it, reads as nothing running on both clients',
  async () => {
    const paths = hostHome.paths;
    const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
    hosts.push(host);
    const { control } = await host.confirmed();
    control.close();
    host.sigkill();
    await host.exited;
    const standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    sleepers.push(standIn);
    const standInPid = standIn.pid;
    if (standInPid === undefined) throw new Error('the stand-in did not start');
    const standInStart = processStartToken(readProcessStart(standInPid));
    expect(standInStart).toBeDefined();

    rewriteRecord({ pid: standInPid, processStart: standInStart });
    expect(lockVerdictForTheRecord()).toBe('writer');
    const heldByIt = await bothClientsWithNoConnection();
    expect(heldByIt.owner).toBe('unverified');
    expect([heldByIt.swift.mode, heldByIt.swift.state, heldByIt.layout.state]).toEqual([
      'unverified',
      'unverified',
      'unverified',
    ]);

    pointRecordWrittenBeforeTheLastRestartAt(paths, standInPid);
    const record = readProcessLockDetailed({ lockName: 'gateway', lockDir: paths.runDir });
    if (!('lock' in record)) throw new Error(`could not read the gateway record: ${record.status}`);
    expect(record.lock.pid).toBe(standInPid);
    expect(assessLockHolder(record.lock).verdict).toBe('replaced');
    const leftover = await bothClientsWithNoConnection();
    expect(leftover.owner).toBe('none');
    expect([leftover.swift.mode, leftover.swift.state, leftover.layout.state]).toEqual([
      'starting',
      'starting',
      'starting',
    ]);
    expect(swiftAsTray(leftover.swift)).toEqual(withoutLogPath(trayFixture(leftover.layout)));
  },
  120_000,
);
