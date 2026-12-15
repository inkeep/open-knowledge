export function extractFolderBasename(absolutePath: string): string {
  if (!absolutePath) return '';
  const normalized = absolutePath.replace(/[/\\]+$/g, '');
  const lastSlash = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (lastSlash < 0) return normalized;
  return normalized.slice(lastSlash + 1);
}

const LEFT_TO_RIGHT_ISOLATE = '\u2066';
const POP_DIRECTIONAL_ISOLATE = '\u2069';
const ISOLATE_INITIATORS: ReadonlySet<string> = new Set([
  LEFT_TO_RIGHT_ISOLATE,
  '\u2067',
  '\u2068',
]);

export function isolatePath(path: string): string {
  let unclosed = 0;
  let balanced = '';
  for (const character of path) {
    if (ISOLATE_INITIATORS.has(character)) unclosed += 1;
    else if (character === POP_DIRECTIONAL_ISOLATE) {
      if (unclosed === 0) continue;
      unclosed -= 1;
    }
    balanced += character;
  }
  return `${LEFT_TO_RIGHT_ISOLATE}${balanced}${POP_DIRECTIONAL_ISOLATE.repeat(unclosed + 1)}`;
}
