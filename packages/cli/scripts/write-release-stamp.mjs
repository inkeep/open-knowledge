import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PLACEHOLDER_VERSION = '0.0.0-unknown';
export const RELEASE_STAMP = 'release.json';

export function writeReleaseStamp(packageRoot) {
  const { version } = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  const stamp = join(packageRoot, RELEASE_STAMP);
  if (typeof version !== 'string' || version === PLACEHOLDER_VERSION) {
    rmSync(stamp, { force: true });
    return undefined;
  }
  writeFileSync(stamp, `${JSON.stringify({ version })}\n`);
  return version;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const version = writeReleaseStamp(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  console.log(
    version ? `release.json stamped ${version}` : 'release.json not written (development version)',
  );
}
