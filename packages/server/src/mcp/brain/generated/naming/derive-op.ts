export interface OpNamingTool {
  readonly scope: 'brains' | 'workspaces' | 'none';
  readonly resource: readonly string[];
}

export function singular(word: string): string {
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.endsWith('iases')) return word.slice(0, -2);
  if (word.endsWith('ss') || word.endsWith('us') || word.endsWith('is')) return word;
  if (/(?:ch|sh|ss|x)es$/.test(word)) return word.slice(0, -2);
  return word.endsWith('s') ? word.slice(0, -1) : word;
}

function words(segment: string): string[] {
  return segment
    .split(/(?=[A-Z])/)
    .map((word) => word.toLowerCase())
    .filter((word) => word !== '');
}

function reading(word: string): string {
  return word === 'me' ? 'my' : singular(word);
}

function runStart(nouns: readonly string[], run: readonly string[]): number {
  if (run.length === 0) return -1;
  for (let start = 0; start + run.length <= nouns.length; start++) {
    if (run.every((word, offset) => nouns[start + offset] === word)) return start;
  }
  return -1;
}

export function deriveOpName(operationId: string, tool: OpNamingTool): string {
  const segments = operationId.split('_');
  const leaf = segments.at(-1);
  if (leaf === undefined || segments.length < 2)
    throw new Error(`${operationId} names no operation.`);
  const all = segments.slice(0, -1).flatMap(words);
  const scoped = tool.scope !== 'none' && all[0] === tool.scope ? all.slice(1) : all;
  const start = runStart(scoped, tool.resource);
  const end = start + tool.resource.length;
  const nouns = start < 0 ? scoped : [...scoped.slice(0, start), ...scoped.slice(end)];
  const listsLastNoun = leaf === 'list' && (start < 0 || end < scoped.length);
  return [
    ...words(leaf),
    ...nouns.map((word, index) =>
      listsLastNoun && index === nouns.length - 1 ? word : reading(word),
    ),
  ].join('_');
}
