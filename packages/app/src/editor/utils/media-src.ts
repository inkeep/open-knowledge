const SRC_ALTERED_CHARACTER = /[\p{Cc}%#?"&]|^ +| +$/gu;

function mediaSrcSegment(segment: string): string {
  if (segment.includes('\\')) return segment;
  return segment.replace(SRC_ALTERED_CHARACTER, (run) =>
    [...run].map((character) => encodeURIComponent(character)).join(''),
  );
}

export function mediaSrcOfAssetPath(assetPath: string): string {
  return `/${assetPath.split('/').map(mediaSrcSegment).join('/')}`;
}
