const APP_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface ParsedAppVersion {
  readonly core: readonly [number, number, number];
  readonly prerelease: readonly string[];
}

export function parseAppVersion(version: string): ParsedAppVersion | null {
  const match = APP_VERSION.exec(version.trim());
  if (match === null) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  };
}

export function cloudChecksAppVersion(version: string): boolean {
  const parsed = parseAppVersion(version);
  if (parsed === null) return false;
  return parsed.prerelease[0] === 'cloud' || parsed.core[0] >= 1;
}
