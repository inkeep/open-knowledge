import { storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import type { InlineAssetMediaKind } from '@inkeep/openknowledge-core/constants/upload';
import { mediaSrcOfAssetPath } from './media-src';
import { validateMediaUrl } from './validate-media-url';

function srcFieldAcceptsPath(path: string, kind: InlineAssetMediaKind): boolean {
  switch (kind) {
    case 'image':
    case 'video':
    case 'audio':
      return validateMediaUrl(mediaSrcOfAssetPath(path), kind).valid;
    case 'pdf':
    case 'text':
    case 'mermaid':
    case 'excalidraw':
      return true;
  }
}

function mediaKindForMime(mime: string): InlineAssetMediaKind | null {
  const [type] = mime.split('/');
  switch (type) {
    case 'image':
      return 'image';
    case 'video':
      return 'video';
    case 'audio':
      return 'audio';
    case 'application': {
      if (mime === 'application/pdf') return 'pdf';
      return null;
    }
    case 'text':
      return 'text';
    default:
      return null;
  }
}

function kindsForAccept(accept: readonly string[]): Set<InlineAssetMediaKind> | 'all' {
  if (accept.length === 1 && accept[0] === '*/*') return 'all';
  const kinds = new Set<InlineAssetMediaKind>();
  for (const mime of accept) {
    if (mime === '*/*') return 'all';
    const kind = mediaKindForMime(mime);
    if (kind) kinds.add(kind);
  }
  return kinds;
}

export function filterAssetsByAccept(
  assetPaths: Iterable<string>,
  accept: readonly string[],
  assetClasses: ReadonlyMap<string, string>,
): string[] {
  const wanted = kindsForAccept(accept);
  const out: string[] = [];
  for (const path of assetPaths) {
    if (wanted === 'all') {
      out.push(path);
      continue;
    }
    const kind = storedAssetMediaKind({ assetClass: assetClasses.get(path), name: path });
    if (kind && wanted.has(kind) && srcFieldAcceptsPath(path, kind)) out.push(path);
  }
  return out;
}
