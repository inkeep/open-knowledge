const ENTRY_TOKEN = /"[^"]*"|<([^<>]*)>|[^\s"<>]+/g;
const BRACKETED_ADDRESS = /<[^<>]*>/;
const DRAFT_SEPARATOR = /[\s,;]/;
const LIST_SEPARATOR = new Set([',', ';', '\n']);
const ENTRY_SEPARATOR = /[,;\n]/;
const SETTLED_ENTRIES = /^[\s\S]*@\S*\s+/;

export function hasEmailListSeparator(text: string): boolean {
  return DRAFT_SEPARATOR.test(text) || BRACKETED_ADDRESS.test(text);
}

function listParts(text: string): { readonly parts: string[]; readonly open: boolean } {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angled = false;
  for (const char of text) {
    if (char === '"' && !angled) quoted = !quoted;
    else if (char === '<' && !quoted) angled = true;
    else if (char === '>' && !quoted) angled = false;
    if (!quoted && LIST_SEPARATOR.has(char)) {
      parts.push(current);
      current = '';
      angled = false;
    } else {
      current += char;
    }
  }
  parts.push(current);
  return { parts, open: quoted || angled };
}

function entriesOf(part: string): string[] {
  const tokens = [...part.matchAll(ENTRY_TOKEN)];
  const named = tokens.some(([, address]) => address !== undefined);
  return tokens
    .flatMap(([text, address]) => {
      if (address !== undefined) return [address];
      if (!named) return [text];
      return text.startsWith('"') || !text.includes('@') ? [] : [text];
    })
    .flatMap((entry) => entry.split(ENTRY_SEPARATOR))
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

export function splitEmailList(text: string): string[] {
  return listParts(text).parts.flatMap(entriesOf);
}

export function separateEmailDraft(text: string): {
  readonly complete: readonly string[];
  readonly draft: string;
} {
  const { parts } = listParts(text);
  const segment = parts.pop() ?? '';
  const settled = SETTLED_ENTRIES.exec(segment)?.[0] ?? '';
  const head = listParts(settled).open ? '' : settled;
  return {
    complete: [...parts, head].flatMap(entriesOf),
    draft: segment.slice(head.length).trimStart(),
  };
}

export const EMAIL_LIST_PARSING = {
  split: splitEmailList,
  separate: separateEmailDraft,
  key: (entry: string) => entry.toLowerCase(),
  isList: hasEmailListSeparator,
};
