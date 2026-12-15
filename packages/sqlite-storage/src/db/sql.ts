class PlaceholderInLiteralError extends Error {
  readonly quotedPlaceholders: number;

  constructor(quotedPlaceholders: number) {
    super(
      `SQL carries ${quotedPlaceholders} $n placeholder(s) inside a string literal or comment, which the parameter rewrite would corrupt; rewrite the statement so every $n is a bindable parameter`,
    );
    this.quotedPlaceholders = quotedPlaceholders;
    this.name = 'PlaceholderInLiteralError';
  }
}

function blankLiteralsAndComments(text: string): string {
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === "'" || ch === '"' || ch === '`') {
      let scan = cursor + 1;
      out += ch;
      while (scan < text.length) {
        if (text[scan] === ch) {
          if (text[scan + 1] === ch) {
            out += '  ';
            scan += 2;
            continue;
          }
          break;
        }
        out += ' ';
        scan += 1;
      }
      if (scan < text.length) out += ch;
      cursor = scan + 1;
      continue;
    }
    if (ch === '-' && text[cursor + 1] === '-') {
      while (cursor < text.length && text[cursor] !== '\n') {
        out += ' ';
        cursor += 1;
      }
      continue;
    }
    if (ch === '/' && text[cursor + 1] === '*') {
      const end = text.indexOf('*/', cursor + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += ' '.repeat(stop - cursor);
      cursor = stop;
      continue;
    }
    out += ch;
    cursor += 1;
  }
  return out;
}

function countPlaceholders(text: string): number {
  return text.match(/\$\d+/g)?.length ?? 0;
}

export function toPositionalParams(
  text: string,
  params: readonly unknown[],
): { readonly text: string; readonly params: unknown[] } {
  if (!text.includes('$')) return { text, params: [...params] };
  const total = countPlaceholders(text);
  const bindableCount = countPlaceholders(blankLiteralsAndComments(text));
  if (bindableCount !== total) throw new PlaceholderInLiteralError(total - bindableCount);
  const ordered: unknown[] = [];
  const rewritten = text.replace(/\$(\d+)/g, (_match, digits: string) => {
    const index = Number(digits) - 1;
    if (index < 0 || index >= params.length) {
      throw new Error(`SQL references $${digits} but ${params.length} parameters were supplied`);
    }
    ordered.push(params[index]);
    return '?';
  });
  return { text: rewritten, params: ordered };
}

export function bindable(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.getTime();
  if (value === undefined) return null;
  return value;
}
