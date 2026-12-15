import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  assertPackagedBundle,
  findForbiddenBundlePaths,
  findMissingBundlePaths,
} from '../../scripts/assert-packaged-bundle.mjs';
import { writeHeaderOnlyAsar } from '../support/synthetic-asar.test-helper.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper.ts';
import {
  LIBRARY_NATIVE,
  PACKAGE_NATIVE,
  SOUND_ASAR,
  SOUND_DISK,
} from './packaged-bundle.test-helper.ts';

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTempDirBestEffort(dir);
});

function appPage(base, entry) {
  return [
    '<!doctype html>',
    `<link rel="icon" type="image/svg+xml" href="${base}favicon.svg" />`,
    `<script type="module" crossorigin src="${base}assets/${entry}-Cxa5lGRa.js"></script>`,
    `<link rel="modulepreload" crossorigin href="${base}assets/react-DTzoPBDB.js">`,
    `<link rel="stylesheet" crossorigin href="${base}assets/globals-YKsyiHR-.css">`,
    '<div id="root"></div>',
  ].join('\n');
}

const ABSOLUTE_PAGES = {
  'app/index.html': appPage('/', 'index'),
  'app/uninstall.html': appPage('/', 'uninstall'),
};

function writeTree(root, files, contents) {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), contents[file] ?? 'x');
  }
}

function packResources({ asarFiles, diskFiles, contents = ABSOLUTE_PAGES }) {
  const dir = mkdtempSync(join(tmpdir(), 'ok-packaged-bundle-'));
  tempDirs.push(dir);
  const resources = join(dir, 'Resources');
  mkdirSync(resources, { recursive: true });
  if (asarFiles) writeHeaderOnlyAsar(join(resources, 'app.asar'), asarFiles);
  writeTree(resources, diskFiles, contents);
  return resources;
}

function failureMessage(run) {
  try {
    run();
  } catch (error) {
    return error.message;
  }
  return 'did not throw';
}

const LAYOUT_FIX =
  'Fix the `files` / `extraResources` / `asarUnpack` rules in electron-builder.yml';
const LAYOUT_REMEDY = `${LAYOUT_FIX}.`;
const SCOPED_LAYOUT_REMEDY = `${LAYOUT_FIX} for each entry above that has no remedy of its own.`;
const SOUND_PATHS = [...SOUND_DISK, ...SOUND_ASAR.map((p) => `app.asar/${p}`)];

describe('findForbiddenBundlePaths', () => {
  test('passes a sound bundle', () => {
    expect(findForbiddenBundlePaths(SOUND_PATHS)).toEqual([]);
  });

  test.each([
    ['cli/node_modules/@inkeep/openknowledge-native-config/target/release/CACHEDIR.TAG', 'cargo'],
    ['app.asar/src/main/index.ts', 'outside out/'],
    ['app.asar/tests/e2e/app.e2e.ts', 'outside out/'],
    ['app.asar/electron-builder.linux.yml', 'outside out/'],
    ['app.asar/out/renderer/index.html', 'renderer'],
    ['cli/dist/public/index.html', 'web app'],
    ['app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/public/index.html', 'web app'],
    [`${PACKAGE_NATIVE}/Cargo.toml`, 'non-runtime native-config'],
    [`${PACKAGE_NATIVE}/native-config.fake.node/nested.bin`, 'non-runtime native-config'],
    [`${PACKAGE_NATIVE}/unexpected.node`, 'non-runtime native-config'],
    ['app.asar/node_modules/@inkeep/openknowledge-core/src/index.ts', 'sources'],
    ['app.asar/node_modules/@slidev/types/package.json', 'Slidev'],
    ['app.asar/node_modules/pino/node_modules/@slidev/parser/package.json', 'Slidev'],
    ['app.asar/node_modules/monaco-editor/package.json', 'Slidev'],
    ['app.asar.unpacked/node_modules/@slidev/cli/package.json', 'Slidev'],
    ['slidev-toolchain/node_modules/@slidev/cli/package.json', 'bundled Slidev payload'],
    ['slidev-toolchain/payload.mjs', 'bundled Slidev payload'],
    ['app.asar.unpacked/slidev-toolchain/package.json', 'bundled Slidev payload'],
    ['slidev-plugin/node_modules/@slidev/cli/package.json', 'Slidev plugin files beyond'],
    ['slidev-plugin/.npmrc', 'Slidev plugin files beyond'],
  ])('flags %s', (path, reasonFragment) => {
    const hits = findForbiddenBundlePaths([...SOUND_PATHS, path]);
    expect(hits).toHaveLength(1);
    expect(hits[0].reason).toContain(reasonFragment);
    expect(hits[0].example).toBe(path);
  });
});

describe('findMissingBundlePaths', () => {
  test('passes a sound bundle', () => {
    expect(findMissingBundlePaths(SOUND_PATHS)).toEqual([]);
  });

  test.each([
    [`${PACKAGE_NATIVE}/index.js`, "workspace consumers' native-config loader"],
    [`${PACKAGE_NATIVE}/package.json`, "workspace consumers' native-config manifest"],
    [
      `${PACKAGE_NATIVE}/native-config.linux-x64-gnu.node`,
      "workspace consumers' native-config addon",
    ],
    ['app.asar/package.json', 'app.asar'],
    ['app.asar/out/main/utility/brain-file-admission.js', "main process's brain file check"],
    [
      'app.asar/node_modules/@inkeep/openknowledge-local-brain/dist/brain-file-admission.mjs',
      "brain file check's local-brain entry",
    ],
    [`${LIBRARY_NATIVE}/index.js`, "main process's native-config loader"],
    [`${LIBRARY_NATIVE}/native-config.darwin-arm64.node`, "main process's native-config addon"],
    ['cli/dist/native/index.js', "bundled CLI's native-config loader"],
    ['cli/dist/native/native-config.linux-x64-gnu.node', "bundled CLI's native-config addon"],
    ['cli/dist/imported-folder-check-worker.mjs', "bundled CLI's imported folder check worker"],
    ['locales/en/messages.json', "main process's compiled menu catalog"],
    ['slidev-runner/native-preview.mjs', "cloud slide compiler's runner script"],
    ['slidev-runner/slidev-path.mjs', "runner's Slidev path helper"],
    ['slidev-runner/verify.mjs', 'Slidev payload verifier'],
    ['slidev-plugin/package.json', "Slidev plugin's npm manifest"],
    ['slidev-plugin/package-lock.json', "Slidev plugin's npm lockfile"],
    ['slidev-plugin/payload.mjs', "Slidev plugin's payload entry"],
    ['app/index.html', "app's main page"],
    ['app/uninstall.html', "app's uninstall page"],
    ['LICENSE', "About panel's LICENSE"],
    ['THIRD_PARTY_NOTICES.md', "About panel's THIRD_PARTY_NOTICES.md"],
  ])('reports a bundle without %s', (dropped, reasonFragment) => {
    const missing = findMissingBundlePaths(SOUND_PATHS.filter((p) => p !== dropped));
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain(reasonFragment);
  });

  test('reports an addon left inside app.asar instead of unpacked', () => {
    const packedAddon = SOUND_PATHS.map((p) =>
      p.endsWith('.darwin-arm64.node') ? p.replace('app.asar.unpacked/', 'app.asar/') : p,
    );
    expect(findMissingBundlePaths(packedAddon)).toEqual([
      "the main process's native-config addon, unpacked",
    ]);
  });
});

describe('assertPackagedBundle', () => {
  test('passes a packed bundle laid out the way its processes and About panel expect', () => {
    const resources = packResources({ asarFiles: SOUND_ASAR, diskFiles: SOUND_DISK });
    expect(() => assertPackagedBundle(resources)).not.toThrow();
  });

  test('fails a packed bundle on dead weight inside app.asar and beside it', () => {
    const resources = packResources({
      asarFiles: [...SOUND_ASAR, 'out/renderer/index.html', 'tests/e2e/app.e2e.ts'],
      diskFiles: [...SOUND_DISK, 'cli/dist/public/index.html'],
    });
    const message = failureMessage(() => assertPackagedBundle(resources));
    expect(message).toMatch(
      /Resources\/app\.asar\/tests[\s\S]*out\/renderer\/index\.html[\s\S]*cli\/dist\/public\/index\.html/,
    );
    expect(message).not.toMatch(/^ {4}/m);
    expect(message.split('\n').at(-1)).toBe(LAYOUT_REMEDY);
  });

  test('fails a bundle whose runner verifier shipped without the runner script', () => {
    const resources = packResources({
      asarFiles: SOUND_ASAR,
      diskFiles: SOUND_DISK.filter((p) => p !== 'slidev-runner/native-preview.mjs'),
    });
    const message = failureMessage(() => assertPackagedBundle(resources));
    expect(message).toMatch(/lacks the cloud slide compiler's runner script/);
    expect(message.split('\n').at(-1)).toBe(LAYOUT_REMEDY);
  });

  test('fails a bundle that still ships the Slidev payload instead of downloading it', () => {
    const resources = packResources({
      asarFiles: SOUND_ASAR,
      diskFiles: [
        ...SOUND_DISK,
        'slidev-toolchain/payload.mjs',
        'slidev-toolchain/node_modules/@slidev/cli/package.json',
      ],
    });
    const message = failureMessage(() => assertPackagedBundle(resources));
    expect(message).toMatch(/carries a bundled Slidev payload[^\n]*2 path\(s\)/);
    expect(message.split('\n').at(-1)).toBe(LAYOUT_REMEDY);
  });

  test.each(['app/index.html', 'app/uninstall.html'])(
    'fails a packed bundle whose %s loads its assets relative to the page',
    (page) => {
      const resources = packResources({
        asarFiles: SOUND_ASAR,
        diskFiles: SOUND_DISK,
        contents: { ...ABSOLUTE_PAGES, [page]: appPage('./', 'index') },
      });
      const message = failureMessage(() => assertPackagedBundle(resources));
      expect(message).toContain(
        `carries an app bundle built with a relative base: Resources/${page} names 4 asset address(es) relative to the page, e.g. ./favicon.svg`,
      );
      expect(message.split('\n').at(-1)).toMatch(
        /^ {4}Run `pnpm run build:desktop` before packaging/,
      );
      expect(message).not.toContain(LAYOUT_FIX);
    },
  );

  test('fails a packed bundle that has no app bundle, as when the desktop build did not run', () => {
    const resources = packResources({
      asarFiles: SOUND_ASAR,
      diskFiles: SOUND_DISK.filter((p) => !p.startsWith('app/')),
    });
    const message = failureMessage(() => assertPackagedBundle(resources));
    expect(message).toMatch(/lacks the app's main page[\s\S]*lacks the app's uninstall page/);
    expect(message.split('\n').at(-1)).toMatch(
      /^ {4}Run `pnpm run build:desktop` before packaging/,
    );
    expect(message).not.toContain(LAYOUT_FIX);
  });

  test.each([
    ['a scheme', '<link rel="preconnect" href="https://fonts.example.com/inter.css">'],
    ['a data address', '<link rel="icon" href="data:image/svg+xml,%3Csvg%3E">'],
    ['a protocol-relative address', '<script src="//cdn.example.com/x.js"></script>'],
    ['an anchor', '<a href="#main"></a>'],
    ['an empty address', '<a href=""></a>'],
  ])('passes a packed bundle whose page also names %s', (_form, element) => {
    const resources = packResources({
      asarFiles: SOUND_ASAR,
      diskFiles: SOUND_DISK,
      contents: { ...ABSOLUTE_PAGES, 'app/index.html': `${appPage('/', 'index')}\n${element}` },
    });
    expect(() => assertPackagedBundle(resources)).not.toThrow();
  });

  test.each(['./assets/x.js', 'assets/x.js'])(
    'fails a packed bundle whose page names the page-relative address %s',
    (address) => {
      const resources = packResources({
        asarFiles: SOUND_ASAR,
        diskFiles: SOUND_DISK,
        contents: {
          ...ABSOLUTE_PAGES,
          'app/index.html': `${appPage('/', 'index')}\n<script type="module" src="${address}"></script>`,
        },
      });
      expect(failureMessage(() => assertPackagedBundle(resources))).toContain(
        `carries an app bundle built with a relative base: Resources/app/index.html names 1 asset address(es) relative to the page, e.g. ${address}`,
      );
    },
  );

  test('fails a bundle with no app.asar', () => {
    const resources = packResources({ diskFiles: SOUND_DISK });
    const message = failureMessage(() => assertPackagedBundle(resources));
    expect(message).toMatch(/lacks app\.asar with its package\.json/);
    expect(message.split('\n').at(-1)).toBe(LAYOUT_REMEDY);
  });

  test('names the dependency edge, not electron-builder.yml, for a packed Slidev closure', () => {
    const resources = packResources({
      asarFiles: [...SOUND_ASAR, 'node_modules/@slidev/types/package.json'],
      diskFiles: SOUND_DISK,
    });
    const message = failureMessage(() => assertPackagedBundle(resources));
    expect(message).toContain('Slidev package closure');
    expect(message).toContain('e.g. Resources/app.asar/node_modules/@slidev/types');
    expect(message.split('\n').at(-1)).toMatch(/^ {4}A production dependency edge packs it/);
    expect(message).toContain(
      'pnpm --filter @inkeep/open-knowledge-desktop --fail-if-no-match why --prod "@slidev/*" monaco-editor',
    );
    expect(message).not.toContain(LAYOUT_FIX);
  });

  test('keeps the electron-builder.yml remedy when a layout problem comes with the Slidev closure', () => {
    const resources = packResources({
      asarFiles: [
        ...SOUND_ASAR,
        'node_modules/@slidev/types/package.json',
        'out/renderer/index.html',
      ],
      diskFiles: SOUND_DISK,
    });
    const message = failureMessage(() => assertPackagedBundle(resources));
    expect(message).toContain('why --prod "@slidev/*" monaco-editor');
    expect(message.split('\n').at(-1)).toBe(SCOPED_LAYOUT_REMEDY);
  });
});
