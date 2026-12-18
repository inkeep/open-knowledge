import { encodeMediaSrcPathSegment } from '@inkeep/openknowledge-core/utils/resolve-internal-href';

export function mediaSrcOfAssetPath(assetPath: string): string {
  return `/${assetPath.split('/').map(encodeMediaSrcPathSegment).join('/')}`;
}
