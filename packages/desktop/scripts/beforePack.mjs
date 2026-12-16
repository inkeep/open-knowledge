import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertSlidevInlined } from './lib/slidev-inline-contract.mjs';
import { BUILDER_ARCH_NAMES } from './sqlite-build-targets.mjs';

const PLATFORM_FLAGS = { darwin: '--mac', win32: '--win', linux: '--linux' };

export default async function beforePack(context) {
  const flag = PLATFORM_FLAGS[context.electronPlatformName];
  const arch = BUILDER_ARCH_NAMES[context.arch];
  if (flag === undefined || arch === undefined) {
    throw new Error(
      `[beforePack] cannot stage SQLite bindings for platform=${context.electronPlatformName} arch=${context.arch}`,
    );
  }
  assertSlidevInlined(fileURLToPath(new URL('..', import.meta.url)));
  const args = [flag, arch === 'universal' ? '--universal' : `--${arch}`];
  console.log(
    `[beforePack] staging Electron SQLite bindings: prepare-sqlite.mjs ${args.join(' ')}`,
  );
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./prepare-sqlite.mjs', import.meta.url)), ...args],
    {
      stdio: 'inherit',
    },
  );
}
