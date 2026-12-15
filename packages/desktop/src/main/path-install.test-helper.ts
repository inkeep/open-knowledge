import * as nativeFs from 'node:fs';
import { tmpdir as nativeTmpdir } from 'node:os';
import * as nativePath from 'node:path';
import { onTestFinished } from 'vitest';
import { createTempDirFactory as nativeTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import * as installer from './path-install.ts';

export * from './path-install.ts';
export const join = nativePath.posix.join;
export const dirname = nativePath.posix.dirname;

const mapped = process.platform === 'win32';
type Mount = { logical: string; storage: string; home: string };
type InstallFs = NonNullable<Parameters<typeof installer.ensureCliOnPath>[0]['fs']>;
const mounts = new Map<string, Mount>();

export function tmpdir(): string {
  return mapped ? '/tmp' : nativeTmpdir();
}

function mountOf(path: string): Mount {
  for (const mount of mounts.values()) {
    if (path === mount.logical || path.startsWith(`${mount.logical}/`)) return mount;
  }
  throw new Error(`No PATH fixture owns ${path}`);
}

function nativeFile(path: string): string {
  if (!mapped) return path;
  const mount = mountOf(path);
  return nativePath.join(mount.home, ...path.slice(mount.logical.length).split('/'));
}

function within(parent: string, path: string): string | null {
  const relative = nativePath.relative(parent, path);
  return relative === '' ||
    (!nativePath.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith(`..${nativePath.sep}`))
    ? relative
    : null;
}

function logicalFile(path: string, mount: Mount): string {
  const homeRelative = within(mount.home, path);
  if (homeRelative !== null) return join(mount.logical, ...homeRelative.split(nativePath.sep));
  const targetRelative = within(nativePath.join(mount.storage, 'targets'), path);
  if (targetRelative !== null) return join('/', ...targetRelative.split(nativePath.sep));
  throw new Error(`PATH fixture link escaped its owned storage: ${path}`);
}

function release(logical: string): void {
  const mount = mountOf(logical);
  nativeFs.rmSync(mount.storage, { recursive: true, force: true });
  mounts.delete(logical);
}

function allocate(prefix: string): string {
  const storage = nativeFs.mkdtempSync(
    nativePath.join(nativeTmpdir(), nativePath.posix.basename(prefix)),
  );
  const home = nativePath.join(storage, 'home');
  nativeFs.mkdirSync(home);
  const logical = join('/tmp', nativePath.basename(storage));
  mounts.set(logical, { logical, storage, home });
  return logical;
}

export function mkdtempSync(prefix: string): string {
  if (!mapped) return nativeFs.mkdtempSync(prefix);
  const logical = allocate(prefix);
  onTestFinished(() => release(logical));
  return logical;
}

export function createTempDirFactory(
  registerCleanup: (cleanup: () => Promise<void>) => unknown,
): (prefix: string) => string {
  if (!mapped) return nativeTempDirFactory(registerCleanup);
  const logicalRoots: string[] = [];
  registerCleanup(async () => {
    for (const logical of logicalRoots.splice(0)) release(logical);
  });
  return (prefix) => {
    const logical = allocate(prefix);
    logicalRoots.push(logical);
    return logical;
  };
}

export function existsSync(path: string): boolean {
  return nativeFs.existsSync(nativeFile(path));
}

export function readFileSync(path: string, encoding: 'utf8'): string {
  return nativeFs.readFileSync(nativeFile(path), encoding);
}

export function writeFileSync(path: string, content: string): void {
  nativeFs.writeFileSync(nativeFile(path), content);
}

export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void {
  nativeFs.mkdirSync(nativeFile(path), options);
}

export function copyFileSync(source: string, destination: string, flags: number): void {
  nativeFs.copyFileSync(nativeFile(source), nativeFile(destination), flags);
}

export function rmdirSync(path: string): void {
  nativeFs.rmdirSync(nativeFile(path));
}

export function rmSync(path: string, options?: nativeFs.RmOptions): void {
  nativeFs.rmSync(nativeFile(path), options);
}

export function unlinkSync(path: string): void {
  nativeFs.unlinkSync(nativeFile(path));
}

export function renameSync(source: string, destination: string): void {
  nativeFs.renameSync(nativeFile(source), nativeFile(destination));
}

export function lstatSync(path: string): nativeFs.Stats {
  return nativeFs.lstatSync(nativeFile(path));
}

export function chmodSync(path: string, mode: number): void {
  nativeFs.chmodSync(nativeFile(path), mode);
}

export function symlinkSync(target: string, path: string): void {
  if (!mapped) {
    nativeFs.symlinkSync(target, path);
    return;
  }
  const mount = mountOf(path);
  const link = nativeFile(path);
  let nativeTarget: string;
  if (nativePath.posix.isAbsolute(target)) {
    nativeTarget =
      target === mount.logical || target.startsWith(`${mount.logical}/`)
        ? nativeFile(target)
        : nativePath.join(mount.storage, 'targets', ...target.split('/'));
  } else {
    nativeTarget = target.split('/').join(nativePath.sep);
    if (
      within(mount.storage, nativePath.resolve(nativePath.dirname(link), nativeTarget)) === null
    ) {
      throw new Error(`PATH fixture relative link escaped its owned storage: ${target}`);
    }
  }
  nativeFs.symlinkSync(nativeTarget, link);
}

export function readlinkSync(path: string): string {
  const target = nativeFs.readlinkSync(nativeFile(path));
  if (!mapped) return target;
  return nativePath.isAbsolute(target)
    ? logicalFile(target, mountOf(path))
    : target.split(nativePath.sep).join('/');
}

export function readdirSync(path: string): string[];
export function readdirSync(
  path: string,
  options: { recursive: true; withFileTypes: true },
): nativeFs.Dirent<string>[];
export function readdirSync(
  path: string,
  options?: { recursive: true; withFileTypes: true },
): string[] | nativeFs.Dirent<string>[] {
  if (options === undefined) return nativeFs.readdirSync(nativeFile(path));
  const entries = nativeFs.readdirSync(nativeFile(path), options);
  if (mapped) {
    const mount = mountOf(path);
    for (const entry of entries) entry.parentPath = logicalFile(entry.parentPath, mount);
  }
  return entries;
}

const fixtureFs: InstallFs = {
  copyFileSync,
  rmdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  unlinkSync,
  symlinkSync,
  renameSync,
  readlinkSync,
  lstatSync,
  rmSync,
};

function fixtureOptions<T extends { fs?: InstallFs }>(options: T) {
  return mapped ? { ...options, fs: options.fs ?? fixtureFs } : options;
}

export function ensureCliOnPath(options: Parameters<typeof installer.ensureCliOnPath>[0]) {
  return installer.ensureCliOnPath(fixtureOptions(options));
}

export function computePathInstallStatus(
  options: Parameters<typeof installer.computePathInstallStatus>[0],
) {
  return installer.computePathInstallStatus(fixtureOptions(options));
}

export function computePathInstallDescriptor(
  options: Parameters<typeof installer.computePathInstallDescriptor>[0],
) {
  return installer.computePathInstallDescriptor(fixtureOptions(options));
}

export function isTerminalCommandOn(options: Parameters<typeof installer.isTerminalCommandOn>[0]) {
  return installer.isTerminalCommandOn(fixtureOptions(options));
}

export function removePathShimFromRcFiles(
  options: Parameters<typeof installer.removePathShimFromRcFiles>[0],
) {
  return installer.removePathShimFromRcFiles(fixtureOptions(options));
}

export function markPathFailuresReported(
  options: Parameters<typeof installer.markPathFailuresReported>[0],
) {
  return installer.markPathFailuresReported(fixtureOptions(options));
}

export function pathReportOnDelivery(
  options: Parameters<typeof installer.pathReportOnDelivery>[0],
) {
  return installer.pathReportOnDelivery(fixtureOptions(options));
}
