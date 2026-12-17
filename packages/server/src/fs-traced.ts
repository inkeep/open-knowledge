import type { BigIntStats, RmOptions, WriteFileOptions, WriteStream } from 'node:fs';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  cpSync,
  createWriteStream,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import {
  appendFile,
  copyFile,
  cp,
  link,
  mkdir,
  mkdtemp,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { type AtomicWriteFsAdapter, atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import type { Attributes } from '@opentelemetry/api';
import { SpanStatusCode } from '@opentelemetry/api';
import { classifyFsPath, normalizeFsPath } from './fs-path-attributes.ts';
import { getTracer, withSpan, withSpanSync } from './telemetry.ts';

export { classifyFsPath, normalizeFsPath };

function buildAttrs(operation: string, path: string, extra?: Attributes): Attributes {
  const attrs: Attributes = {
    'fs.operation': operation,
    'fs.path': normalizeFsPath(path),
    'fs.path.role': classifyFsPath(path),
  };
  if (extra) Object.assign(attrs, extra);
  return attrs;
}

export const tracedChmodSync: typeof chmodSync = (path, mode) =>
  withSpanSync('fs.chmodSync', { attributes: buildAttrs('chmodSync', String(path)) }, () =>
    chmodSync(path, mode),
  );

export const tracedUtimesSync: typeof utimesSync = (path, atime, mtime) =>
  withSpanSync('fs.utimesSync', { attributes: buildAttrs('utimesSync', String(path)) }, () =>
    utimesSync(path, atime, mtime),
  );

function byteLength(data: string | Uint8Array | ArrayBufferView): number {
  if (typeof data === 'string') return Buffer.byteLength(data, 'utf-8');
  if (data instanceof Uint8Array) return data.byteLength;
  return data.byteLength ?? 0;
}

export async function tracedWriteFile(
  path: string,
  data: string | Uint8Array,
  options?: WriteFileOptions,
): Promise<void> {
  return withSpan(
    'fs.writeFile',
    { attributes: buildAttrs('writeFile', path, { 'fs.bytes': byteLength(data) }) },
    async () => {
      await writeFile(path, data, options);
    },
  );
}

export async function tracedAppendFile(
  path: string,
  data: string | Uint8Array,
  options?: WriteFileOptions,
): Promise<void> {
  return withSpan(
    'fs.appendFile',
    { attributes: buildAttrs('appendFile', path, { 'fs.bytes': byteLength(data) }) },
    async () => {
      await appendFile(path, data, options);
    },
  );
}

export async function tracedRm(
  path: string,
  options?: RmOptions,
  spanPath: string = path,
): Promise<void> {
  return withSpan('fs.rm', { attributes: buildAttrs('rm', spanPath) }, async () => {
    await rm(path, options);
  });
}

export async function tracedMkdtemp(prefix: string): Promise<string> {
  return withSpan('fs.mkdtemp', { attributes: buildAttrs('mkdtemp', prefix) }, () =>
    mkdtemp(prefix),
  );
}

export async function tracedRmdir(path: string): Promise<void> {
  return withSpan('fs.rmdir', { attributes: buildAttrs('rmdir', path) }, async () => {
    await rmdir(path);
  });
}

export async function tracedRename(
  from: string,
  to: string,
  publish: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  return withSpan(
    'fs.rename',
    { attributes: buildAttrs('rename', to, { 'fs.source_path': normalizeFsPath(from) }) },
    async () => {
      await publish(from, to);
    },
  );
}

export async function tracedLink(existingPath: string, newPath: string): Promise<void> {
  return withSpan(
    'fs.link',
    {
      attributes: buildAttrs('link', newPath, { 'fs.source_path': normalizeFsPath(existingPath) }),
    },
    async () => {
      await link(existingPath, newPath);
    },
  );
}

export async function tracedExchange(
  from: string,
  to: string,
  exchange: () => Promise<boolean>,
): Promise<boolean> {
  return withSpan(
    'fs.exchange',
    { attributes: buildAttrs('exchange', to, { 'fs.source_path': normalizeFsPath(from) }) },
    async (span) => {
      const exchanged = await exchange();
      span.setAttribute('fs.exchanged', exchanged);
      return exchanged;
    },
  );
}

export async function tracedFlush(path: string, flush: () => Promise<void>): Promise<void> {
  return withSpan('fs.flush', { attributes: buildAttrs('flush', path) }, flush);
}

export async function tracedMkdir(
  path: string,
  options?: Parameters<typeof mkdir>[1],
): Promise<string | undefined> {
  return withSpan('fs.mkdir', { attributes: buildAttrs('mkdir', path) }, async () => {
    return mkdir(path, options);
  });
}

export function tracedWriteFileSync(
  path: string,
  data: string | Uint8Array,
  options?: Parameters<typeof writeFileSync>[2],
): void {
  withSpanSync(
    'fs.writeFileSync',
    { attributes: buildAttrs('writeFileSync', path, { 'fs.bytes': byteLength(data) }) },
    () => {
      writeFileSync(path, data, options);
    },
  );
}

export function tracedWriteExistingFileSync(path: string, data: string): boolean {
  return withSpanSync(
    'fs.writeFileSync',
    { attributes: buildAttrs('writeFileSync', path, { 'fs.bytes': byteLength(data) }) },
    () => {
      let fd: number;
      try {
        fd = openSync(path, constants.O_WRONLY | constants.O_TRUNC);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
        throw error;
      }
      try {
        writeFileSync(fd, data);
        return true;
      } finally {
        closeSync(fd);
      }
    },
  );
}

export function tracedAppendFileSync(
  path: string,
  data: string | Uint8Array,
  options?: Parameters<typeof appendFileSync>[2],
): void {
  withSpanSync(
    'fs.appendFileSync',
    { attributes: buildAttrs('appendFileSync', path, { 'fs.bytes': byteLength(data) }) },
    () => {
      appendFileSync(path, data, options);
    },
  );
}

export function tracedAppendNoFollowSync(path: string, data: string, mode: number): void {
  withSpanSync(
    'fs.appendFileSync',
    { attributes: buildAttrs('appendFileSync', path, { 'fs.bytes': byteLength(data) }) },
    () => {
      const fd = openSync(
        path,
        constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
        mode,
      );
      try {
        const bytes = Buffer.from(data, 'utf8');
        let offset = 0;
        while (offset < bytes.length) {
          const written = writeSync(fd, bytes, offset, bytes.length - offset);
          if (written <= 0) {
            throw Object.assign(new Error(`no bytes written appending to ${path}`), {
              code: 'EIO',
            });
          }
          offset += written;
        }
      } finally {
        closeSync(fd);
      }
    },
  );
}

export function tracedMkdirSync(
  path: string,
  options?: Parameters<typeof mkdirSync>[1],
): string | undefined {
  return withSpanSync('fs.mkdirSync', { attributes: buildAttrs('mkdirSync', path) }, () => {
    return mkdirSync(path, options);
  });
}

export function tracedRenameSync(from: string, to: string): void {
  withSpanSync(
    'fs.renameSync',
    { attributes: buildAttrs('renameSync', to, { 'fs.source_path': normalizeFsPath(from) }) },
    () => {
      renameSync(from, to);
    },
  );
}

export function tracedCpSync(
  from: string,
  to: string,
  options?: Parameters<typeof cpSync>[2],
): void {
  withSpanSync(
    'fs.cpSync',
    { attributes: buildAttrs('cpSync', to, { 'fs.source_path': normalizeFsPath(from) }) },
    () => {
      cpSync(from, to, options);
    },
  );
}

export async function tracedCp(
  from: string,
  to: string,
  options?: Parameters<typeof cp>[2],
): Promise<void> {
  return withSpan(
    'fs.cp',
    { attributes: buildAttrs('cp', to, { 'fs.source_path': normalizeFsPath(from) }) },
    async () => {
      await cp(from, to, options);
    },
  );
}

export async function tracedCopyFile(from: string, to: string, mode?: number): Promise<void> {
  return withSpan(
    'fs.copyFile',
    { attributes: buildAttrs('copyFile', to, { 'fs.source_path': normalizeFsPath(from) }) },
    async () => {
      await copyFile(from, to, mode);
    },
  );
}

export function tracedCreateWriteStream(
  path: string,
  options?: Parameters<typeof createWriteStream>[1],
): WriteStream {
  const span = getTracer().startSpan('fs.createWriteStream', {
    attributes: buildAttrs('createWriteStream', path),
  });
  const stream = createWriteStream(path, options);
  stream.once('close', () => {
    const err = stream.errored;
    if (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    }
    span.setAttribute('fs.bytes', stream.bytesWritten);
    span.end();
  });
  return stream;
}

function tracedOpenSync(path: string, flags: string, mode: number): number {
  return withSpanSync('fs.openSync', { attributes: buildAttrs('openSync', path) }, () =>
    openSync(path, flags, mode),
  );
}

export interface ObservedFileRead {
  readonly bytes: Buffer;
  readonly before: BigIntStats;
  readonly after: BigIntStats;
}

export function tracedReadObservedSync(path: string): ObservedFileRead {
  return withSpanSync(
    'fs.readObservedSync',
    { attributes: buildAttrs('readObservedSync', path) },
    () => {
      const fd = openSync(path, 'r');
      try {
        const before = fstatSync(fd, { bigint: true });
        const bytes = readFileSync(fd);
        const after = fstatSync(fd, { bigint: true });
        return { bytes, before, after };
      } finally {
        closeSync(fd);
      }
    },
  );
}

export function tracedUnlinkSync(path: string): void {
  withSpanSync('fs.unlinkSync', { attributes: buildAttrs('unlinkSync', path) }, () => {
    unlinkSync(path);
  });
}

export function tracedOpenUnlinkedSync(path: string): number {
  const fd = tracedOpenSync(path, 'wx+', 0o600);
  try {
    tracedUnlinkSync(path);
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

export function tracedLinkSync(existingPath: string, newPath: string): void {
  withSpanSync(
    'fs.linkSync',
    {
      attributes: buildAttrs('linkSync', newPath, {
        'fs.source_path': normalizeFsPath(existingPath),
      }),
    },
    () => {
      linkSync(existingPath, newPath);
    },
  );
}

export function tracedSymlinkSync(
  target: string,
  linkPath: string,
  type?: 'dir' | 'file' | 'junction',
): void {
  withSpanSync(
    'fs.symlinkSync',
    {
      attributes: buildAttrs('symlinkSync', linkPath, {
        'fs.source_path': normalizeFsPath(target),
      }),
    },
    () => {
      symlinkSync(target, linkPath, type);
    },
  );
}

export function tracedRmSync(path: string, options?: RmOptions): void {
  withSpanSync('fs.rmSync', { attributes: buildAttrs('rmSync', path) }, () => {
    rmSync(path, options);
  });
}

export function tracedRmdirSync(path: string): void {
  withSpanSync('fs.rmdirSync', { attributes: buildAttrs('rmdirSync', path) }, () => {
    rmdirSync(path);
  });
}

export const tracedAtomicFs: AtomicWriteFsAdapter = {
  writeFile: (path, content, opts) => tracedWriteFile(path, content, opts),
  rename: (from, to) => tracedRename(from, to),
};

export function tracedAtomicWriteFileSync(
  path: string,
  data: string,
  options?: Parameters<typeof atomicWriteFileSync>[2],
): void {
  withSpanSync(
    'fs.atomicWriteFileSync',
    { attributes: buildAttrs('atomicWriteFileSync', path, { 'fs.bytes': byteLength(data) }) },
    () => atomicWriteFileSync(path, data, options),
  );
}
