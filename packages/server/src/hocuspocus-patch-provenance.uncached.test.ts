import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import {
  PATCH_FILE,
  PATCHED_PACKAGE,
  WANTED_LOCKFILE,
  WORKSPACE_FILE,
} from './hocuspocus-patch-provenance.reads.ts';

const OK_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const INSTALLED_LOCKFILE = join('node_modules', '.pnpm', 'lock.yaml');
const STORE_ENTRY_PREFIX = '@hocuspocus+server@4.6.0_patch_hash=';
const STORE_ROOT = `${sep}node_modules${sep}.pnpm${sep}`;

const patchHash = createHash('sha256')
  .update(readFileSync(join(OK_ROOT, PATCH_FILE)))
  .digest('hex');

function patchedDependencies(file: string): Record<string, unknown> {
  const parsed = parse(readFileSync(join(OK_ROOT, file), 'utf8')) as {
    patchedDependencies?: Record<string, unknown>;
  } | null;
  return parsed?.patchedDependencies ?? {};
}

function storeEntryOf(path: string): string {
  const [, inStore] = realpathSync(path).split(STORE_ROOT);
  return inStore?.split(sep)[0] ?? '';
}

function resolvedPath(resolved: string): string {
  return resolved.startsWith('file:') ? fileURLToPath(resolved) : resolved;
}

test('the workspace registers the patch and both the wanted and the installed lockfile record its hash', () => {
  expect(patchedDependencies(WORKSPACE_FILE)[PATCHED_PACKAGE]).toBe(PATCH_FILE);
  expect(patchedDependencies(WANTED_LOCKFILE)[PATCHED_PACKAGE]).toBe(patchHash);
  expect(patchedDependencies(INSTALLED_LOCKFILE)[PATCHED_PACKAGE]).toBe(patchHash);
});

test.each([
  ['ESM', () => resolvedPath(import.meta.resolve('@hocuspocus/server'))],
  ['CommonJS', () => createRequire(import.meta.url).resolve('@hocuspocus/server')],
  [
    'source',
    () =>
      join(
        realpathSync(fileURLToPath(new URL('../node_modules/@hocuspocus/server', import.meta.url))),
        'src',
        'index.ts',
      ),
  ],
] as const)(
  'the %s entry the server loads belongs to the build carrying that hash',
  (_format, entry) => {
    const store = storeEntryOf(entry());
    expect(store.startsWith(STORE_ENTRY_PREFIX)).toBe(true);
    const [recorded = ''] = store.slice(STORE_ENTRY_PREFIX.length).split('_');
    expect(recorded.length).toBeGreaterThanOrEqual(32);
    expect(patchHash.startsWith(recorded)).toBe(true);
  },
);

test('the patch rewrites the TypeScript source together with both bundles and the declarations', () => {
  const patched = [
    ...readFileSync(join(OK_ROOT, PATCH_FILE), 'utf8').matchAll(/^diff --git a\/(\S+) b\/\1$/gm),
  ].map(([, file]) => file);
  expect(patched).toEqual([
    'dist/hocuspocus-server.cjs',
    'dist/hocuspocus-server.esm.js',
    'dist/index.d.ts',
    'src/ClientConnection.ts',
    'src/Hocuspocus.ts',
    'src/MessageReceiver.ts',
    'src/types.ts',
  ]);
});
