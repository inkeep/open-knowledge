import { isStorableAssetName } from './asset-naming/stored-asset-path.ts';
import { type WindowsNameHazard, windowsSegmentHazard } from './asset-naming/windows-names.ts';

export type PathRefusal = {
  readonly ok: false;
  readonly reason:
    | WindowsNameHazard
    | 'absolute'
    | 'empty'
    | 'traversal'
    | 'whitespace'
    | 'missing-title'
    | 'invalid-unicode';
  readonly segment: string;
};

export type DestinationPathResult = { readonly ok: true; readonly path: string } | PathRefusal;

export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function segmentError(segment: string): PathRefusal['reason'] | null {
  if (hasControlCharacter(segment) || /[\u0080-\u009f]/u.test(segment)) return 'control-character';
  if (!segment.trim()) return 'empty';
  if (segment !== segment.trim()) return 'whitespace';
  if (segment === '.' || segment === '..') return 'traversal';
  if (!segment.isWellFormed()) return 'invalid-unicode';
  if (!isStorableAssetName(segment)) return 'too-long';
  return windowsSegmentHazard(segment);
}

export function validateDestinationPath(
  path: string,
  kind: 'file' | 'folder' = 'file',
): DestinationPathResult {
  if (path.startsWith('/')) return { ok: false, reason: 'absolute', segment: '' };
  const segments = path.split('/');
  for (const segment of segments) {
    const reason = segmentError(segment);
    if (reason) return { ok: false, reason, segment };
  }
  const leaf = segments.at(-1);
  if (kind === 'file' && leaf && /^\.mdx?$/i.test(leaf))
    return { ok: false, reason: 'missing-title', segment: leaf };
  return { ok: true, path };
}
