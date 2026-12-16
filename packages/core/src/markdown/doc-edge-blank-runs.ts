import type { Root as MdastRoot, Paragraph } from 'mdast';
import type { SourceDocBoundary } from './mdast-augmentation.ts';

export const MIN_CARRIED_LEADING_EMPTIES = 2;

export const MIN_CARRIED_TRAILING_EMPTIES = 1;

const BYTE_ORDER_MARK = '\uFEFF';

export function splitDocumentHeadBom(source: string): { source: string; hadBom: boolean } {
  return source.startsWith(BYTE_ORDER_MARK)
    ? { source: source.slice(1), hadBom: true }
    : { source, hadBom: false };
}

export interface UncarriedDocHead {
  readonly bom: string;
  readonly leading: string;
  readonly rest: string;
}

export const LEADING_LINE_BREAKS_RE = /^(?:\r?\n)+/;

export function opensWithLineBreak(text: string): boolean {
  return LEADING_LINE_BREAKS_RE.test(text);
}

export function isRecordableLeadingRun(run: string): boolean {
  return run === '\n' || carriedLeadingEmpties(run) > 0;
}

export function carriedLeadingEmpties(run: string): number {
  if (LEADING_LINE_BREAKS_RE.exec(run)?.[0] !== run) return 0;
  const count = run.length - (run.match(/\r/g)?.length ?? 0);
  return count >= MIN_CARRIED_LEADING_EMPTIES ? count : 0;
}

export function splitUncarriedDocHead(text: string): UncarriedDocHead {
  const { source, hadBom } = splitDocumentHeadBom(text);
  const run = LEADING_LINE_BREAKS_RE.exec(source)?.[0] ?? '';
  const leading = run.length >= MIN_CARRIED_LEADING_EMPTIES && /^\n+$/.test(run) ? '' : run;
  return { bom: hadBom ? BYTE_ORDER_MARK : '', leading, rest: source.slice(leading.length) };
}

export interface DocEdgeEmpties {
  leading: number;
  trailing: number;
}

function carriedTrailingEmpties(empties: number): number {
  return empties >= MIN_CARRIED_TRAILING_EMPTIES ? empties : 0;
}

export function carriedEdgeEmpties(source: string): DocEdgeEmpties {
  const afterBom = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const leadingRun = LEADING_LINE_BREAKS_RE.exec(afterBom)?.[0] ?? '';
  const afterHead = afterBom.slice(leadingRun.length);
  if (afterHead.replace(/(?<!\n)\n+$/, '').length === 0) return { leading: 0, trailing: 0 };
  return {
    leading: carriedLeadingEmpties(leadingRun),
    trailing: carriedTrailingEmpties(
      afterHead.length - afterHead.replace(/(?<!\n)\n+$/, '').length - 1,
    ),
  };
}

function blankLineParagraph(line: number, offset: number): Paragraph {
  const point = { line, column: 1, offset };
  return { type: 'paragraph', children: [], position: { start: point, end: { ...point } } };
}

export function materializeDocEdgeBlankRuns(
  root: MdastRoot,
  boundary: SourceDocBoundary,
): SourceDocBoundary | undefined {
  const children = root.children;
  const head =
    children.length === 0 || boundary.leading === undefined
      ? 0
      : carriedLeadingEmpties(boundary.leading);
  const tail =
    children.length === 0 || boundary.trailing === undefined
      ? 0
      : carriedTrailingEmpties(boundary.trailing.length - 1);
  if (head === 0 && tail === 0) return boundary;

  const lastEnd = children[children.length - 1]?.position?.end;
  const headParagraphs: Paragraph[] = [];
  const tailParagraphs: Paragraph[] = [];

  if (head > 0 && boundary.leading !== undefined) {
    let offset = 0;
    for (let i = 0; i < head; i++) {
      headParagraphs.push(blankLineParagraph(1 + i, offset));
      offset = boundary.leading.indexOf('\n', offset) + 1;
    }
  }
  if (tail > 0 && typeof lastEnd?.offset === 'number' && typeof lastEnd.line === 'number') {
    for (let i = 0; i < tail; i++) {
      tailParagraphs.push(blankLineParagraph(lastEnd.line + 1 + i, lastEnd.offset + 1 + i));
    }
  }
  if (headParagraphs.length === 0 && tailParagraphs.length === 0) return boundary;

  root.children = [...headParagraphs, ...children, ...tailParagraphs];
  if (headParagraphs.length > 0) delete boundary.leading;
  if (tailParagraphs.length > 0) delete boundary.trailing;

  if (
    boundary.bom !== undefined ||
    boundary.leading !== undefined ||
    boundary.trailing !== undefined
  ) {
    return boundary;
  }
  if (root.data !== undefined) delete root.data.sourceDocBoundary;
  return undefined;
}
