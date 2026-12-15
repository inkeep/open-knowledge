import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = fileURLToPath(new URL('..', import.meta.url));
const appRoot = join(desktopRoot, '..', 'app');
const rendererOutDir = join(desktopRoot, 'out', 'renderer');

function runNode(label, args) {
  const result = spawnSync(process.execPath, args, { cwd: appRoot, stdio: 'inherit' });
  if (result.error !== undefined)
    throw new Error(`${label} did not start: ${result.error.message}`, { cause: result.error });
  if (result.signal !== null) throw new Error(`${label} was stopped by ${result.signal}`);
  if (result.status !== 0) throw new Error(`${label} exited with status ${result.status}`);
}

function viteCli() {
  const manifestPath = createRequire(join(appRoot, 'package.json')).resolve('vite/package.json');
  const { bin } = JSON.parse(readFileSync(manifestPath, 'utf8'));
  return join(dirname(manifestPath), typeof bin === 'string' ? bin : bin.vite);
}

function removeSourceMaps(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith('.map')) rmSync(join(entry.parentPath, entry.name));
  }
}

runNode('copy-excalidraw-assets', [join(appRoot, 'scripts', 'copy-excalidraw-assets.mjs')]);
runNode('vite build', [
  viteCli(),
  'build',
  '--base=/',
  '--outDir',
  rendererOutDir,
  '--emptyOutDir',
]);
rmSync(join(rendererOutDir, '.vite'), { recursive: true, force: true });
removeSourceMaps(rendererOutDir);
runNode('check-dev-harness-absent', [
  join(appRoot, 'scripts', 'check-dev-harness-absent.mjs'),
  '--dist',
  rendererOutDir,
]);
