import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Map(
  process.argv.slice(2).map((argument) => {
    if (argument === '--use-prebuild') return ['use-prebuild', true];
    const match = /^--(runtime|target|abi|arch)=(.+)$/.exec(argument);
    if (!match) throw new Error(`Unsupported build argument: ${argument}`);
    return [match[1], match[2]];
  }),
);
const runtime = args.get('runtime') ?? 'node';
const target = args.get('target') ?? (runtime === 'node' ? process.versions.node : undefined);
const abi = args.get('abi') ?? (runtime === 'node' ? process.versions.modules : undefined);
const arch = args.get('arch') ?? process.arch;
if (
  (runtime !== 'node' && runtime !== 'electron') ||
  !target ||
  !/^\d+\.\d+\.\d+$/.test(target) ||
  !abi ||
  !/^\d+$/.test(abi) ||
  !['arm64', 'x64'].includes(arch)
)
  throw new Error('A supported runtime, target, ABI and architecture are required');
if (process.platform === 'linux' && arch !== process.arch) {
  throw new Error(`Build the linux-${arch} SQLite binding on a linux-${arch} host`);
}
const source = dirname(require.resolve('better-sqlite3/package.json'));
const version = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).version;
const destination = join(packageRoot, 'native', `${process.platform}-${arch}-${runtime}-${abi}`);
const usePrebuild = args.has('use-prebuild');
const scratch = mkdtempSync(join(tmpdir(), 'ok-sqlite-native-'));
try {
  let binary;
  if (usePrebuild) {
    assert.equal(runtime, 'electron', '--use-prebuild requires --runtime=electron');
    assert.equal(process.platform, 'win32', '--use-prebuild requires a Windows host');
    assert.equal(arch, process.arch, '--use-prebuild requires the running Electron architecture');
    assert.equal(
      process.versions.electron,
      target,
      '--use-prebuild requires the target Electron runtime',
    );
    assert.equal(process.versions.modules, abi, '--use-prebuild requires the target Electron ABI');
    binary = join(source, 'prebuilds', `${process.platform}-${arch}.node`);
    verifyBinding();
    assert.ok(require.cache[binary], `The package did not load its prebuild: ${binary}`);
  } else {
    const nodeAddonApi = dirname(
      createRequire(join(source, 'package.json')).resolve('node-addon-api/package.json'),
    );
    const build = join(scratch, 'better-sqlite3');
    cpSync(source, build, {
      recursive: true,
      dereference: true,
      filter: (path) => {
        const relative = path.slice(source.length + 1).replaceAll('\\', '/');
        return !['build', 'node_modules', 'prebuilds'].some(
          (directory) => relative === directory || relative.startsWith(`${directory}/`),
        );
      },
    });
    cpSync(nodeAddonApi, join(build, 'node_modules/node-addon-api'), {
      recursive: true,
      dereference: true,
    });
    const command = [
      require.resolve('node-gyp/bin/node-gyp.js'),
      'rebuild',
      '--release',
      `--directory=${build}`,
      `--target=${target}`,
      `--arch=${arch}`,
    ];
    if (runtime === 'electron') command.push('--dist-url=https://electronjs.org/headers');
    execFileSync(process.execPath, command, { stdio: 'inherit' });
    binary = join(build, 'build', 'Release', 'better_sqlite3.node');
    if (!existsSync(binary)) throw new Error('Native build produced no SQLite binding');
  }
  const bytes = readFileSync(binary);
  const manifest = {
    runtime,
    target,
    abi,
    arch,
    platform: process.platform,
    version,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  mkdirSync(destination, { recursive: true });
  const pending = join(destination, `better_sqlite3.${process.pid}.node`);
  writeFileSync(pending, bytes, { mode: 0o755, flush: true });
  renameSync(pending, join(destination, 'better_sqlite3.node'));
  if (usePrebuild) verifyBinding(join(destination, 'better_sqlite3.node'));
  writeFileSync(join(destination, 'manifest.json'), `${JSON.stringify(manifest)}\n`, {
    flush: true,
  });
  process.stdout.write(
    `${JSON.stringify({ ...manifest, nativeBinding: join(destination, 'better_sqlite3.node') })}\n`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

function verifyBinding(nativeBinding) {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:', { nativeBinding });
  try {
    assert.equal(db.prepare('SELECT 1 + 1 AS value').get().value, 2);
  } finally {
    db.close();
  }
}
