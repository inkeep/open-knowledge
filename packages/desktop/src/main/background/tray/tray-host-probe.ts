import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { BackgroundHostIconPlace } from '@inkeep/openknowledge-core/desktop-bridge';
import { STATUS_NOTIFIER_WATCHER } from './status-notifier-watch.ts';
import type { MenuLog } from './tray-view.ts';

const TRAY_READ_LIMIT_MS = 5_000;
const X11_SOCKET_DIR = '/tmp/.X11-unix';

const WATCHER_HAS_OWNER = [
  'call',
  '--session',
  '--dest',
  'org.freedesktop.DBus',
  '--object-path',
  '/org/freedesktop/DBus',
  '--method',
  'org.freedesktop.DBus.NameHasOwner',
  STATUS_NOTIFIER_WATCHER,
] as const;
const HOST_REGISTERED = [
  'call',
  '--session',
  '--dest',
  STATUS_NOTIFIER_WATCHER,
  '--object-path',
  '/StatusNotifierWatcher',
  '--method',
  'org.freedesktop.DBus.Properties.Get',
  STATUS_NOTIFIER_WATCHER,
  'IsStatusNotifierHostRegistered',
] as const;

const X_LITTLE_ENDIAN = 0x6c;
const X_PROTOCOL_MAJOR = 11;
const X_SETUP_SUCCESS = 1;
const X_REPLY = 1;
const X_INTERN_ATOM = 16;
const X_ONLY_IF_EXISTS = 1;
const X_GET_SELECTION_OWNER = 23;
const X_REQUEST_HEADER_UNITS = 2;
const X_REPLY_BYTES = 32;
const X_ATOM_NONE = 0;
const X_WINDOW_NONE = 0;
const XAUTH_FAMILY_LOCAL = 256;
const XAUTH_FAMILY_WILD = 65535;
const MIT_MAGIC_COOKIE = 'MIT-MAGIC-COOKIE-1';

export type ExecFile = (
  file: string,
  args: readonly string[],
  options: { readonly timeout: number },
) => Promise<{ readonly stdout: string }>;

export interface TrayHostProbeDeps {
  readonly execFile: ExecFile;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly hostname: string;
  readonly x11SocketDir: string;
  readonly log: MenuLog;
}

export function sessionTrayProbe(input: {
  readonly home: string;
  readonly log: MenuLog;
}): TrayHostProbeDeps {
  const run = promisify(execFile);
  return {
    execFile: (file, args, options) =>
      run(file, [...args], { ...options, encoding: 'utf8', windowsHide: true }),
    env: process.env,
    home: input.home,
    hostname: hostname(),
    x11SocketDir: X11_SOCKET_DIR,
    log: input.log,
  };
}

export async function iconPlaceOn(
  platform: NodeJS.Platform,
  linuxTrayHostPresent: () => Promise<boolean>,
): Promise<BackgroundHostIconPlace> {
  if (platform === 'darwin') return 'menu-bar';
  if (platform !== 'linux') return 'tray';
  return (await linuxTrayHostPresent()) ? 'tray' : 'none';
}

export async function trayHostPresent(deps: TrayHostProbeDeps): Promise<boolean> {
  const [statusNotifier, xembed] = await Promise.all([
    statusNotifierHostRegistered(deps),
    xembedTrayOwned(deps),
  ]);
  return statusNotifier || xembed;
}

async function statusNotifierHostRegistered(deps: TrayHostProbeDeps): Promise<boolean> {
  try {
    const watcher = await deps.execFile('gdbus', WATCHER_HAS_OWNER, {
      timeout: TRAY_READ_LIMIT_MS,
    });
    if (watcher.stdout.trim() !== '(true,)') return false;
    const host = await deps.execFile('gdbus', HOST_REGISTERED, { timeout: TRAY_READ_LIMIT_MS });
    return host.stdout.trim() === '(<true>,)';
  } catch (err) {
    deps.log(
      { err },
      'the session bus could not be asked for a StatusNotifier tray host, so none is counted',
    );
    return false;
  }
}

interface LocalDisplay {
  readonly number: string;
  readonly screen: string;
}

function localDisplayOf(value: string | undefined): LocalDisplay | null {
  const match = /^(?:unix)?:(\d+)(?:\.(\d+))?$/.exec(value ?? '');
  if (match?.[1] === undefined) return null;
  return { number: match[1], screen: match[2] ?? '0' };
}

async function xembedTrayOwned(deps: TrayHostProbeDeps): Promise<boolean> {
  const display = localDisplayOf(deps.env.DISPLAY);
  if (display === null) return false;
  try {
    const cookie = await cookieFor(deps, display);
    return await selectionOwned(
      join(deps.x11SocketDir, `X${display.number}`),
      cookie,
      `_NET_SYSTEM_TRAY_S${display.screen}`,
    );
  } catch (err) {
    deps.log(
      { err, display: deps.env.DISPLAY },
      'the X display could not be asked for a system tray owner, so none is counted',
    );
    return false;
  }
}

async function cookieFor(deps: TrayHostProbeDeps, display: LocalDisplay): Promise<Buffer | null> {
  const path = deps.env.XAUTHORITY || join(deps.home, '.Xauthority');
  const bytes = await readFile(path).catch(() => null);
  if (bytes === null) return null;
  for (const entry of xauthorityEntries(bytes)) {
    const addressMatches =
      entry.family === XAUTH_FAMILY_WILD ||
      (entry.family === XAUTH_FAMILY_LOCAL && entry.address === deps.hostname);
    const numberMatches = entry.number === '' || entry.number === display.number;
    if (addressMatches && numberMatches && entry.name === MIT_MAGIC_COOKIE) return entry.data;
  }
  return null;
}

interface XauthorityEntry {
  readonly family: number;
  readonly address: string;
  readonly number: string;
  readonly name: string;
  readonly data: Buffer;
}

function xauthorityEntries(bytes: Buffer): XauthorityEntry[] {
  const entries: XauthorityEntry[] = [];
  let offset = 0;
  const field = (): Buffer => {
    const end = offset + 2 + bytes.readUInt16BE(offset);
    const value = bytes.subarray(offset + 2, end);
    offset = end;
    return value;
  };
  while (offset < bytes.length) {
    const family = bytes.readUInt16BE(offset);
    offset += 2;
    entries.push({
      family,
      address: field().toString('latin1'),
      number: field().toString('latin1'),
      name: field().toString('latin1'),
      data: field(),
    });
  }
  return entries;
}

function padded(bytes: Buffer): Buffer {
  const remainder = bytes.length % 4;
  return remainder === 0 ? bytes : Buffer.concat([bytes, Buffer.alloc(4 - remainder)]);
}

function setupRequest(cookie: Buffer | null): Buffer {
  const name = cookie === null ? Buffer.alloc(0) : Buffer.from(MIT_MAGIC_COOKIE, 'latin1');
  const data = cookie ?? Buffer.alloc(0);
  const head = Buffer.alloc(12);
  head[0] = X_LITTLE_ENDIAN;
  head.writeUInt16LE(X_PROTOCOL_MAJOR, 2);
  head.writeUInt16LE(name.length, 6);
  head.writeUInt16LE(data.length, 8);
  return Buffer.concat([head, padded(name), padded(data)]);
}

function internAtomIfExistsRequest(atomName: string): Buffer {
  const name = padded(Buffer.from(atomName, 'latin1'));
  const head = Buffer.alloc(8);
  head[0] = X_INTERN_ATOM;
  head[1] = X_ONLY_IF_EXISTS;
  head.writeUInt16LE(X_REQUEST_HEADER_UNITS + name.length / 4, 2);
  head.writeUInt16LE(Buffer.byteLength(atomName, 'latin1'), 4);
  return Buffer.concat([head, name]);
}

function getSelectionOwnerRequest(atom: number): Buffer {
  const request = Buffer.alloc(8);
  request[0] = X_GET_SELECTION_OWNER;
  request.writeUInt16LE(X_REQUEST_HEADER_UNITS, 2);
  request.writeUInt32LE(atom, 4);
  return request;
}

function selectionOwned(
  socketPath: string,
  cookie: Buffer | null,
  selection: string,
): Promise<boolean> {
  const { promise, resolve, reject } = Promise.withResolvers<boolean>();
  const socket = createConnection(socketPath);
  let received = Buffer.alloc(0);
  let step: 'setup' | 'atom' | 'owner' = 'setup';
  const timer = setTimeout(
    () => settle(new Error(`the X display did not answer within ${TRAY_READ_LIMIT_MS} ms`)),
    TRAY_READ_LIMIT_MS,
  );
  const settle = (outcome: boolean | Error) => {
    clearTimeout(timer);
    socket.destroy();
    if (outcome instanceof Error) reject(outcome);
    else resolve(outcome);
  };
  const takeReply = (): Buffer | null => {
    if (received.length < X_REPLY_BYTES) return null;
    const reply = received.subarray(0, X_REPLY_BYTES);
    received = received.subarray(X_REPLY_BYTES);
    if (reply[0] !== X_REPLY) throw new Error(`the X display answered with error ${reply[1]}`);
    return reply;
  };
  const advance = () => {
    if (step === 'setup') {
      if (received.length < 8) return;
      const length = 8 + 4 * received.readUInt16LE(6);
      if (received.length < length) return;
      if (received[0] !== X_SETUP_SUCCESS)
        throw new Error(`the X display refused the connection (status ${received[0]})`);
      received = received.subarray(length);
      step = 'atom';
      socket.write(internAtomIfExistsRequest(selection));
    }
    if (step === 'atom') {
      const reply = takeReply();
      if (reply === null) return;
      const atom = reply.readUInt32LE(8);
      if (atom === X_ATOM_NONE) return settle(false);
      step = 'owner';
      socket.write(getSelectionOwnerRequest(atom));
    }
    const reply = takeReply();
    if (reply === null) return;
    settle(reply.readUInt32LE(8) !== X_WINDOW_NONE);
  };
  socket.on('connect', () => socket.write(setupRequest(cookie)));
  socket.on('data', (chunk) => {
    received = Buffer.concat([received, chunk]);
    try {
      advance();
    } catch (err) {
      settle(err instanceof Error ? err : new Error(String(err)));
    }
  });
  socket.on('error', (err) => settle(err));
  socket.on('close', () => settle(new Error('the X display closed the connection')));
  return promise;
}
