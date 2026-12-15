export function selectFenceChar(info: string): '`' | '~' {
  return info.includes('`') ? '~' : '`';
}

export function widenFenceLength(fenceChar: '`' | '~', body: string, minLength = 3): number {
  const closerRe = new RegExp(`^ {0,3}(\\${fenceChar}+)[ \\t]*$`);
  let len = Math.max(3, minLength);
  for (const line of body.split('\n')) {
    const run = closerRe.exec(line);
    if (run && run[1].length >= len) len = run[1].length + 1;
  }
  return len;
}

const INFO_ATTRIBUTE = /^[A-Za-z_][\w-]*=/;

export function codeFenceInfo(
  lang: string | null | undefined,
  meta: string | null | undefined,
): { readonly language: string | null; readonly meta: string | null } {
  if (!lang || !INFO_ATTRIBUTE.test(lang)) return { language: lang ?? null, meta: meta ?? null };
  return { language: null, meta: meta ? `${lang} ${meta}` : lang };
}

const TITLE_RE = /\btitle=(?:"([^"]*)"|'([^']*)'|(\S+))/;

export function codeFenceTitle(meta: string | null | undefined): string | null {
  if (!meta) return null;
  const match = TITLE_RE.exec(meta);
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
}
