const DIRECTIVE =
  /\/\/[ \t]*((?:oxlint|eslint)-(?:disable|enable)(?:-next-line|-line)?)(?![\w-])([^\n]*)|\/\*\s*((?:oxlint|eslint)-(?:disable|enable)(?:-next-line|-line)?)(?![\w-])([\s\S]*?)\*\//g;

export function suppressionDirectivesIn(text, rule) {
  const found = [];
  for (const match of text.matchAll(DIRECTIVE)) {
    const kind = match[1] ?? match[3];
    const rules = (match[2] ?? match[4])
      .split('--')[0]
      .split(/[\s,]+/)
      .filter(Boolean);
    const namesRule = rules.some((name) => name === rule || name.endsWith(`/${rule}`));
    const blanket = rules.length === 0 && kind.includes('-disable');
    if (!namesRule && !blanket) continue;
    found.push({
      line: text.slice(0, match.index).split('\n').length,
      text: match[0],
      kind,
      lineComment: match[1] !== undefined,
      blanket,
    });
  }
  return found;
}
