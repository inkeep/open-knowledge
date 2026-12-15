import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('server and core package exports', () => {
  test.each([
    ['@inkeep/openknowledge-server', '../package.json'],
    ['@inkeep/openknowledge-core', '../../core/package.json'],
  ])(
    "%s keeps every module subpath on the same four conditions in the same order, and leaves stylesheet and font subpaths to core's exports check",
    (_name, rel) => {
      const pkg = JSON.parse(readFileSync(resolve(__dirname, rel), 'utf8')) as {
        exports: Record<string, Record<string, string>>;
      };
      const subpaths = Object.entries(pkg.exports);
      expect(subpaths.length).toBeGreaterThan(0);
      for (const [subpath, entry] of subpaths) {
        if (/\.(css|woff)$/.test(subpath)) continue;
        expect(Object.keys(entry), `${rel} ${subpath} condition order`).toEqual([
          '@inkeep/source',
          'development',
          'types',
          'default',
        ]);
        expect(entry['@inkeep/source'], `${rel} ${subpath} source vs development`).toBe(
          entry.development,
        );
        expect(entry.types, `${rel} ${subpath} types must resolve to a declaration`).toMatch(
          /\.d\.mts$/,
        );
      }
    },
  );
});
