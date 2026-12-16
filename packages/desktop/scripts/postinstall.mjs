#!/usr/bin/env node
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ensureNodePtySpawnHelperExecutableInNodeModulesSafe,
  shouldEnsureNodePtySpawnHelper,
} from './ensure-node-pty-exec.mjs';

if (shouldEnsureNodePtySpawnHelper()) {
  const spawnHelper = ensureNodePtySpawnHelperExecutableInNodeModulesSafe();
  if (spawnHelper.ok) {
    console.log(
      `[desktop postinstall] node-pty spawn-helper marked executable (${spawnHelper.chmodded.length} file(s))`,
    );
  } else {
    console.warn(
      `[desktop postinstall] could not make node-pty spawn-helper executable: ${spawnHelper.error.message}`,
    );
  }
}

const strict = process.argv.includes('--strict');

if (!strict && process.env.ELECTRON_SKIP_REBUILD === '1') {
  console.log(
    '[desktop postinstall] ELECTRON_SKIP_REBUILD=1, skipping the Electron native-module rebuild',
  );
  process.exit(0);
}

if (!strict && process.env.CI && process.env.ELECTRON_SKIP_REBUILD !== '0') {
  console.log(
    '[desktop postinstall] CI detected, skipping the Electron native-module rebuild ' +
      '(set ELECTRON_SKIP_REBUILD=0 to force).',
  );
  process.exit(0);
}

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STAGED_FOR_ELECTRON_BY_PREPARE_SQLITE = ['better-sqlite3'];
const UNUSED_ARCHIVE_CODECS = ['node-liblzma', '@mongodb-js/zstd'];
const skippedOnThisPlatform =
  process.platform === 'linux' || process.platform === 'win32' ? UNUSED_ARCHIVE_CODECS : [];

function packageRoot(fromRoot, name) {
  return dirname(createRequire(join(fromRoot, 'package.json')).resolve(`${name}/package.json`));
}

async function rebuildNativeModulesForElectron() {
  const builderLib = packageRoot(packageRoot(desktopRoot, 'electron-builder'), 'app-builder-lib');
  const entry = createRequire(join(builderLib, 'package.json')).resolve('@electron/rebuild');
  const { rebuild } = await import(pathToFileURL(entry).href);
  const electronVersion = createRequire(join(desktopRoot, 'package.json'))(
    'electron/package.json',
  ).version;
  console.log(
    `[desktop postinstall] rebuilding native modules for Electron ${electronVersion}, leaving ${STAGED_FOR_ELECTRON_BY_PREPARE_SQLITE.join(', ')} to scripts/prepare-sqlite.mjs`,
  );
  if (skippedOnThisPlatform.length > 0) {
    console.log(
      `[desktop postinstall] not rebuilding ${skippedOnThisPlatform.join(', ')}, which the app does not use on ${process.platform}`,
    );
  }
  const rebuilder = rebuild({
    buildPath: desktopRoot,
    projectRootPath: resolve(desktopRoot, '../..'),
    electronVersion,
    disablePreGypCopy: true,
    ignoreModules: [...STAGED_FOR_ELECTRON_BY_PREPARE_SQLITE, ...skippedOnThisPlatform],
  });
  rebuilder.lifecycle.on('module-found', (name) => {
    console.log(`[desktop postinstall] preparing ${name}`);
  });
  rebuilder.lifecycle.on('module-skip', (name) => {
    console.log(`[desktop postinstall] skipped ${name}`);
  });
  await rebuilder;
}

try {
  await rebuildNativeModulesForElectron();
} catch (err) {
  console.error(
    `[desktop postinstall] rebuilding native modules for Electron failed: ${
      err instanceof Error ? err.message : String(err)
    }`,
  );
  console.error(
    '[desktop postinstall] install the native build toolchain for your platform and rerun `pnpm install`; set ELECTRON_SKIP_REBUILD=1 only when the Electron rebuild is intentionally unnecessary',
  );
  process.exitCode = 1;
}
