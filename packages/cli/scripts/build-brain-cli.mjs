import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function buildCloudBrainCli() {
  const require = createRequire(resolve(cliRoot, 'package.json'));
  execFileSync(process.execPath, [require.resolve('tsdown/run'), '--config', 'tsdown.brain.ts'], {
    cwd: cliRoot,
    stdio: 'inherit',
  });
}
