import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'tsdown';
import { afterEach, expect, test } from 'vitest';
import configs from '../tsdown.config.ts';
import { disallowedLibraryImports } from './library-bundle-guard.ts';

const library = configs.find(
  (config) =>
    typeof config.entry === 'object' &&
    config.entry !== null &&
    Object.hasOwn(config.entry, 'index'),
);
if (!library) throw new Error('The CLI library bundler configuration is missing');

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function buildLibrary(files: Record<string, string>): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'ok-lib-'));
  roots.push(root);
  for (const [name, source] of Object.entries(files)) writeFileSync(join(root, name), source);
  const outDir = join(root, 'out');
  await build({
    ...library,
    config: false,
    dts: false,
    entry: { index: join(root, 'entry.ts') },
    outDir,
    logLevel: 'silent',
  });
  return outDir;
}

const allowedImports = {
  'entry.ts': [
    "import { readFileSync } from 'node:fs';",
    "import Database from 'better-sqlite3';",
    'console.log(readFileSync, Database, await import("./lazy.ts"));',
  ].join('\n'),
  'lazy.ts': "export { subscribe } from '@parcel/watcher';",
};

test('the library build accepts Node built-ins, native addons and its own chunks', async () => {
  const outDir = await buildLibrary(allowedImports);
  const emitted = readdirSync(outDir).filter((file) => file.endsWith('.mjs'));
  expect(emitted).toHaveLength(2);
  const code = emitted.map((file) => readFileSync(join(outDir, file), 'utf8')).join('\n');
  for (const specifier of ['node:fs', 'better-sqlite3', '@parcel/watcher'])
    expect(code).toContain(`"${specifier}"`);
  const lazyChunk = emitted.find((file) => file !== 'index.mjs');
  expect(readFileSync(join(outDir, 'index.mjs'), 'utf8')).toContain(`./${lazyChunk}`);
});

test('a bare yjs import beside allowed imports fails the real library build', async () => {
  await expect(
    buildLibrary({
      ...allowedImports,
      'entry.ts': `import * as Y from 'yjs';\n${allowedImports['entry.ts']}\nconsole.log(Y);`,
    }),
  ).rejects.toThrow(
    /\[plugin library-bundle-imports\]\nError: CLI library imports packages outside Node built-ins and its native addons: yjs\. /,
  );
});

test('a bare yjs import in a lazily loaded chunk fails the real library build', async () => {
  await expect(
    buildLibrary({
      ...allowedImports,
      'lazy.ts': "export { Doc } from 'yjs';",
    }),
  ).rejects.toThrow(
    /\[plugin library-bundle-imports\]\nError: CLI library imports packages outside Node built-ins and its native addons: yjs\. /,
  );
});

test('native addons are allowed by package name and subpath only', () => {
  expect(
    disallowedLibraryImports(
      [
        'yjs',
        'node:fs',
        'fs',
        'better-sqlite3',
        '@parcel/watcher/wrapper',
        '@napi-rs/keyring-extra',
        'better-sqlite3x',
      ],
      ['better-sqlite3', '@parcel/watcher', '@napi-rs/keyring'],
    ),
  ).toEqual(['@napi-rs/keyring-extra', 'better-sqlite3x', 'yjs']);
});
