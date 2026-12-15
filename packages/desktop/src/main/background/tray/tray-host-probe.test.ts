import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, onTestFinished, test } from 'vitest';
import { type ExecFile, iconPlaceOn, trayHostPresent } from './tray-host-probe.ts';

const run = promisify(execFile);

const WATCHER_HAS_OWNER = [
  'call',
  '--session',
  '--dest',
  'org.freedesktop.DBus',
  '--object-path',
  '/org/freedesktop/DBus',
  '--method',
  'org.freedesktop.DBus.NameHasOwner',
  'org.kde.StatusNotifierWatcher',
];
const HOST_REGISTERED = [
  'call',
  '--session',
  '--dest',
  'org.kde.StatusNotifierWatcher',
  '--object-path',
  '/StatusNotifierWatcher',
  '--method',
  'org.freedesktop.DBus.Properties.Get',
  'org.kde.StatusNotifierWatcher',
  'IsStatusNotifierHostRegistered',
];

type SessionBus =
  | { readonly watcher: boolean | 'activatable'; readonly host: boolean }
  | 'cannot-be-asked';

function gdbusOn(bus: SessionBus): ExecFile {
  let watcherOwned = bus !== 'cannot-be-asked' && bus.watcher === true;
  return (file, args, options) => {
    if (bus === 'cannot-be-asked') return run('/nonexistent/ok-gdbus', [...args], options);
    const asks = (command: readonly string[]) =>
      file === 'gdbus' &&
      args.length === command.length &&
      args.every((arg, index) => arg === command[index]);
    const startsWatcher = args[args.indexOf('--dest') + 1] === 'org.kde.StatusNotifierWatcher';
    if (bus.watcher === 'activatable' && startsWatcher) watcherOwned = true;
    const answer = asks(WATCHER_HAS_OWNER)
      ? `(${watcherOwned},)`
      : watcherOwned && asks(HOST_REGISTERED)
        ? `(<${bus.host}>,)`
        : null;
    const script =
      answer === null
        ? "process.stderr.write('Error: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown\\n'); process.exit(1);"
        : `process.stdout.write(${JSON.stringify(`${answer}\n`)});`;
    return run(process.execPath, ['-e', script], options);
  };
}

const DISPLAY_NUMBER = '7';
const HOSTNAME = 'ok-test-host';
const SESSION_COOKIE = Buffer.from('0123456789abcdef', 'latin1');
const TRAY_SELECTION = '_NET_SYSTEM_TRAY_S0';

const OTHER_COOKIE = Buffer.from('fedcba9876543210', 'latin1');

interface XauthorityEntry {
  readonly host: string;
  readonly display: string;
  readonly name: string;
  readonly cookie: Buffer;
}

const SESSION_ENTRY: XauthorityEntry = {
  host: HOSTNAME,
  display: DISPLAY_NUMBER,
  name: 'MIT-MAGIC-COOKIE-1',
  cookie: SESSION_COOKIE,
};

function xauthority(entries: readonly XauthorityEntry[]): Buffer {
  const field = (value: Buffer) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(value.length);
    return Buffer.concat([length, value]);
  };
  return Buffer.concat(
    entries.flatMap((entry) => {
      const family = Buffer.alloc(2);
      family.writeUInt16BE(256);
      return [
        family,
        field(Buffer.from(entry.host, 'latin1')),
        field(Buffer.from(entry.display, 'latin1')),
        field(Buffer.from(entry.name, 'latin1')),
        field(entry.cookie),
      ];
    }),
  );
}

interface XDisplay {
  readonly trayOwner: number | 'never-claimed';
  readonly acceptsCookie: Buffer;
}

const pad = (length: number) => (4 - (length % 4)) % 4;

function answerX(socket: Socket, display: XDisplay): void {
  const atoms = new Map<string, number>(
    display.trayOwner === 'never-claimed' ? [] : [[TRAY_SELECTION, 412]],
  );
  let received = Buffer.alloc(0);
  let connected = false;
  let sequence = 0;
  const reply = (value: number) => {
    const bytes = Buffer.alloc(32);
    bytes[0] = 1;
    bytes.writeUInt16LE(sequence, 2);
    bytes.writeUInt32LE(value, 8);
    socket.write(bytes);
  };
  socket.on('data', (chunk) => {
    received = Buffer.concat([received, chunk]);
    if (!connected) {
      if (received.length < 12) return;
      const nameLength = received.readUInt16LE(6);
      const dataLength = received.readUInt16LE(8);
      const end = 12 + nameLength + pad(nameLength) + dataLength + pad(dataLength);
      if (received.length < end) return;
      const name = received.subarray(12, 12 + nameLength).toString('latin1');
      const dataStart = 12 + nameLength + pad(nameLength);
      const data = received.subarray(dataStart, dataStart + dataLength);
      received = received.subarray(end);
      if (name !== 'MIT-MAGIC-COOKIE-1' || !data.equals(display.acceptsCookie)) {
        const reason = Buffer.from('No protocol specified\n', 'latin1');
        const head = Buffer.alloc(8);
        head[1] = reason.length;
        head.writeUInt16LE(11, 2);
        head.writeUInt16LE((reason.length + pad(reason.length)) / 4, 6);
        socket.end(Buffer.concat([head, reason, Buffer.alloc(pad(reason.length))]));
        return;
      }
      const head = Buffer.alloc(8);
      head[0] = 1;
      head.writeUInt16LE(11, 2);
      head.writeUInt16LE(2, 6);
      socket.write(Buffer.concat([head, Buffer.alloc(8)]));
      connected = true;
    }
    while (received.length >= 4 && received.length >= 4 * received.readUInt16LE(2)) {
      const request = received.subarray(0, 4 * received.readUInt16LE(2));
      received = received.subarray(request.length);
      sequence += 1;
      if (request[0] === 16) {
        const name = request.subarray(8, 8 + request.readUInt16LE(4)).toString('latin1');
        reply(atoms.get(name) ?? 0);
      } else if (request[0] === 23) {
        const asked = request.readUInt32LE(4);
        const owner =
          asked === atoms.get(TRAY_SELECTION) && display.trayOwner !== 'never-claimed'
            ? display.trayOwner
            : 0;
        reply(owner);
      }
    }
  });
}

async function servingX(dir: string, display: XDisplay): Promise<void> {
  const server = createServer((socket) => answerX(socket, display));
  server.listen(join(dir, `X${DISPLAY_NUMBER}`));
  await once(server, 'listening');
  onTestFinished(async () => {
    server.close();
    await once(server, 'close');
  });
}

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-tray-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test.each([
  ['darwin', 'menu-bar'],
  ['win32', 'tray'],
] as const)(
  'on %s the icon lives in the %s, read from the system alone',
  async (platform, place) => {
    await expect(
      iconPlaceOn(platform, () =>
        Promise.reject(new Error('only Linux reads the desktop session')),
      ),
    ).resolves.toBe(place);
  },
);

describe.skipIf(process.platform === 'win32')('a Linux desktop session', () => {
  test.each([
    {
      session: 'a StatusNotifier watcher with a registered host and no X display',
      bus: { watcher: true, host: true },
      x: null,
      place: 'tray',
    },
    {
      session: 'a StatusNotifier watcher with no host, and no X tray owner',
      bus: { watcher: true, host: false },
      x: { trayOwner: 0, acceptsCookie: SESSION_COOKIE },
      place: 'none',
    },
    {
      session: 'a StatusNotifier watcher the session bus would start on demand, and no X display',
      bus: { watcher: 'activatable', host: true },
      x: null,
      place: 'none',
    },
    {
      session: 'no StatusNotifier watcher, and an X tray owner',
      bus: { watcher: false, host: false },
      x: { trayOwner: 0x2200007, acceptsCookie: SESSION_COOKIE },
      place: 'tray',
    },
    {
      session:
        'no StatusNotifier watcher, and an X display where no tray ever claimed the selection',
      bus: { watcher: false, host: false },
      x: { trayOwner: 'never-claimed', acceptsCookie: SESSION_COOKIE },
      place: 'none',
    },
    {
      session: 'a session bus that cannot be asked, and an X tray owner',
      bus: 'cannot-be-asked',
      x: { trayOwner: 0x2200007, acceptsCookie: SESSION_COOKIE },
      place: 'tray',
    },
    {
      session:
        'a session bus that cannot be asked, and an X display that refuses the session cookie',
      bus: 'cannot-be-asked',
      x: { trayOwner: 0x2200007, acceptsCookie: OTHER_COOKIE },
      place: 'none',
    },
  ] as const)('$session reads as an icon place of $place', async ({ bus, x, place }) => {
    const dir = scratchDir();
    const env: Record<string, string> = {};
    if (x !== null) {
      writeFileSync(join(dir, 'Xauthority'), xauthority([SESSION_ENTRY]));
      await servingX(dir, x);
      env.DISPLAY = `:${DISPLAY_NUMBER}`;
      env.XAUTHORITY = join(dir, 'Xauthority');
    }
    await expect(
      iconPlaceOn('linux', () =>
        trayHostPresent({
          execFile: gdbusOn(bus),
          env,
          home: dir,
          hostname: HOSTNAME,
          x11SocketDir: dir,
          log: () => undefined,
        }),
      ),
    ).resolves.toBe(place);
  });

  test('the session cookie is read from ~/.Xauthority past entries for another host, display and auth name', async () => {
    const dir = scratchDir();
    writeFileSync(
      join(dir, '.Xauthority'),
      xauthority([
        { ...SESSION_ENTRY, host: 'another-host', cookie: OTHER_COOKIE },
        { ...SESSION_ENTRY, display: '12', cookie: OTHER_COOKIE },
        { ...SESSION_ENTRY, name: 'XDM-AUTHORIZATION-1', cookie: OTHER_COOKIE },
        SESSION_ENTRY,
      ]),
    );
    await servingX(dir, { trayOwner: 0x2200007, acceptsCookie: SESSION_COOKIE });
    await expect(
      iconPlaceOn('linux', () =>
        trayHostPresent({
          execFile: gdbusOn('cannot-be-asked'),
          env: { DISPLAY: `:${DISPLAY_NUMBER}` },
          home: dir,
          hostname: HOSTNAME,
          x11SocketDir: dir,
          log: () => undefined,
        }),
      ),
    ).resolves.toBe('tray');
  });
});
