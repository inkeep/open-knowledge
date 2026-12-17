const ENTITY_TAG_OR_WILDCARD = /(?:W\/)?"[^"]*"|\*/g;

export function ifMatchSatisfied(
  headerValue: string | null,
  etag: string | undefined,
  exists: boolean,
): boolean {
  if (headerValue === null) return true;
  if (!exists) return false;
  if (headerValue.trim() === '*') return true;
  if (etag === undefined || etag.startsWith('W/')) return false;
  const member = /[ \t]*(?:((?:W\/)?"[\x21\x23-\x7e\x80-\xff]*")[ \t]*)?(?:,|$)/y;
  let matched = false;
  while (member.lastIndex < headerValue.length) {
    const match = member.exec(headerValue);
    if (match === null) return false;
    if (match[1] === etag) matched = true;
  }
  return matched;
}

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
