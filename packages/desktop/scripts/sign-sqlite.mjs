import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const SQLITE_NATIVE_ROOTS = [
  'cli/dist/sqlite-native',
  'app.asar.unpacked/node_modules/@inkeep/openknowledge-sqlite-storage/native',
];
const TIMESTAMP_RETRY_DELAYS_MS = [30_000, 60_000];
const TIMESTAMP_DIAGNOSTIC =
  /^(.+): (?:A timestamp was expected but was not found|The timestamp service is not available)\.?$/;

export function refreshSqliteManifests(resourcesPath, platform) {
  const targetName = new RegExp(`^${platform}-(arm64|x64)-electron-\\d+$`);
  const targets = SQLITE_NATIVE_ROOTS.flatMap((relative) => {
    const root = join(resourcesPath, relative);
    const entries = readdirSync(root, { withFileTypes: true }).filter((entry) =>
      targetName.test(entry.name),
    );
    if (entries.length === 0) {
      throw new Error(`No packaged ${platform} Electron SQLite bindings in ${root}`);
    }
    return entries.map((entry) => ({ entry, root }));
  });
  return targets.map(({ entry, root }) => {
    const directory = join(root, entry.name);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error(`Packaged SQLite target ${directory} must be a regular directory`);
    }
    const manifestPath = join(directory, 'manifest.json');
    const binaryPath = join(directory, 'better_sqlite3.node');
    for (const path of [manifestPath, binaryPath]) {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Packaged SQLite binding and manifest must be regular files: ${path}`);
      }
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (
      manifest.platform !== platform ||
      manifest.runtime !== 'electron' ||
      `${platform}-${manifest.arch}-electron-${manifest.abi}` !== entry.name
    ) {
      throw new Error(
        `Packaged SQLite manifest ${manifestPath} (platform ${manifest.platform}, runtime ${manifest.runtime}, arch ${manifest.arch}, abi ${manifest.abi}) does not match its target ${entry.name}`,
      );
    }
    manifest.sha256 = createHash('sha256').update(readFileSync(binaryPath)).digest('hex');
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return manifestPath;
  });
}

export function refreshSignedSqliteManifests(appPath) {
  refreshSqliteManifests(join(appPath, 'Contents', 'Resources'), 'darwin');
}

export function withSignedSqliteManifests(options) {
  return {
    ...options,
    optionsForFile(filePath) {
      if (resolve(filePath) === resolve(options.app)) refreshSignedSqliteManifests(options.app);
      return options.optionsForFile?.(filePath);
    },
  };
}

function mainExecutableName(appPath) {
  const plist = readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8');
  return plist.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/)[1];
}

export function withEntitlementFreeExecutables(options) {
  const executables = join(resolve(options.app), 'Contents', 'MacOS');
  return {
    ...options,
    optionsForFile(filePath) {
      const fileOptions = options.optionsForFile(filePath);
      const path = resolve(filePath);
      if (dirname(path) !== executables || basename(path) === mainExecutableName(options.app)) {
        return fileOptions;
      }
      return { ...fileOptions, entitlements: [] };
    },
  };
}

function isTimestampFailure(error) {
  if (
    !(error instanceof Error) ||
    typeof error.cmd !== 'string' ||
    !error.cmd.startsWith('codesign --sign ')
  ) {
    return false;
  }
  const commandEcho = `Command failed: ${error.cmd}\n`;
  if (!error.message.startsWith(commandEcho)) return false;

  const diagnosticLines = error.message.slice(commandEcho.length).split(/\r?\n/);
  return diagnosticLines.some((line) => {
    const match = TIMESTAMP_DIAGNOSTIC.exec(line);
    return match !== null && error.cmd.endsWith(` ${match[1]}`);
  });
}

export default async function signSqlite(options) {
  const { signAsync } = await import('@electron/osx-sign');
  const signingOptions = withEntitlementFreeExecutables(withSignedSqliteManifests(options));
  for (const [retryIndex, delayMs] of TIMESTAMP_RETRY_DELAYS_MS.entries()) {
    try {
      await signAsync(signingOptions);
      return;
    } catch (error) {
      if (!isTimestampFailure(error)) throw error;
    }
    console.warn(
      `[sign-sqlite] Apple timestamp failure. Starting signing attempt ${retryIndex + 2} in ${delayMs / 1000}s.`,
    );
    await delay(delayMs);
  }
  await signAsync(signingOptions);
}
