import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import signSqlite from './sign-sqlite.mjs';

if (process.platform !== 'darwin') throw new Error('The SQLite signing probe requires macOS');
const require = createRequire(import.meta.url);
const electron = require('electron');
const okRoot = fileURLToPath(new URL('../../../', import.meta.url));
const staging = fileURLToPath(new URL('../build/sqlite-staging/native', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'ok-signed-sqlite-'));
try {
  const app = join(scratch, 'SQLiteProbe.app');
  const nativeRoots = [
    join(app, 'Contents/Resources/cli/dist/sqlite-native'),
    join(
      app,
      'Contents/Resources/app.asar.unpacked/node_modules/@inkeep/openknowledge-sqlite-storage/native',
    ),
  ];
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true });
  copyFileSync('/usr/bin/true', join(app, 'Contents/MacOS/probe'));
  writeFileSync(
    join(app, 'Contents/Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>ai.openknowledge.sqlite-sign-probe</string><key>CFBundleExecutable</key><string>probe</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>',
  );
  for (const nativeRoot of nativeRoots) cpSync(staging, nativeRoot, { recursive: true });
  await signSqlite({
    app,
    identity: '-',
    identityValidation: false,
    platform: 'darwin',
    type: 'development',
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    optionsForFile: () => ({ hardenedRuntime: false, timestamp: 'none' }),
  });
  for (const nativeRoot of nativeRoots) {
    execFileSync(
      electron,
      [
        '--conditions=development',
        '--import',
        'tsx',
        join(okRoot, 'packages/node-sqlite-host/scripts/probe-full-server.mjs'),
        nativeRoot,
      ],
      {
        cwd: okRoot,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: 'inherit',
        timeout: 60_000,
      },
    );
  }
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
