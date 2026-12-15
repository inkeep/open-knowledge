import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { resolveBuildArgs } from './build.mjs';

const PIN_PATH = new URL('./ci-toolchain.json', import.meta.url);
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const ARCHIVE_PATH = join(ROOT, '.local/ci-native-toolchain/archive.tgz');

export function verifyArchive(bytes, integrity, source) {
  const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (actual !== integrity) {
    throw new Error(
      `NAPI toolchain input failed its pinned SHA-512 check: ${source} holds ${bytes.length} bytes with ${actual}, expected ${integrity}`,
    );
  }
}

export function refreshInstructions(pin) {
  const targetPackage = decodeURIComponent(new URL(pin.url).pathname.split('/-/')[0].slice(1));
  return `refresh ci-toolchain.json: take cliVersion from the @napi-rs/cli entry and version from its @napi-rs/cross-toolchain dependency in pnpm-lock.yaml, then url and integrity from \`npm view ${targetPackage}@<version> dist.tarball dist.integrity\``;
}

function describeSegment(error) {
  if (!(error instanceof Error)) return String(error);
  const nested = (error.errors ?? []).map(describeSegment);
  return [error.message || error.code, ...nested].filter(Boolean).join('; ');
}

export function describeError(error) {
  const messages = [];
  for (let current = error; current !== undefined && current !== null; current = current.cause) {
    messages.push(describeSegment(current));
  }
  return messages.join(': ');
}

export async function fetchArchive({ url, integrity, downloadBoundMs }, destination) {
  const controller = new AbortController();
  const exhausted = new Error(
    `NAPI toolchain download exhausted its ${downloadBoundMs / 1000}s bound: ${url}`,
  );
  const timer = setTimeout(() => controller.abort(exhausted), downloadBoundMs);
  let response;
  let bytes;
  try {
    response = await fetch(url, { signal: controller.signal });
    if (response.ok) bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (controller.signal.aborted) throw exhausted;
    throw new Error(`NAPI toolchain download failed: ${url}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new Error(`NAPI toolchain download failed with HTTP ${response.status}: ${url}`);
  }
  verifyArchive(bytes, integrity, url);
  mkdirSync(dirname(destination), { recursive: true });
  const staged = `${destination}.${randomUUID()}.partial`;
  try {
    writeFileSync(staged, bytes);
    renameSync(staged, destination);
  } finally {
    rmSync(staged, { force: true });
  }
  console.log(`NAPI toolchain input downloaded and verified (${bytes.length} bytes)`);
}

export function installArchive(pin, { archivePath = ARCHIVE_PATH, home = homedir() } = {}) {
  const bytes = readFileSync(archivePath);
  verifyArchive(bytes, pin.integrity, archivePath);
  const require = createRequire(new URL('../package.json', import.meta.url));
  const cliRequire = createRequire(require.resolve('@napi-rs/cli/package.json'));
  const cliVersion = cliRequire('./package.json').version;
  if (cliVersion !== pin.cliVersion) {
    throw new Error(
      `NAPI CLI resolved ${cliVersion}, but the input preparation supports ${pin.cliVersion}; ${refreshInstructions(pin)}`,
    );
  }
  const crossRequire = createRequire(cliRequire.resolve('@napi-rs/cross-toolchain/package.json'));
  const { version } = crossRequire('./package.json');
  if (version !== pin.version) {
    throw new Error(
      `NAPI cross-toolchain resolved ${version}, but its input pin is ${pin.version}; ${refreshInstructions(pin)}`,
    );
  }
  const { Archive } = crossRequire('@napi-rs/tar');
  const {
    xz: { decompressSync },
  } = crossRequire('@napi-rs/lzma');
  const parent = join(home, '.napi-rs/cross-toolchain', pin.version);
  const target = join(parent, pin.target);
  const staging = join(parent, `.ci-${randomUUID()}`);
  const packed = join(staging, 'packed');
  const extracted = join(staging, 'extracted');
  mkdirSync(packed, { recursive: true });
  mkdirSync(extracted);
  try {
    new Archive(gunzipSync(bytes)).unpack(packed);
    const compressed = readFileSync(join(packed, 'package', `${pin.target}.tar.xz`));
    new Archive(decompressSync(compressed)).unpack(extracted);
    if (!existsSync(join(extracted, 'package.json'))) {
      throw new Error(
        'NAPI toolchain input has no completion marker; refusing to start the native build',
      );
    }
    rmSync(target, { recursive: true, force: true });
    renameSync(extracted, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  console.log(
    `NAPI toolchain input verified and installed: ${pin.platform}/${pin.arch} ${pin.target}@${pin.version}`,
  );
}

async function main() {
  const pin = JSON.parse(readFileSync(PIN_PATH, 'utf8'));
  if (process.platform !== pin.platform || process.arch !== pin.arch) {
    throw new Error(
      `NAPI CI input supports ${pin.platform}/${pin.arch}, got ${process.platform}/${process.arch}`,
    );
  }
  const args = resolveBuildArgs({ platform: process.platform, arch: process.arch, release: true });
  const target = args[args.indexOf('--target') + 1];
  if (pin.target !== target)
    throw new Error(
      `NAPI input target ${pin.target} differs from the native build target ${target}`,
    );
  switch (process.argv[2]) {
    case 'fetch': {
      const deadline = Number(process.env.OK_NAPI_INPUT_DEADLINE_MS);
      if (!Number.isSafeInteger(deadline) || deadline <= 0) {
        throw new Error('OK_NAPI_INPUT_DEADLINE_MS must carry the unit job deadline');
      }
      const left = Math.floor(deadline - Date.now());
      if (left <= 0)
        throw new Error('NAPI toolchain download not started: the unit job deadline has passed');
      await fetchArchive(
        { ...pin, downloadBoundMs: Math.min(pin.downloadBoundMs, left) },
        ARCHIVE_PATH,
      );
      return;
    }
    case 'install':
      installArchive(pin);
      return;
    default:
      throw new Error('Expected fetch or install');
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(`::error::${describeError(error)}`);
    process.exitCode = 1;
  }
}
