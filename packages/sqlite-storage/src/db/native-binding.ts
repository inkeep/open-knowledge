import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { z } from 'zod';

const manifestSchema = z.strictObject({
  runtime: z.enum(['node', 'electron']),
  target: z.string().regex(/^\d+\.\d+\.\d+$/),
  abi: z.string().regex(/^\d+$/),
  arch: z.enum(['arm64', 'x64']),
  platform: z.enum(['darwin', 'win32', 'linux']),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export interface NativeBindingTarget {
  readonly runtime: 'node' | 'electron';
  readonly abi: string;
  readonly arch: string;
  readonly platform: string;
  readonly version: string;
}

export const PACKAGED_SQLITE_BINDING_FIX =
  'Reinstall the OpenKnowledge app to restore its bundled SQLite engine.';

export const NPM_SQLITE_BINDING_FIX =
  'Reinstall OpenKnowledge with the package manager that installed it to restore its bundled SQLite engine.';

export class SqliteNativeBindingError extends Error {
  readonly fix: string;

  constructor(reason: string, fix: string, options?: ErrorOptions) {
    super(`OpenKnowledge could not load its SQLite engine: ${reason}. ${fix}`, options);
    this.name = 'SqliteNativeBindingError';
    this.fix = fix;
  }
}

export function nativeBindingRefusalReason(error: unknown): string {
  if (error instanceof SqliteNativeBindingError) return nativeBindingRefusalReason(error.cause);
  if (error instanceof SyntaxError || error instanceof z.ZodError)
    return 'its manifest is not valid';
  const message = error instanceof Error ? error.message : String(error);
  return explanatoryLine(message) ?? message;
}

const EXPLANATION = /Cannot find module|invalid ELF|not a valid Win32/;

function explanatoryLine(message: string): string | undefined {
  const lines = message
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.find((line) => EXPLANATION.test(line)) ?? lines[0];
}

export function isSqliteNativeLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return (
    code === 'ERR_DLOPEN_FAILED' || (code === 'MODULE_NOT_FOUND' && /\.node'/.test(error.message))
  );
}

export function sqliteNativeLoadError(error: unknown, packaged: boolean): SqliteNativeBindingError {
  return new SqliteNativeBindingError(
    nativeBindingRefusalReason(error),
    packaged ? PACKAGED_SQLITE_BINDING_FIX : NPM_SQLITE_BINDING_FIX,
    { cause: error },
  );
}

export function resolveNativeBinding(root: string, target: NativeBindingTarget): string {
  try {
    const expected = manifestSchema.omit({ sha256: true, target: true }).parse(target);
    const directory = join(
      root,
      `${expected.platform}-${expected.arch}-${expected.runtime}-${expected.abi}`,
    );
    const manifest = manifestSchema.parse(
      JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')),
    );
    if (
      manifest.runtime !== expected.runtime ||
      manifest.abi !== expected.abi ||
      manifest.arch !== expected.arch ||
      manifest.platform !== expected.platform ||
      manifest.version !== expected.version
    ) {
      throw new Error('SQLite native binding does not match this runtime');
    }
    const path = join(directory, 'better_sqlite3.node');
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error('SQLite native binding is not a regular file');
    if (createHash('sha256').update(readFileSync(path)).digest('hex') !== manifest.sha256) {
      throw new Error('SQLite native binding failed integrity verification');
    }
    return path;
  } catch (error) {
    throw sqliteNativeLoadError(error, true);
  }
}

export function currentNativeBindingTarget(): NativeBindingTarget {
  const require = createRequire(import.meta.url);
  const installed = z.object({ version: z.string() }).parse(require('better-sqlite3/package.json'));
  return {
    runtime: process.versions.electron ? 'electron' : 'node',
    abi: process.versions.modules,
    platform: process.platform,
    arch: process.arch,
    version: installed.version,
  };
}

export function resolveCurrentNativeBinding(root: string): string {
  return resolveNativeBinding(root, currentNativeBindingTarget());
}
