import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import {
  listAsarHeaderPaths,
  MAX_ASAR_HEADER_BYTES,
  readAsarHeader,
} from '../../scripts/lib/asar-header.mjs';
import { writeSyntheticAsar } from '../support/synthetic-asar.test-helper.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '../..');
const packageDirInput = process.env.OK_WIN_PACKAGE_DIR?.trim() ?? '';
const packageDir = packageDirInput === '' ? null : resolve(desktopRoot, packageDirInput);
const packageDirRequired = process.env.OK_WIN_PACKAGE_REQUIRED === '1';

const WIN32_ARCHES = ['win32-x64', 'win32-arm64'] as const;

const PE_MACHINE: Record<(typeof WIN32_ARCHES)[number], number> = {
  'win32-x64': 0x8664,
  'win32-arm64': 0xaa64,
};

const CONPTY_FILES = [
  'conpty.node',
  'conpty_console_list.node',
  'conpty/conpty.dll',
  'conpty/OpenConsole.exe',
] as const;

function peFormatError(binary: Buffer): string | null {
  if (binary.length < 0x40 || binary.readUInt16LE(0) !== 0x5a4d) return 'missing MZ magic';
  const peOffset = binary.readUInt32LE(0x3c);
  if (peOffset + 6 > binary.length || binary.readUInt32LE(peOffset) !== 0x4550) {
    return 'missing PE signature';
  }
  return null;
}

function peMachineType(binary: Buffer): number {
  const formatError = peFormatError(binary);
  if (formatError !== null) throw new Error(`not a PE image: ${formatError}`);
  return binary.readUInt16LE(binary.readUInt32LE(0x3c) + 4);
}

const OPTIONAL_HEADER_MAGIC = { pe32: 0x10b, pe32Plus: 0x20b } as const;
const SECURITY_DIRECTORY_INDEX = 4;

function hasEmbeddedSignature(binary: Buffer): boolean {
  peMachineType(binary);
  const optionalHeader = binary.readUInt32LE(0x3c) + 24;
  const magic = binary.readUInt16LE(optionalHeader);
  const rvaCountOffset =
    magic === OPTIONAL_HEADER_MAGIC.pe32Plus
      ? optionalHeader + 108
      : magic === OPTIONAL_HEADER_MAGIC.pe32
        ? optionalHeader + 92
        : null;
  if (rvaCountOffset === null) {
    throw new Error(`not a PE image: unknown optional header magic 0x${magic.toString(16)}`);
  }
  if (binary.readUInt32LE(rvaCountOffset) <= SECURITY_DIRECTORY_INDEX) return false;
  const securityDirectory = rvaCountOffset + 4 + SECURITY_DIRECTORY_INDEX * 8;
  return binary.readUInt32LE(securityDirectory + 4) > 0;
}

function syntheticPe(machine: number): Buffer {
  const buffer = Buffer.alloc(0x90);
  buffer.writeUInt16LE(0x5a4d, 0);
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.writeUInt32LE(0x4550, 0x80);
  buffer.writeUInt16LE(machine, 0x84);
  return buffer;
}

function syntheticImage(magic: number, signatureBytes: number): Buffer {
  const optionalHeader = 0x80 + 24;
  const pe32Plus = magic === OPTIONAL_HEADER_MAGIC.pe32Plus;
  const numberOfRvaAndSizes = optionalHeader + (pe32Plus ? 108 : 92);
  const certificateTable = optionalHeader + (pe32Plus ? 144 : 128);
  const buffer = Buffer.alloc(numberOfRvaAndSizes + 4 + 16 * 8);
  buffer.writeUInt16LE(0x5a4d, 0);
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.writeUInt32LE(0x4550, 0x80);
  buffer.writeUInt16LE(PE_MACHINE['win32-x64'], 0x84);
  buffer.writeUInt16LE(magic, optionalHeader);
  buffer.writeUInt32LE(16, numberOfRvaAndSizes);
  buffer.writeUInt32LE(signatureBytes === 0 ? 0 : buffer.length, certificateTable);
  buffer.writeUInt32LE(signatureBytes, certificateTable + 4);
  return buffer;
}

function walkFiles(root: string): string[] {
  const found: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) visit(path, rel);
      else if (entry.isFile()) found.push(rel);
    }
  };
  visit(root, '');
  return found.sort();
}

const fixtureDirs: string[] = [];
afterEach(() => {
  for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Windows package native guard helpers', () => {
  test('extracts the PE machine word for both shipped architectures', () => {
    expect(peMachineType(syntheticPe(0x8664))).toBe(0x8664);
    expect(peMachineType(syntheticPe(0xaa64))).toBe(0xaa64);
  });

  test('rejects non-PE bytes instead of returning a garbage machine word', () => {
    expect(() => peMachineType(Buffer.from('ELF-not-PE'))).toThrow(/MZ magic/);
    const mzOnly = Buffer.alloc(0x90);
    mzOnly.writeUInt16LE(0x5a4d, 0);
    mzOnly.writeUInt32LE(0x80, 0x3c);
    expect(() => peMachineType(mzOnly)).toThrow(/PE signature/);
  });

  test.each([
    ['PE32+', OPTIONAL_HEADER_MAGIC.pe32Plus],
    ['PE32', OPTIONAL_HEADER_MAGIC.pe32],
  ])('reads the Authenticode certificate table of a %s image', (_format, magic) => {
    expect(hasEmbeddedSignature(syntheticImage(magic, 0x2a8))).toBe(true);
    expect(hasEmbeddedSignature(syntheticImage(magic, 0))).toBe(false);
  });

  test('rejects an image whose optional header is neither PE32 nor PE32+', () => {
    expect(() => hasEmbeddedSignature(syntheticImage(0x107, 0x2a8))).toThrow(/optional header/);
  });

  test('walks nested package trees and reports files only, as relative paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-win-native-guard-'));
    fixtureDirs.push(root);
    const nested = join(root, 'prebuilds', 'win32-x64', 'conpty');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'conpty.dll'), 'pe');
    writeFileSync(join(root, 'package.json'), '{}');
    expect(walkFiles(root)).toEqual(['package.json', 'prebuilds/win32-x64/conpty/conpty.dll']);
  });

  test('lists every entry of an asar header, including directories', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-win-native-guard-asar-'));
    fixtureDirs.push(root);
    const asar = join(root, 'app.asar');
    writeSyntheticAsar(asar, {
      files: {
        node_modules: {
          files: {
            'node-pty': {
              files: {
                third_party: { files: { 'winpty.cc': { size: 1, offset: '0' } } },
                'package.json': { size: 2, offset: '1' },
              },
            },
          },
        },
      },
    });
    expect(listAsarHeaderPaths(readAsarHeader(asar))).toEqual([
      'node_modules',
      'node_modules/node-pty',
      'node_modules/node-pty/package.json',
      'node_modules/node-pty/third_party',
      'node_modules/node-pty/third_party/winpty.cc',
    ]);
  });

  test('rejects an asar header length above the shared allocation bound', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-win-native-guard-asar-bound-'));
    fixtureDirs.push(root);
    const asar = join(root, 'app.asar');
    const prefix = Buffer.alloc(16);
    prefix.writeUInt32LE(MAX_ASAR_HEADER_BYTES + 1, 12);
    writeFileSync(asar, prefix);

    expect(() => readAsarHeader(asar)).toThrow(/implausible asar header length/);
  });
});

describe('Windows package native guard lane visibility', () => {
  test('reports whether OK_WIN_PACKAGE_DIR enabled the assertive lane', () => {
    if (packageDir === null) {
      expect(packageDirRequired, 'OK_WIN_PACKAGE_DIR is required for this package lane').toBe(
        false,
      );
      console.log(
        '[windows-package-native-guards] OK_WIN_PACKAGE_DIR is unset — packaged-artifact assertions skipped',
      );
      return;
    }
    console.log(`[windows-package-native-guards] checking ${packageDir}`);
    expect(packageDirInput).not.toBe('');
  });
});

describe.skipIf(packageDir === null)('packaged Windows signing coverage', () => {
  const root = packageDir ?? '';
  const loadable =
    packageDir === null ? [] : walkFiles(root).filter((file) => /\.(exe|node)$/i.test(file));
  const isSigned = (file: string): boolean => hasEmbeddedSignature(readFileSync(join(root, file)));
  const appExecutables = loadable.filter((file) => !file.includes('/') && file.endsWith('.exe'));
  const appSigned = appExecutables.length > 0 && appExecutables.every(isSigned);

  test('control: the package carries a top-level app executable and native addons', () => {
    expect(appExecutables, 'no top-level .exe in the package').not.toEqual([]);
    expect(
      loadable.filter((file) => file.endsWith('.node')).length,
      'no .node addons in the package',
    ).toBeGreaterThan(0);
  });

  test('every executable and native addon in the package is a Windows PE image', () => {
    const foreign = loadable
      .map((file) => ({ file, problem: peFormatError(readFileSync(join(root, file))) }))
      .filter(({ problem }) => problem !== null);
    expect(foreign, 'non-Windows binaries in the Windows package').toEqual([]);
  });

  test.skipIf(!appSigned)(
    'a package whose app executable is signed embeds a signature in every executable and native addon',
    () => {
      expect(loadable.filter((file) => !isSigned(file))).toEqual([]);
    },
  );
});

describe.skipIf(packageDir === null)('packaged Windows SQLite bindings', () => {
  test.each([
    'cli/dist/sqlite-native',
    'app.asar.unpacked/node_modules/@inkeep/openknowledge-sqlite-storage/native',
  ])('every win32 manifest under %s records the digest of the binding beside it', (relative) => {
    const root = join(packageDir ?? '', 'resources', relative);
    const targets = readdirSync(root).filter((name) =>
      /^win32-(arm64|x64)-electron-\d+$/.test(name),
    );
    expect(targets, `no win32 SQLite binding under ${relative}`).not.toEqual([]);
    const stale = targets.filter((target) => {
      const manifest = JSON.parse(readFileSync(join(root, target, 'manifest.json'), 'utf8'));
      const binding = readFileSync(join(root, target, 'better_sqlite3.node'));
      return manifest.sha256 !== createHash('sha256').update(binding).digest('hex');
    });
    expect(stale, 'SQLite native binding failed integrity verification').toEqual([]);
  });
});

describe.skipIf(packageDir === null)('packaged Windows node-pty payload', () => {
  const nodePtyUnpackedRoot = join(
    packageDir ?? '',
    'resources',
    'app.asar.unpacked',
    'node_modules',
    'node-pty',
  );
  const appAsarPath = join(packageDir ?? '', 'resources', 'app.asar');

  test('control: package dir carries an unpacked node-pty tree and an app.asar (a wrong dir cannot pass vacuously)', () => {
    expect(existsSync(nodePtyUnpackedRoot), `no unpacked node-pty at ${nodePtyUnpackedRoot}`).toBe(
      true,
    );
    expect(existsSync(appAsarPath), `no app.asar at ${appAsarPath}`).toBe(true);
    expect(
      walkFiles(nodePtyUnpackedRoot).length,
      'unpacked node-pty tree is empty',
    ).toBeGreaterThan(0);
  });

  test.each(WIN32_ARCHES)(
    '%s prebuild ships arch-correct PE addons with the ConPTY pair beside them',
    (arch) => {
      const archDir = join(nodePtyUnpackedRoot, 'prebuilds', arch);
      for (const name of CONPTY_FILES) {
        const file = join(archDir, name);
        expect(existsSync(file), `missing ${arch}/${name}`).toBe(true);
        expect(peMachineType(readFileSync(file)), `${arch}/${name}: PE machine word`).toBe(
          PE_MACHINE[arch],
        );
      }
    },
  );

  test('unpacked tree carries no debug symbols, foreign prebuilds, or native-build output', () => {
    const offenders = walkFiles(nodePtyUnpackedRoot).filter(
      (file) =>
        file.endsWith('.pdb') ||
        /^(build|third_party)\//.test(file) ||
        (file.startsWith('prebuilds/') && !file.startsWith('prebuilds/win32-')),
    );
    expect(offenders, `pruned paths shipped: ${offenders.slice(0, 10).join(', ')}`).toEqual([]);
  });

  test('app.asar carries node-pty but none of the pruned trees', () => {
    const entries = listAsarHeaderPaths(readAsarHeader(appAsarPath));
    const nodePtyEntries = entries.filter((entry) => entry.startsWith('node_modules/node-pty/'));
    expect(nodePtyEntries.length, 'node-pty absent from app.asar').toBeGreaterThan(0);
    const offenders = nodePtyEntries.filter(
      (entry) =>
        entry.endsWith('.pdb') ||
        /^node_modules\/node-pty\/(build|third_party)(\/|$)/.test(entry) ||
        /^node_modules\/node-pty\/prebuilds\/(?!win32-)/.test(entry),
    );
    expect(offenders, `pruned paths inside app.asar: ${offenders.slice(0, 10).join(', ')}`).toEqual(
      [],
    );
  });

  test('conout worker and its CJS resolution anchors are on the real filesystem', () => {
    for (const rel of [
      'lib/worker/conoutSocketWorker.js',
      'lib/shared/conout.js',
      'package.json',
    ]) {
      expect(
        existsSync(join(nodePtyUnpackedRoot, rel)),
        `missing unpacked node-pty/${rel} — the ConPTY conout worker runs on a worker thread, which cannot load from inside an asar`,
      ).toBe(true);
    }
  });

  test('unpacked node-pty payload stays inside the size budget', () => {
    const bytes = walkFiles(nodePtyUnpackedRoot).reduce(
      (sum, rel) => sum + statSync(join(nodePtyUnpackedRoot, rel)).size,
      0,
    );
    expect(
      bytes,
      'unpacked node-pty exceeds the ~4 MB payload budget — a shipped .pdb or third_party/ tree adds megabytes',
    ).toBeLessThanOrEqual(4 * 1024 * 1024);
  });
});
