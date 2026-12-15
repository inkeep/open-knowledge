const OPENING_FENCE = String.raw`^\uFEFF?---`;

export const FRONTMATTER_RE = new RegExp(
  String.raw`${OPENING_FENCE}[ \t]*\r?\n([\s\S]*?\r?\n)?---[ \t]*(\r?\n|$)`,
);

export const FM_OPENING_PREFIX_RE = new RegExp(OPENING_FENCE);

export const FM_FENCE_LINE_RE = /^---[ \t]*$/;

export function stripFrontmatter(markdown: string): { frontmatter: string; body: string } {
  const match = markdown.match(FRONTMATTER_RE);
  if (match) {
    return {
      frontmatter: match[0],
      body: markdown.slice(match[0].length),
    };
  }
  return { frontmatter: '', body: markdown };
}

export function prependFrontmatter(frontmatter: string, body: string): string {
  if (!frontmatter) return body;
  if (body === '' || /\r?\n$/.test(frontmatter)) return frontmatter + body;
  return frontmatter + (frontmatter.includes('\r\n') ? '\r\n' : '\n') + body;
}

export function unwrapFrontmatterFences(fenced: string): string {
  if (fenced === '') return '';
  const match = fenced.match(FRONTMATTER_RE);
  if (!match) return fenced;
  const body = match[1] ?? '';
  return body.replace(/\r?\n$/, '');
}

export function splitFrontmatterLines(frontmatter: string): string[] {
  if (!frontmatter) return [];
  return unwrapFrontmatterFences(frontmatter).split(/\r?\n/);
}

export function normalizeFrontmatterScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function extractFrontmatterScalar(frontmatter: string, key: string): string | null {
  const prefix = `${key}:`;
  for (const line of splitFrontmatterLines(frontmatter)) {
    if (!line.startsWith(prefix)) continue;
    const value = normalizeFrontmatterScalar(line.slice(prefix.length));
    return value || null;
  }
  return null;
}
