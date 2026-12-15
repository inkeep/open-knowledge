import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { resolveInstalledNativeBinding } from './installed-native-binding.test-helper.ts';
import {
  isSqliteNativeLoadError,
  NPM_SQLITE_BINDING_FIX,
  nativeBindingRefusalReason,
  PACKAGED_SQLITE_BINDING_FIX,
  resolveNativeBinding,
  SqliteNativeBindingError,
  sqliteNativeLoadError,
} from './native-binding.ts';
import { openNodeSqliteDb } from './open.ts';

let root: string;
const target = {
  runtime: 'node' as const,
  abi: '137',
  arch: 'arm64',
  platform: 'darwin',
  version: '13.0.3',
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-native-binding-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
function fixture(overrides: Record<string, unknown> = {}) {
  const directory = join(root, 'darwin-arm64-node-137');
  mkdirSync(directory);
  const bytes = Buffer.from('fixture addon bytes');
  const path = join(directory, 'better_sqlite3.node');
  writeFileSync(path, bytes);
  writeFileSync(
    join(directory, 'manifest.json'),
    JSON.stringify({
      ...target,
      target: '24.18.0',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      ...overrides,
    }),
  );
  return path;
}
test('selects only the explicitly requested runtime binding', () => {
  const path = fixture();
  expect(resolveNativeBinding(root, target)).toBe(path);
  expect(() => resolveNativeBinding(root, { ...target, runtime: 'electron', abi: '148' })).toThrow(
    'ENOENT',
  );
});
test.each([{ runtime: 'electron' }, { abi: '148' }, { version: '12.10.0' }, { arch: 'x64' }])(
  'refuses mismatched native metadata %j',
  (overrides) => {
    fixture(overrides);
    expect(() => resolveNativeBinding(root, target)).toThrow('does not match');
  },
);
test('verifies binary bytes before allowing a native load', () => {
  const path = fixture();
  expect(resolveNativeBinding(root, target)).toBe(path);
  writeFileSync(path, 'changed binary');
  expect(() => resolveNativeBinding(root, target)).toThrow('integrity');
});

test('a packaged binding that is missing, mismatched or altered is refused by name with the app reinstall fix', () => {
  const path = fixture();
  writeFileSync(path, 'changed binary');
  for (const attempt of [
    () => resolveNativeBinding(root, target),
    () => resolveNativeBinding(root, { ...target, abi: '148' }),
  ]) {
    expect(attempt).toThrow(SqliteNativeBindingError);
    expect(attempt).toThrow(PACKAGED_SQLITE_BINDING_FIX);
  }
});

test('a packaged binding refusal names its one-line cause, and a bad manifest as not valid', () => {
  fixture({ sha256: 7 });
  const refusal = (() => {
    try {
      resolveNativeBinding(root, target);
    } catch (error) {
      return error;
    }
  })();
  expect(refusal).toBeInstanceOf(SqliteNativeBindingError);
  expect(nativeBindingRefusalReason(refusal)).toBe('its manifest is not valid');
  expect((refusal as Error).message).toBe(
    `OpenKnowledge could not load its SQLite engine: its manifest is not valid. ${PACKAGED_SQLITE_BINDING_FIX}`,
  );
  expect(nativeBindingRefusalReason(new Error('first line\nsecond line'))).toBe('first line');
});

test('a binding the driver cannot load is refused by name with the fix for where it came from', () => {
  const unloadable = join(root, 'unloadable.node');
  writeFileSync(unloadable, 'not an addon');
  for (const nativeBinding of [unloadable, join(root, 'absent.node')]) {
    const open = () => openNodeSqliteDb(':memory:', { nativeBinding });
    expect(open).toThrow(SqliteNativeBindingError);
    expect(open).toThrow(PACKAGED_SQLITE_BINDING_FIX);
  }
  const missingPrebuild = join(root, 'prebuilds', 'absent.node');
  const unbundled = sqliteNativeLoadError(
    (() => {
      try {
        createRequire(import.meta.url)(missingPrebuild);
      } catch (error) {
        return error;
      }
    })(),
    false,
  );
  expect(unbundled.message).toContain(NPM_SQLITE_BINDING_FIX);
  expect(unbundled.message).toContain(`Cannot find module '${missingPrebuild}'`);
});

test('a database the driver loaded but could not open is not reported as a binding failure', () => {
  expect(isSqliteNativeLoadError(new Error('unable to open database file'))).toBe(false);
  expect(() => openNodeSqliteDb(join(root, 'missing', 'project.sqlite'))).toThrow(
    expect.not.objectContaining({ name: 'SqliteNativeBindingError' }),
  );
});

test('resolves the installed addon through better-sqlite3 loader paths', () => {
  const db = openNodeSqliteDb(':memory:');
  try {
    expect(createRequire(import.meta.url).cache[resolveInstalledNativeBinding()]).toBeDefined();
  } finally {
    db.close();
  }
});
