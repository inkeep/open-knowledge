const TAG_HIERARCHY_SEPARATOR = '/';

export function* tagHierarchyPrefixes(tag: string): Generator<string> {
  if (!tag) return;
  let acc = '';
  for (const seg of tag.split(TAG_HIERARCHY_SEPARATOR)) {
    acc = acc ? `${acc}${TAG_HIERARCHY_SEPARATOR}${seg}` : seg;
    yield acc;
  }
}

export function expandTagToHierarchy(tag: string): string[] {
  return [...tagHierarchyPrefixes(tag)];
}

export function tagsMatchingPrefix(allTags: Set<string>, prefix: string): Set<string> {
  if (allTags.size === 0) return new Set();
  if (prefix === '') return new Set(allTags);
  const out = new Set<string>();
  const childPrefix = `${prefix}${TAG_HIERARCHY_SEPARATOR}`;
  for (const tag of allTags) {
    if (tag === prefix || tag.startsWith(childPrefix)) {
      out.add(tag);
    }
  }
  return out;
}
