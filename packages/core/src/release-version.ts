import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const RELEASE_VERSION_FILE = 'release.json';

function readVersionFile(path: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim() !== ''
      ? parsed.version.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export function readReleaseVersion(
  env: NodeJS.ProcessEnv = process.env,
  entry?: string,
  resourcesPath: string | undefined = (process as { resourcesPath?: string }).resourcesPath,
): string | undefined {
  const fromEnv = env.OK_RELEASE_VERSION?.trim();
  if (fromEnv) return fromEnv;
  const candidates = [
    ...(entry ? [join(dirname(entry), '..', RELEASE_VERSION_FILE)] : []),
    ...(resourcesPath ? [join(resourcesPath, 'cli', RELEASE_VERSION_FILE)] : []),
  ];
  for (const candidate of candidates) {
    const version = readVersionFile(candidate);
    if (version !== undefined) return version;
  }
  return undefined;
}

export function exportReleaseVersion(
  env: NodeJS.ProcessEnv = process.env,
  entry?: string,
  resourcesPath?: string,
): void {
  const version = readReleaseVersion(env, entry, resourcesPath);
  if (version !== undefined) env.OK_RELEASE_VERSION = version;
}
