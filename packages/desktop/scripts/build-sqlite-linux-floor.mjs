import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FLOOR = { GLIBC: '2.31', GLIBCXX: '3.4.28' };
const MANYLINUX_ARCH = { x64: 'x86_64', arm64: 'aarch64' };
const NODE_ARCH = { x64: 'x64', arm64: 'arm64' };

if (process.platform !== 'linux') {
  throw new Error('The glibc-floor SQLite build only applies to Linux packaging hosts');
}

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = resolve(desktopRoot, '../..');
const storageRoot = join(workspaceRoot, 'packages/sqlite-storage');
const require = createRequire(join(desktopRoot, 'package.json'));
const electron = require('electron');
const runtime = JSON.parse(
  execFileSync(electron, ['-e', 'process.stdout.write(JSON.stringify(process.versions))'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
  }),
);
const arch = process.arch;
const manylinuxArch = MANYLINUX_ARCH[arch];
const nodeArch = NODE_ARCH[arch];
if (manylinuxArch === undefined || nodeArch === undefined) {
  throw new Error(`No glibc-floor build image for linux-${arch}`);
}
const FLOOR_IMAGE =
  process.env.OK_SQLITE_FLOOR_IMAGE ?? `quay.io/pypa/manylinux_2_28_${manylinuxArch}`;
const nodeVersion = readFileSync(join(workspaceRoot, '.node-version'), 'utf8').trim();
const nodeDist = `node-v${nodeVersion}-linux-${nodeArch}`;
const destination = join(storageRoot, 'native', `linux-${arch}-electron-${runtime.modules}`);

const docker = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], {
  encoding: 'utf8',
});
if (docker.status !== 0) {
  throw new Error(
    `docker is required to build the SQLite binding at the glibc floor (${docker.stderr || docker.error?.message || 'docker unavailable'})`,
  );
}

const { uid, gid } = userInfo();
const script = [
  'set -eu',
  `curl -fsSL https://nodejs.org/dist/v${nodeVersion}/${nodeDist}.tar.xz | tar -xJ -C /opt`,
  `export PATH=/opt/${nodeDist}/bin:$PATH`,
  `node scripts/build-native.mjs --runtime=electron --target=${runtime.electron} --abi=${runtime.modules} --arch=${arch}`,
  `chown -R ${uid}:${gid} native`,
].join(' && ');
console.log(
  `[sqlite-floor] building linux-${arch} Electron ${runtime.electron} binding in ${FLOOR_IMAGE}`,
);
execFileSync(
  'docker',
  [
    'run',
    '--rm',
    '-v',
    `${workspaceRoot}:/workspace`,
    '-w',
    '/workspace/packages/sqlite-storage',
    FLOOR_IMAGE,
    'sh',
    '-c',
    script,
  ],
  { stdio: 'inherit' },
);

const binary = join(destination, 'better_sqlite3.node');
if (!existsSync(binary) || !existsSync(join(destination, 'manifest.json'))) {
  throw new Error(`The floor build left no binding at ${destination}`);
}
const required = new Map();
for (const match of readFileSync(binary, 'latin1').matchAll(
  /\b(GLIBCXX|GLIBC)_(\d+\.\d+(?:\.\d+)?)\b/g,
)) {
  const current = required.get(match[1]);
  if (current === undefined || compareVersions(match[2], current) > 0) {
    required.set(match[1], match[2]);
  }
}
for (const [family, ceiling] of Object.entries(FLOOR)) {
  const seen = required.get(family);
  if (seen !== undefined && compareVersions(seen, ceiling) > 0) {
    throw new Error(
      `${binary} requires ${family}_${seen}, above the ${family}_${ceiling} floor; ${FLOOR_IMAGE} no longer matches the packaged app's floor`,
    );
  }
}
console.log(
  `[sqlite-floor] ${binary} requires ${[...required].map(([f, v]) => `${f}_${v}`).join(', ') || 'no versioned glibc symbols'}`,
);

function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
