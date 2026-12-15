import { describe, expect, test } from 'vitest';
import {
  collectStartupChunkFileNames,
  findOversizedStartupChunks,
  startupChunkSizePlugin,
} from './startup-chunk-size-plugin.ts';

function chunk(fileName: string, sizeBytes: number, imports: string[] = [], isEntry = false) {
  return { type: 'chunk' as const, fileName, isEntry, imports, code: 'x'.repeat(sizeBytes) };
}

function asset(fileName: string) {
  return { type: 'asset' as const, fileName };
}

function bundleOf(...items: Array<ReturnType<typeof chunk> | ReturnType<typeof asset>>) {
  return Object.fromEntries(items.map((item) => [item.fileName, item]));
}

describe('collectStartupChunkFileNames', () => {
  test('includes entries and their transitive static imports, not dynamic-only chunks', () => {
    const bundle = bundleOf(
      chunk('index.js', 10, ['vendor.js'], true),
      chunk('vendor.js', 10, ['shared.js']),
      chunk('shared.js', 10),
      chunk('lazy.js', 10, ['shared.js']),
      asset('pdf.worker.mjs'),
    );
    expect([...collectStartupChunkFileNames(bundle)].sort()).toEqual([
      'index.js',
      'shared.js',
      'vendor.js',
    ]);
  });

  test('terminates on import cycles', () => {
    const bundle = bundleOf(chunk('a.js', 1, ['b.js'], true), chunk('b.js', 1, ['a.js']));
    expect([...collectStartupChunkFileNames(bundle)].sort()).toEqual(['a.js', 'b.js']);
  });
});

describe('findOversizedStartupChunks', () => {
  test('flags an oversized entry and an oversized static import, largest first', () => {
    const bundle = bundleOf(
      chunk('index.js', 1_600_000, ['vendor.js'], true),
      chunk('vendor.js', 1_700_000),
    );
    expect(findOversizedStartupChunks(bundle, { limitKb: 1500 })).toEqual([
      { fileName: 'vendor.js', sizeKb: 1700 },
      { fileName: 'index.js', sizeKb: 1600 },
    ]);
  });

  test('ignores oversized lazy chunks and assets', () => {
    const bundle = bundleOf(
      chunk('index.js', 1000, [], true),
      chunk('harfbuzz.js', 1_821_070),
      asset('pdf.worker.mjs'),
    );
    expect(findOversizedStartupChunks(bundle, { limitKb: 1500 })).toEqual([]);
  });

  test('a chunk exactly at the limit passes', () => {
    const bundle = bundleOf(chunk('index.js', 1_500_000, [], true));
    expect(findOversizedStartupChunks(bundle, { limitKb: 1500 })).toEqual([]);
  });

  test('measures UTF-8 bytes, not string length', () => {
    const bundle = bundleOf({ ...chunk('index.js', 0, [], true), code: 'é'.repeat(600) });
    expect(findOversizedStartupChunks(bundle, { limitKb: 1 })).toEqual([
      { fileName: 'index.js', sizeKb: 1.2 },
    ]);
  });
});

describe('startupChunkSizePlugin', () => {
  test('is build-only and warns once per oversized startup chunk', () => {
    const plugin = startupChunkSizePlugin({ limitKb: 1500 });
    expect(plugin.name).toBe('ok:startup-chunk-size');
    expect(plugin.apply).toBe('build');
    const warnings: string[] = [];
    const writeBundle = plugin.writeBundle as (
      this: { warn: (message: string) => void },
      options: unknown,
      bundle: ReturnType<typeof bundleOf>,
    ) => void;
    writeBundle.call(
      { warn: (message) => warnings.push(message) },
      {},
      bundleOf(chunk('index.js', 1_542_240, [], true), chunk('lazy.js', 2_222_990)),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('index.js is 1542.24 kB');
    expect(warnings[0]).toContain('1500 kB limit');
  });
});
