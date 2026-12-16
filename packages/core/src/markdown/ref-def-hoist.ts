import { findFencedRegions, isInsideFence } from './fence-regions.ts';

const TITLE_CLOSERS: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["'", "'"],
  ['(', ')'],
]);

interface Found {
  from: number;
  at: number;
}

function refDefSpans(src: string): Array<{ start: number; end: number }> {
  const labelOpen = /^[ \t]{0,3}\[/gm;
  const destination = /\s*\S+/y;
  const titleGap = /\s+/y;
  const lineEnd = /\s*$/my;
  const nextFound = new Map<string, Found>();
  const lineEndAfterTitle = new Map<string, Found>();
  let tail: Found = { from: -1, at: -1 };

  const indexOfFrom = (char: string, from: number): number => {
    const known = nextFound.get(char);
    if (known && from >= known.from && (known.at === -1 || from <= known.at)) return known.at;
    const at = src.indexOf(char, from);
    nextFound.set(char, { from, at });
    return at;
  };

  const lineEndFrom = (from: number): number => {
    lineEnd.lastIndex = from;
    return lineEnd.test(src) ? lineEnd.lastIndex : -1;
  };

  const titledLineEnd = (destinationEnd: number): number => {
    titleGap.lastIndex = destinationEnd;
    if (!titleGap.test(src)) return -1;
    const titleStart = titleGap.lastIndex;
    const closer = TITLE_CLOSERS.get(src.charAt(titleStart));
    if (closer === undefined) return -1;
    const titleClose = indexOfFrom(closer, titleStart + 1);
    if (titleClose === -1) return -1;
    const known = lineEndAfterTitle.get(closer);
    if (known?.from === titleClose + 1) return known.at;
    const at = lineEndFrom(titleClose + 1);
    lineEndAfterTitle.set(closer, { from: titleClose + 1, at });
    return at;
  };

  const tailEndFrom = (from: number): number => {
    destination.lastIndex = from;
    if (!destination.test(src)) return -1;
    const destinationEnd = destination.lastIndex;
    const titled = titledLineEnd(destinationEnd);
    return titled === -1 ? lineEndFrom(destinationEnd) : titled;
  };

  const spans: Array<{ start: number; end: number }> = [];
  for (let open = labelOpen.exec(src); open !== null; open = labelOpen.exec(src)) {
    const bracket = open.index + open[0].length - 1;
    const close = indexOfFrom(']', bracket + 1);
    if (close <= bracket + 1 || src.charAt(close + 1) !== ':') continue;
    if (tail.from !== close + 2) tail = { from: close + 2, at: tailEndFrom(close + 2) };
    if (tail.at === -1) continue;
    spans.push({ start: open.index, end: tail.at });
    labelOpen.lastIndex = tail.at;
  }
  return spans;
}

export function hoistRefDefs(src: string): string {
  const fences = findFencedRegions(src);
  const defs: string[] = [];

  for (const { start, end } of refDefSpans(src)) {
    if (!isInsideFence(start, fences)) {
      defs.push(src.slice(start, end).trimEnd());
    }
  }

  return defs.length > 0 ? `${defs.join('\n\n')}\n\n` : '';
}
