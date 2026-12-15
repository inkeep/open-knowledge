import type { Line, Text } from '@codemirror/state';
import { FM_FENCE_LINE_RE } from '@inkeep/openknowledge-core/extensions/frontmatter';

function isFenceLine(text: string): boolean {
  return FM_FENCE_LINE_RE.test(text.endsWith('\r') ? text.slice(0, -1) : text);
}

export function frontmatterFenceLines(doc: Text): { open: Line; close: Line } | null {
  const open = doc.line(1);
  if (!isFenceLine(open.text)) return null;
  for (let n = 2; n <= doc.lines; n++) {
    const close = doc.line(n);
    if (isFenceLine(close.text)) return { open, close };
  }
  return null;
}
