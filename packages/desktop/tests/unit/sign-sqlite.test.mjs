import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import signSqlite, {
  refreshSignedSqliteManifests,
  refreshSqliteManifests,
  withEntitlementFreeExecutables,
  withSignedSqliteManifests,
} from '../../scripts/sign-sqlite.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function packagedBinding(app, nativeRoot, contents, { platform = 'darwin', arch = 'arm64' } = {}) {
  const root = join(app, nativeRoot);
  const directory = join(root, `${platform}-${arch}-electron-148`);
  mkdirSync(directory, { recursive: true });
  const binary = join(directory, 'better_sqlite3.node');
  const manifest = join(directory, 'manifest.json');
  writeFileSync(binary, contents);
  writeFileSync(
    manifest,
    JSON.stringify({
      platform,
      runtime: 'electron',
      arch,
      abi: '148',
      target: '43.4.0',
      version: '12.8.0',
      sha256: 'old',
    }),
  );
  return { nativeRoot: root, directory, binary, manifest };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ok-sqlite-sign-'));
  roots.push(root);
  const app = join(root, 'Fixture.app');
  return {
    app,
    cli: packagedBinding(app, 'Contents/Resources/cli/dist/sqlite-native', 'unsigned cli binary'),
    unpacked: packagedBinding(
      app,
      'Contents/Resources/app.asar.unpacked/node_modules/@inkeep/openknowledge-sqlite-storage/native',
      'unsigned unpacked binary',
    ),
  };
}

function writeInfoPlist(app, executable) {
  writeFileSync(
    join(app, 'Contents/Info.plist'),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>ai.openknowledge.sqlite-sign-test</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
}

function signedEntitlements(path) {
  return execFileSync('/usr/bin/codesign', ['--display', '--entitlements', '-', '--xml', path], {
    encoding: 'utf8',
  });
}

function sha256(contents) {
  return createHash('sha256').update(contents).digest('hex');
}

function manifestHash(binding) {
  return JSON.parse(readFileSync(binding.manifest, 'utf8')).sha256;
}

test('refreshes SQLite only after child signing and before the outer bundle seal', () => {
  const files = fixture();
  const originalOptions = vi.fn(() => ({ hardenedRuntime: true }));
  const options = withSignedSqliteManifests({
    app: files.app,
    identity: 'identity',
    optionsForFile: originalOptions,
  });
  expect(options.identity).toBe('identity');
  expect(options.optionsForFile(files.cli.binary)).toEqual({ hardenedRuntime: true });
  expect(manifestHash(files.cli)).toBe('old');
  expect(manifestHash(files.unpacked)).toBe('old');
  writeFileSync(files.cli.binary, 'signed cli binary');
  writeFileSync(files.unpacked.binary, 'signed unpacked binary');
  expect(options.optionsForFile(files.app)).toEqual({ hardenedRuntime: true });
  expect(manifestHash(files.cli)).toBe(sha256('signed cli binary'));
  expect(manifestHash(files.unpacked)).toBe(sha256('signed unpacked binary'));
  expect(originalOptions.mock.calls).toEqual([[files.cli.binary], [files.app]]);
});

test('a plain executable beside the main one is signed with no entitlements, helpers keep theirs', () => {
  const files = fixture();
  mkdirSync(join(files.app, 'Contents'), { recursive: true });
  writeInfoPlist(files.app, 'Fixture');
  const inherited = { hardenedRuntime: true, entitlements: '/build/inherit.plist' };
  const options = withEntitlementFreeExecutables({
    app: files.app,
    optionsForFile: (filePath) =>
      filePath === files.app
        ? { hardenedRuntime: true, entitlements: '/build/main.plist' }
        : inherited,
  });
  const contents = join(files.app, 'Contents');
  expect(options.optionsForFile(join(contents, 'MacOS/tool'))).toEqual({
    hardenedRuntime: true,
    entitlements: [],
  });
  for (const helper of [
    join(contents, 'MacOS/Fixture'),
    join(contents, 'Frameworks/Fixture Helper.app/Contents/MacOS/Fixture Helper'),
    join(contents, 'Library/LoginItems/Fixture Login.app/Contents/MacOS/Fixture Login'),
    files.cli.binary,
  ]) {
    expect(options.optionsForFile(helper)).toEqual(inherited);
  }
  expect(options.optionsForFile(files.app)).toEqual({
    hardenedRuntime: true,
    entitlements: '/build/main.plist',
  });
});

const RESOURCE_SQLITE_ROOTS = [
  'cli/dist/sqlite-native',
  'app.asar.unpacked/node_modules/@inkeep/openknowledge-sqlite-storage/native',
];

function windowsResources() {
  const root = mkdtempSync(join(tmpdir(), 'ok-sqlite-sign-win-'));
  roots.push(root);
  return join(root, 'resources');
}

test('records the signed digest of every Windows binding and leaves other platforms alone', () => {
  const resources = windowsResources();
  const windows = RESOURCE_SQLITE_ROOTS.flatMap((nativeRoot) =>
    ['x64', 'arm64'].map((arch) =>
      packagedBinding(resources, nativeRoot, 'unsigned', { platform: 'win32', arch }),
    ),
  );
  const darwin = packagedBinding(resources, RESOURCE_SQLITE_ROOTS[0], 'darwin binary');
  for (const binding of windows) writeFileSync(binding.binary, `signed ${binding.directory}`);
  expect(refreshSqliteManifests(resources, 'win32').sort()).toEqual(
    windows.map((binding) => binding.manifest).sort(),
  );
  for (const binding of windows) {
    expect(manifestHash(binding)).toBe(sha256(`signed ${binding.directory}`));
  }
  expect(manifestHash(darwin)).toBe('old');
});

test('refuses a Windows binding whose manifest names another platform, naming the file and fields', () => {
  const resources = windowsResources();
  const bindings = RESOURCE_SQLITE_ROOTS.map((nativeRoot) =>
    packagedBinding(resources, nativeRoot, 'binary', { platform: 'win32', arch: 'x64' }),
  );
  const manifest = JSON.parse(readFileSync(bindings[0].manifest, 'utf8'));
  writeFileSync(bindings[0].manifest, JSON.stringify({ ...manifest, platform: 'darwin' }));
  expect(() => refreshSqliteManifests(resources, 'win32')).toThrow(
    `Packaged SQLite manifest ${bindings[0].manifest} (platform darwin, runtime electron, arch x64, abi 148) does not match its target win32-x64-electron-148`,
  );
});

test('rejects a manifest whose target does not match the packaged directory', () => {
  const files = fixture();
  const manifest = JSON.parse(readFileSync(files.cli.manifest, 'utf8'));
  writeFileSync(files.cli.manifest, JSON.stringify({ ...manifest, arch: 'x64' }));
  expect(() => refreshSignedSqliteManifests(files.app)).toThrow('does not match');
});

test('does not follow a manifest symlink during signing', () => {
  const files = fixture();
  const outside = join(files.cli.nativeRoot, 'outside.json');
  writeFileSync(outside, 'untouched');
  rmSync(files.cli.manifest);
  symlinkSync(outside, files.cli.manifest);
  expect(() => refreshSignedSqliteManifests(files.app)).toThrow('regular files');
  expect(readFileSync(outside, 'utf8')).toBe('untouched');
});

test.each(['cli', 'unpacked'])(
  'refuses to sign when the %s copy has no packaged binding',
  (copy) => {
    const files = fixture();
    rmSync(files[copy].directory, { recursive: true });
    expect(() => refreshSignedSqliteManifests(files.app)).toThrow(
      'No packaged darwin Electron SQLite bindings in',
    );
  },
);

test.skipIf(process.platform !== 'darwin')(
  'the refreshed checksums and macOS bundle seal all survive real signing',
  async () => {
    const files = fixture();
    const executable = join(files.app, 'Contents/MacOS/fixture');
    const tool = join(files.app, 'Contents/MacOS/tool');
    mkdirSync(join(files.app, 'Contents/MacOS'));
    copyFileSync('/usr/bin/true', executable);
    copyFileSync('/usr/bin/true', tool);
    copyFileSync('/usr/bin/true', files.cli.binary);
    copyFileSync('/usr/bin/false', files.unpacked.binary);
    writeInfoPlist(files.app, 'fixture');
    const before = {
      cli: sha256(readFileSync(files.cli.binary)),
      unpacked: sha256(readFileSync(files.unpacked.binary)),
    };
    await signSqlite({
      app: files.app,
      identity: '-',
      identityValidation: false,
      platform: 'darwin',
      type: 'development',
      version: '43.4.0',
      preAutoEntitlements: false,
      preEmbedProvisioningProfile: false,
      optionsForFile: () => ({ hardenedRuntime: false, timestamp: 'none' }),
    });
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', files.app]);
    const after = {
      cli: sha256(readFileSync(files.cli.binary)),
      unpacked: sha256(readFileSync(files.unpacked.binary)),
    };
    expect(after.cli).not.toBe(before.cli);
    expect(after.unpacked).not.toBe(before.unpacked);
    expect(after.unpacked).not.toBe(after.cli);
    expect(manifestHash(files.cli)).toBe(after.cli);
    expect(manifestHash(files.unpacked)).toBe(after.unpacked);
    expect(signedEntitlements(files.app)).toContain('<key>');
    expect(signedEntitlements(files.cli.binary)).toContain('<key>');
    expect(signedEntitlements(tool)).not.toContain('<key>');
  },
);
