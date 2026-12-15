import { constants } from 'node:fs';
import { type FileHandle, lstat, open, readlink, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { errnoCode } from './errno-code.ts';

export type FileNumbers = { readonly dev: bigint; readonly ino: bigint };

export type OpenedFileRealPath =
  | { readonly kind: 'bound'; readonly real: string }
  | { readonly kind: 'changed' }
  | { readonly kind: 'unverifiable'; readonly code: string };

export type WindowsIdentity = 'native-lookup' | 'followed-stat';

type Located =
  | { readonly kind: 'at'; readonly numbers: FileNumbers }
  | Exclude<OpenedFileRealPath, { readonly kind: 'bound' }>;

const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
export const LINK_FREE_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | DARWIN_O_NOFOLLOW_ANY;

export const MOVED_AWAY: ReadonlySet<string> = new Set(['ENOENT', 'ELOOP']);

const CHANGED = { kind: 'changed' } as const;

type NativeConfig = typeof import('@inkeep/openknowledge-native-config');

const NATIVE_CONFIG_PACKAGE = '@inkeep/openknowledge-native-config';

type FileIdentityReader =
  | { readonly identify: NativeConfig['fileIdentityAtPath'] }
  | { readonly loadFailure: string };

let fileIdentityReader: FileIdentityReader | undefined;

function nativeLoadFailure(error: unknown): string {
  let missing: string | undefined;
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    const code = errnoCode(at);
    if (code === 'MODULE_NOT_FOUND') missing = code;
    else if (code !== undefined) return code;
  }
  return missing ?? 'unknown';
}

function windowsFileIdentity(): FileIdentityReader {
  if (fileIdentityReader === undefined) {
    try {
      const { fileIdentityAtPath } = createRequire(import.meta.url)(
        NATIVE_CONFIG_PACKAGE,
      ) as Partial<NativeConfig>;
      fileIdentityReader =
        fileIdentityAtPath === undefined
          ? { loadFailure: 'missing-export' }
          : { identify: fileIdentityAtPath };
    } catch (error) {
      fileIdentityReader = { loadFailure: nativeLoadFailure(error) };
    }
  }
  return fileIdentityReader;
}

export async function numbersOpenedAt(path: string, flags: number): Promise<FileNumbers> {
  const named = await open(path, flags);
  try {
    return await named.stat({ bigint: true });
  } finally {
    await named.close();
  }
}

async function locate(
  real: string,
  handle: FileHandle,
  windowsIdentity: WindowsIdentity,
): Promise<Located> {
  if (process.platform === 'linux') {
    if ((await readlink(`/proc/self/fd/${handle.fd}`)) !== real) return CHANGED;
    return { kind: 'at', numbers: await lstat(real, { bigint: true }) };
  }
  if (process.platform === 'win32') {
    if (windowsIdentity === 'followed-stat')
      return { kind: 'at', numbers: await stat(real, { bigint: true }) };
    const reader = windowsFileIdentity();
    if ('loadFailure' in reader) return { kind: 'unverifiable', code: reader.loadFailure };
    const identity = reader.identify(real);
    if (identity.finalPath !== real) return CHANGED;
    return { kind: 'at', numbers: { dev: identity.volumeSerial, ino: identity.fileIndex } };
  }
  return { kind: 'at', numbers: await numbersOpenedAt(real, LINK_FREE_OPEN_FLAGS) };
}

function sameFile(a: FileNumbers, b: FileNumbers): boolean {
  return (
    BigInt.asUintN(64, a.dev) === BigInt.asUintN(64, b.dev) &&
    BigInt.asUintN(64, a.ino) === BigInt.asUintN(64, b.ino)
  );
}

export async function realPathOfOpenedFile(
  path: string,
  handle: FileHandle,
  opened: FileNumbers,
  windowsIdentity: WindowsIdentity,
): Promise<OpenedFileRealPath> {
  let real: string;
  let located: Located;
  try {
    real = await realpath(path);
    located = await locate(real, handle, windowsIdentity);
  } catch (error) {
    if (MOVED_AWAY.has(errnoCode(error) ?? '')) return CHANGED;
    throw error;
  }
  if (located.kind !== 'at') return located;
  if (!sameFile(located.numbers, opened)) return CHANGED;
  return { kind: 'bound', real };
}
