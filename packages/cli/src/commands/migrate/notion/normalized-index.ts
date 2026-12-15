const ILLEGAL_PUNCT = /[*"/\\<>:|?()]/g;
const DOC_EXT = /\.(md|mdx)$/i;
const TRAILING_ID = /\s+[0-9a-f]{32}$/i;

export function normalizeKey(input: string): string {
  let v = input.split(/[\\/]/).pop() ?? input;
  try {
    v = decodeURIComponent(v);
  } catch {}
  v = v.replace(DOC_EXT, '');
  v = v.replace(TRAILING_ID, '');
  v = v.replace(ILLEGAL_PUNCT, '');
  v = v.replace(/\s+/g, ' ').trim().toLowerCase();
  return v;
}
