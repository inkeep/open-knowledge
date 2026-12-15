#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const CACHE_KEY_FILE = 'turbo-cache-key.json';

function pinnedPackageManager(root = OK_ROOT) {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')).packageManager;
}

export function cacheKey(
  { platform, arch, version } = process,
  packageManager = pinnedPackageManager(),
) {
  return { platform, arch, node: version, packageManager };
}

export function writeCacheKey(root = OK_ROOT, proc = process) {
  const key = cacheKey(proc, pinnedPackageManager(root));
  const path = join(root, CACHE_KEY_FILE);
  writeFileSync(path, `${JSON.stringify(key)}\n`);
  return { path, key };
}

if (import.meta.main) {
  const { path, key } = writeCacheKey();
  console.log(`turbo cache key ${JSON.stringify(key)} -> ${path}`);
}
