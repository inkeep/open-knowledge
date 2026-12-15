import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Manifest } from 'vite';

export interface SizeLimitCheck {
  name: string;
  path: string | string[];
  limit: string;
  gzip: true;
}

export interface SizeLimits {
  startup: string;
  allChunks: string;
  css: string;
}

const LIMIT_PATTERN = /^\d+(\.\d+)? ?(B|kB|MB)$/;

export const BUILD_MANIFEST_PATH = 'dist/.vite/manifest.json';
const STARTUP_ENTRY = 'index.html';
export const STARTUP_CHECK_NAME = 'startup JS: index.html entry and its static imports (gzipped)';

export function collectStartupFiles(manifest: Manifest, entryKey: string): string[] {
  if (manifest[entryKey] === undefined) {
    const entries = Object.keys(manifest).filter((key) => manifest[key]?.isEntry === true);
    throw new Error(
      `${entryKey} is not a key of the Vite build manifest. Its entries are: ${entries.join(', ')}.`,
    );
  }
  const visited = new Set<string>();
  const files = new Set<string>();
  const pending = [entryKey];
  while (pending.length > 0) {
    const key = pending.pop();
    if (key === undefined || visited.has(key)) continue;
    visited.add(key);
    const chunk = manifest[key];
    if (chunk === undefined) {
      throw new Error(
        `${key} is statically imported at startup but is not a key of the Vite build manifest.`,
      );
    }
    files.add(chunk.file);
    pending.push(...(chunk.imports ?? []));
  }
  return [...files].sort();
}

export function readBuildManifest(appDir: string): Manifest {
  const manifestPath = join(appDir, BUILD_MANIFEST_PATH);
  if (!existsSync(manifestPath)) {
    throw new Error(
      `${manifestPath} is missing. Build the app first (\`pnpm run build\` in packages/app): \`build.manifest\` in vite.config.ts writes it, and the startup size check reads the ${STARTUP_ENTRY} entry's static imports from it.`,
    );
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
}

function requireLimit(limits: SizeLimits, key: keyof SizeLimits): string {
  const value: unknown = limits[key];
  if (typeof value !== 'string' || !LIMIT_PATTERN.test(value)) {
    throw new Error(
      `limits.${key} must be a size such as '3.40 MB', got ${JSON.stringify(value)}. size-limit passes a check that has no limit, so every check needs one.`,
    );
  }
  return value;
}

export function sizeLimitChecks(appDir: string, limits: SizeLimits): SizeLimitCheck[] {
  const startup = requireLimit(limits, 'startup');
  const allChunks = requireLimit(limits, 'allChunks');
  const css = requireLimit(limits, 'css');
  const startupFiles = collectStartupFiles(readBuildManifest(appDir), STARTUP_ENTRY).map(
    (file) => `dist/${file}`,
  );
  const missing = startupFiles.filter((file) => !existsSync(join(appDir, file)));
  if (missing.length > 0) {
    throw new Error(
      `${BUILD_MANIFEST_PATH} names ${missing.length} startup file(s) that are not in dist/: ${missing.join(', ')}. Rebuild the app so the manifest and dist/ come from one build.`,
    );
  }
  return [
    {
      name: STARTUP_CHECK_NAME,
      path: startupFiles,
      limit: startup,
      gzip: true,
    },
    {
      name: 'all JS chunks combined (gzipped)',
      path: 'dist/assets/*.js',
      limit: allChunks,
      gzip: true,
    },
    {
      name: 'main CSS (gzipped)',
      path: 'dist/assets/index-*.css',
      limit: css,
      gzip: true,
    },
  ];
}
