import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import afterPack, { assertAdHocSealCoversBundle } from '../../scripts/afterPack.mjs';
import signSqlite from '../../scripts/sign-sqlite.mjs';
import { writeHeaderOnlyAsar } from '../support/synthetic-asar.test-helper.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper.ts';
import { expectedBuild, SOUND_ASAR, soundDisk } from './packaged-bundle.test-helper.ts';

vi.mock('@electron/fuses', async (importOriginal) => ({
  ...(await importOriginal()),
  flipFuses: async (electronBinary) => {
    resealAdHoc(`${electronBinary.split('.app')[0]}.app`);
    return 1;
  },
}));

function codesign(args) {
  execFileSync('/usr/bin/codesign', args, { stdio: 'pipe' });
}

function resealAdHoc(app) {
  codesign([
    '--sign',
    '-',
    '--force',
    '--preserve-metadata=entitlements,requirements,flags,runtime',
    '--deep',
    app,
  ]);
}

const roots = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) removeTempDirBestEffort(root);
});

function infoPlist(executable, identifier) {
  return `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${identifier}</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`;
}

function adHocMachO(destination) {
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync('/usr/bin/true', destination);
  codesign(['--sign', '-', '--force', destination]);
}

function executableBundle(bundle, executable, identifier) {
  adHocMachO(join(bundle, 'Contents/MacOS', executable));
  writeFileSync(join(bundle, 'Contents/Info.plist'), infoPlist(executable, identifier));
}

function packedApp() {
  const appOutDir = mkdtempSync(join(tmpdir(), 'ok-after-pack-'));
  roots.push(appOutDir);
  const app = join(appOutDir, 'Fixture.app');
  const frameworks = join(app, 'Contents/Frameworks');
  executableBundle(app, 'Fixture', 'ai.openknowledge.after-pack-test');
  executableBundle(
    join(frameworks, 'Fixture Helper.app'),
    'Fixture Helper',
    'ai.openknowledge.after-pack-test.helper',
  );
  const serverContents = join(frameworks, 'Fixture Server.app/Contents');
  mkdirSync(serverContents, { recursive: true });
  writeFileSync(
    join(serverContents, 'Info.plist'),
    infoPlist('Fixture Helper', 'ai.openknowledge.after-pack-test.server'),
  );
  const resources = join(app, 'Contents/Resources');
  const spawnHelper = join(
    resources,
    'app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper',
  );
  adHocMachO(spawnHelper);
  chmodSync(spawnHelper, 0o644);
  for (const nativeRoot of [
    'cli/dist/sqlite-native',
    'app.asar.unpacked/node_modules/@inkeep/openknowledge-sqlite-storage/native',
  ]) {
    const sqlite = join(resources, nativeRoot, 'darwin-arm64-electron-148');
    adHocMachO(join(sqlite, 'better_sqlite3.node'));
    writeFileSync(
      join(sqlite, 'manifest.json'),
      JSON.stringify({ platform: 'darwin', runtime: 'electron', arch: 'arm64', abi: '148' }),
    );
  }
  for (const file of soundDisk('darwin-arm64')) {
    mkdirSync(dirname(join(resources, file)), { recursive: true });
    writeFileSync(join(resources, file), 'x');
  }
  writeHeaderOnlyAsar(join(resources, 'app.asar'), SOUND_ASAR, {
    'out/main/desktop-build.json': JSON.stringify(expectedBuild),
  });
  writeFileSync(join(resources, 'desktop-build.json'), JSON.stringify(expectedBuild));
  return { appOutDir, app, serverContents };
}

describe.skipIf(process.platform !== 'darwin')('afterPack hands the signer a sealed bundle', () => {
  test('the custom sign hook signs the packed app in a single pass', async () => {
    const { appOutDir, app } = packedApp();
    vi.stubEnv('OK_EXPECTED_DESKTOP_BUILD', JSON.stringify(expectedBuild));
    await afterPack({
      appOutDir,
      electronPlatformName: 'darwin',
      arch: 3,
      packager: { appInfo: { productFilename: 'Fixture' } },
    });
    await expect(
      signSqlite({
        app,
        identity: '-',
        identityValidation: false,
        platform: 'darwin',
        type: 'distribution',
        version: '43.4.0',
        preAutoEntitlements: false,
        preEmbedProvisioningProfile: false,
        optionsForFile: () => ({ hardenedRuntime: true, timestamp: 'none' }),
      }),
    ).resolves.toBeUndefined();
    codesign(['--verify', '--deep', '--strict', app]);
  });

  test('a nested bundle filled in after the ad-hoc seal fails the pre-sign check', () => {
    const { app, serverContents } = packedApp();
    resealAdHoc(app);
    adHocMachO(join(serverContents, 'MacOS/Fixture Helper'));
    expect(() => assertAdHocSealCoversBundle(app)).toThrow(/rejected[\s\S]*Fixture Server\.app/);
  });
});
