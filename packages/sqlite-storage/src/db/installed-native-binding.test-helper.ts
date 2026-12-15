import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { z } from 'zod';

export function resolveInstalledNativeBinding(): string {
  const require = createRequire(import.meta.url);
  const packageRoot = dirname(require.resolve('better-sqlite3/package.json'));
  const isMusl =
    process.platform === 'linux' &&
    !z
      .object({ header: z.object({ glibcVersionRuntime: z.string().optional() }) })
      .parse(process.report.getReport()).header.glibcVersionRuntime;
  const target = isMusl ? `linuxmusl-${process.arch}` : `${process.platform}-${process.arch}`;
  const prebuild = join(packageRoot, 'prebuilds', `${target}.node`);
  if (existsSync(prebuild)) return prebuild;
  const debug = join(packageRoot, 'build', 'Debug', 'better_sqlite3.node');
  if (existsSync(debug)) return debug;
  return join(packageRoot, 'build', 'Release', 'better_sqlite3.node');
}
