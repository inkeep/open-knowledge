const ENTITY_TAG_OR_WILDCARD = /(?:W\/)?"[^"]*"|\*/g;

function opaqueTagOf(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

export function unmatchedIfRange(headerValue: string | null, etag: string): string | undefined {
  if (headerValue === null) return undefined;
  return headerValue === etag && !etag.startsWith('W/') ? undefined : headerValue;
}

export function ifNoneMatchMatches(headerValue: string | null, etag: string): boolean {
  if (headerValue === null) return false;
  const opaque = opaqueTagOf(etag);
  for (const [token] of headerValue.matchAll(ENTITY_TAG_OR_WILDCARD)) {
    if (token === '*' || opaqueTagOf(token) === opaque) return true;
  }
  return false;
}
