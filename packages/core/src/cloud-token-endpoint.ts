import { chmodSync, lstatSync, mkdirSync, realpathSync, type Stats, unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { recordOf } from './cloud-token-protocol.ts';

export class CloudTokenEndpointError extends Error {
  readonly code: 'EACCES' | 'EADDRINUSE';

  constructor(code: 'EACCES' | 'EADDRINUSE') {
    super(
      code === 'EACCES'
        ? 'Cloud token endpoint ownership is unsafe.'
        : 'Cloud token endpoint is already in use.',
    );
    this.code = code;
  }
}

export function endpointErrorCode(error: unknown): string | undefined {
  return recordOf(error) && typeof error.code === 'string' ? error.code : undefined;
}

function owned(stat: Stats): void {
  if (stat.uid !== process.geteuid?.() || stat.isSymbolicLink())
    throw new CloudTokenEndpointError('EACCES');
}

function sharedParent(dir: string, create: boolean): void {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.())
    throw new Error(`Cloud token socket directory ${dir} is not a directory owned by this user`);
  if (create) chmodSync(dir, 0o700);
  else if ((stat.mode & 0o077) !== 0) throw new CloudTokenEndpointError('EACCES');
}

export function privateParent(home: string, path: string, create: boolean): void {
  const subpath = relative(resolve(home), dirname(path));
  if (isAbsolute(subpath) || subpath.split(sep).some((part) => !part || part === '..')) {
    sharedParent(dirname(path), create);
    return;
  }
  let current = realpathSync(home);
  const anchor = lstatSync(current);
  owned(anchor);
  if (!anchor.isDirectory()) throw new CloudTokenEndpointError('EACCES');
  const parts = subpath.split(sep);
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    if (create) {
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if (endpointErrorCode(error) !== 'EEXIST') throw error;
      }
    }
    const stat = lstatSync(current);
    owned(stat);
    if (!stat.isDirectory() || (stat.mode & 0o022) !== 0)
      throw new CloudTokenEndpointError('EACCES');
    if (index === parts.length - 1 && (stat.mode & 0o777) !== 0o700)
      throw new CloudTokenEndpointError('EACCES');
  }
}

function ownedSocket(path: string): Stats {
  const stat = lstatSync(path);
  owned(stat);
  if (!stat.isSocket()) throw new CloudTokenEndpointError('EACCES');
  return stat;
}

function ownedTokenSocket(path: string): Stats {
  const stat = ownedSocket(path);
  if ((stat.mode & 0o777) !== 0o600) throw new CloudTokenEndpointError('EACCES');
  return stat;
}

export function checkTokenEndpoint(home: string, path: string): void {
  if (process.platform === 'win32') return;
  privateParent(home, path, false);
  ownedTokenSocket(path);
}

function staleSocket(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    let settled = false;
    const timer = setTimeout(() => done(false), 250);
    const done = (stale: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(stale);
    };
    socket.once('connect', () => done(false));
    socket.on('error', (error: NodeJS.ErrnoException) => done(error.code === 'ECONNREFUSED'));
    socket.once('close', () => done(false));
  });
}

export async function prepareTokenEndpoint(home: string, path: string): Promise<void> {
  if (process.platform === 'win32') return;
  privateParent(home, path, true);
  let before: Stats;
  try {
    before = ownedSocket(path);
  } catch (error) {
    if (endpointErrorCode(error) === 'ENOENT') return;
    throw error;
  }
  if (!(await staleSocket(path))) throw new CloudTokenEndpointError('EADDRINUSE');
  privateParent(home, path, false);
  const after = ownedSocket(path);
  if (before.dev !== after.dev || before.ino !== after.ino)
    throw new CloudTokenEndpointError('EACCES');
  unlinkSync(path);
}
