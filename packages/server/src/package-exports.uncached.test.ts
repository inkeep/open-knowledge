import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

interface ExportEntry {
  '@inkeep/source'?: string;
  development?: string;
  types?: string;
  node?: string;
  default?: string;
}

function readPkg(pkgRelative: string): {
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  exports: Record<string, ExportEntry>;
} {
  const pkgPath = resolve(import.meta.dirname ?? '.', '../..', pkgRelative, 'package.json');
  return JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    exports: Record<string, ExportEntry>;
  };
}

const TEST_ONLY_SUBPATHS = new Set(['./testing', './public-api-conformance']);
const CHECKED_PACKAGES = ['core', 'server'];

describe('dev-boot mechanism — predev hook + dist exports', () => {
  test('packages/app predev builds the local runtime and its workspace dependencies', () => {
    const { scripts } = readPkg('app');
    expect(scripts.predev, 'packages/app/package.json missing `predev` script').toBeDefined();
    expect(scripts.predev).toContain('sh scripts/build-prerequisites-unless-turbo.sh');
    expect(
      readFileSync(
        resolve(
          import.meta.dirname ?? '.',
          '../../app/scripts/build-prerequisites-unless-turbo.sh',
        ),
        'utf-8',
      ),
    ).toContain('exec turbo run build --filter=@inkeep/openknowledge-local-brain');
    const { dependencies } = readPkg('local-brain');
    for (const name of ['core', 'server', 'daemon', 'sqlite-storage']) {
      expect(dependencies[`@inkeep/openknowledge-${name}`]).toBe('workspace:*');
    }
  });

  test('every test-only subpath is declared by a checked package', () => {
    const declared = new Set(
      CHECKED_PACKAGES.flatMap((pkgName) => Object.keys(readPkg(pkgName).exports)),
    );
    expect([...TEST_ONLY_SUBPATHS].filter((subpath) => !declared.has(subpath))).toEqual([]);
  });

  for (const pkgName of CHECKED_PACKAGES) {
    describe(`@inkeep/openknowledge-${pkgName}`, () => {
      test('"." exports has default → ./dist/*.mjs', () => {
        const pkgExports = readPkg(pkgName).exports;
        const dot = pkgExports['.'];
        expect(dot?.default).toMatch(/^\.\/dist\/.+\.mjs$/);
      });

      test('"." exports must NOT carry the `node` condition (would break packaged Electron main)', () => {
        const pkgExports = readPkg(pkgName).exports;
        const dot = pkgExports['.'];
        expect(
          dot?.node,
          `${pkgName} exports["."]: node condition resolves to TS source at packaged Electron main runtime`,
        ).toBeUndefined();
      });

      test('every PROD subpath that has `development` must also have `default` → dist (no half-built exports)', () => {
        const pkgExports = readPkg(pkgName).exports;
        for (const subpath of Object.keys(pkgExports)) {
          if (TEST_ONLY_SUBPATHS.has(subpath)) continue;
          const entry = pkgExports[subpath];
          if (!entry?.development) continue;
          expect(
            entry.default,
            `${pkgName} exports["${subpath}"] missing default → dist mapping`,
          ).toMatch(/^\.\/dist\/.+\.mjs$/);
          expect(
            entry.node,
            `${pkgName} exports["${subpath}"] must NOT have the node condition`,
          ).toBeUndefined();
        }
      });

      const testOnlySubpaths = Object.keys(readPkg(pkgName).exports).filter((subpath) =>
        TEST_ONLY_SUBPATHS.has(subpath),
      );
      if (testOnlySubpaths.length > 0) {
        test('every test-only subpath points at source, never a dist file it is not built into', () => {
          const pkgExports = readPkg(pkgName).exports;
          for (const subpath of testOnlySubpaths) {
            const entry = pkgExports[subpath];
            expect(
              entry?.default,
              `${pkgName} exports["${subpath}"] test-only default must resolve to source`,
            ).toMatch(/^\.\/src\/.+\.ts$/);
            expect(
              entry?.node,
              `${pkgName} exports["${subpath}"] must NOT have the node condition`,
            ).toBeUndefined();
          }
        });
      }
    });
  }
});

describe('app test-support exports', () => {
  test('keep source-only conditions aligned', () => {
    const testSupportExports = Object.entries(readPkg('app').exports).filter(([subpath]) =>
      subpath.startsWith('./test-support/'),
    );
    expect(testSupportExports.length).toBeGreaterThan(0);
    for (const [subpath, entry] of testSupportExports) {
      expect(Object.keys(entry), `app exports["${subpath}"] condition order`).toEqual([
        '@inkeep/source',
        'development',
        'types',
        'default',
      ]);
      for (const condition of ['development', 'types', 'default'] as const) {
        expect(entry[condition], `app exports["${subpath}"] source vs ${condition}`).toBe(
          entry['@inkeep/source'],
        );
      }
    }
  });
});
