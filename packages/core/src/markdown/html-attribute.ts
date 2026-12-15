const HTML_ATTRIBUTE_RE = /([^\s"'<>/=]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g;

export interface HtmlAttributeMatch {
  readonly start: number;
  readonly valueStart: number | null;
  readonly end: number;
  readonly value: string | null;
}

export function findHtmlAttribute(rawAttributes: string, name: string): HtmlAttributeMatch | null {
  const wanted = name.toLowerCase();
  for (const match of rawAttributes.matchAll(HTML_ATTRIBUTE_RE)) {
    if (match[1].toLowerCase() !== wanted) continue;
    const start = match.index;
    const end = start + match[0].length;
    const separator = match[2];
    if (separator === undefined) return { start, valueStart: null, end, value: null };
    return {
      start,
      valueStart: start + match[1].length + separator.length,
      end,
      value: match[3] ?? match[4] ?? match[5] ?? '',
    };
  }
  return null;
}

export function setHtmlAttribute(
  rawAttributes: string,
  name: string,
  escapedValue: string | null,
): string {
  const existing = findHtmlAttribute(rawAttributes, name);
  if (escapedValue === null) {
    if (existing === null) return rawAttributes;
    return `${rawAttributes.slice(0, existing.start).trimEnd()}${rawAttributes.slice(existing.end)}`;
  }
  const quoted = `"${escapedValue}"`;
  if (existing === null) return `${rawAttributes} ${name}=${quoted}`;
  if (existing.valueStart === null) {
    return `${rawAttributes.slice(0, existing.end)}=${quoted}${rawAttributes.slice(existing.end)}`;
  }
  return `${rawAttributes.slice(0, existing.valueStart)}${quoted}${rawAttributes.slice(existing.end)}`;
}
