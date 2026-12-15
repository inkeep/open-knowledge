import { type HostNameRules, isWindowsReservedDeviceName } from './policy.ts';

export type WindowsNameHazard =
  | 'reserved-character'
  | 'control-character'
  | 'trailing-dot-or-space'
  | 'device-name'
  | 'too-long';

const RESERVED_CHARACTERS = new Set(['<', '>', ':', '"', '\\', '|', '?', '*']);

const MAX_NAME_UTF16_UNITS = 255;

export function windowsSegmentHazard(segment: string): WindowsNameHazard | null {
  for (const character of segment) {
    if (RESERVED_CHARACTERS.has(character)) return 'reserved-character';
    if (character.charCodeAt(0) < 32) return 'control-character';
  }
  if (segment.endsWith('.') || segment.endsWith(' ')) return 'trailing-dot-or-space';
  if (isWindowsReservedDeviceName(segment)) return 'device-name';
  if (segment.length > MAX_NAME_UTF16_UNITS) return 'too-long';
  return null;
}

export function windowsNameHazard(relPath: string): WindowsNameHazard | null {
  for (const segment of relPath.split('/')) {
    const hazard = windowsSegmentHazard(segment);
    if (hazard !== null) return hazard;
  }
  return null;
}

export function refusesHostName(relPath: string, rules: HostNameRules): boolean {
  return rules === 'windows' && windowsNameHazard(relPath) !== null;
}

export type LocalDiskNameHazard = WindowsNameHazard | 'backslash';

export function localDiskSegmentHazard(
  segment: string,
  rules: HostNameRules,
): LocalDiskNameHazard | null {
  if (segment.includes('\\')) return 'backslash';
  return rules === 'windows' ? windowsSegmentHazard(segment) : null;
}

export function localDiskNameHold(
  relPath: string,
  rules: HostNameRules,
): { readonly relPath: string; readonly hazard: LocalDiskNameHazard } | null {
  const segments = relPath.split('/');
  for (const [index, segment] of segments.entries()) {
    const hazard = localDiskSegmentHazard(segment, rules);
    if (hazard !== null) return { relPath: segments.slice(0, index + 1).join('/'), hazard };
  }
  return null;
}

export function localDiskNameHazard(
  relPath: string,
  rules: HostNameRules,
): LocalDiskNameHazard | null {
  return localDiskNameHold(relPath, rules)?.hazard ?? null;
}
