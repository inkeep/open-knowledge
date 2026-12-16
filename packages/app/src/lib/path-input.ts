import {
  type DestinationPathResult,
  hasControlCharacter,
  validateDestinationPath,
} from '@inkeep/openknowledge-core/util/doc-name';

export type SeparatorRefusal = {
  readonly ok: false;
  readonly reason: 'separator';
  readonly segment: string;
};

export function normalizePathInput(
  raw: string,
  mode: 'path' | 'name',
  kind: 'file' | 'folder' = 'file',
): DestinationPathResult | SeparatorRefusal {
  if (mode === 'name' && raw.includes('/')) return { ok: false, reason: 'separator', segment: raw };
  const path = raw
    .split(/\/+/)
    .map((segment) => (hasControlCharacter(segment) ? segment : segment.trim()))
    .join('/');
  return validateDestinationPath(path, kind);
}
