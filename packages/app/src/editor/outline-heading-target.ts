import { createCodeFenceTracker } from '@inkeep/openknowledge-core/utils/code-fence-tracker';
import { scanHeadingLine } from '@inkeep/openknowledge-core/utils/heading-scan';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { getSharedMarkdownManager } from './utils/md-singleton';

type MdastRoot = ReturnType<ReturnType<typeof getSharedMarkdownManager>['parseToEditorMdast']>;
type MdastNode = MdastRoot | MdastRoot['children'][number];

interface BlockSource {
  readonly markdown: string;
  readonly lines: readonly string[];
  headingAtLine?: ReadonlyMap<number, number>;
}

export interface EditorOutlineRow extends HeadingEntry {
  readonly pos: number | null;
}

export interface EditorOutline {
  readonly rows: readonly EditorOutlineRow[];
  readonly rowIndexesBySlug: ReadonlyMap<string, readonly number[]>;
}

export interface OutlineRowRef {
  readonly slug: string;
  readonly occurrence: number;
}

const NO_HEADINGS: ReadonlyMap<number, number> = new Map();
let blockSources = new WeakMap<PmNode, BlockSource>();
let outlines = new WeakMap<PmNode, EditorOutline>();

registerBrainScopeReset(() => {
  blockSources = new WeakMap();
  outlines = new WeakMap();
});

function blockSource(block: PmNode): BlockSource {
  const cached = blockSources.get(block);
  if (cached) return cached;
  const markdown = getSharedMarkdownManager().serialize({ type: 'doc', content: [block.toJSON()] });
  const source: BlockSource = { markdown, lines: markdown.split('\n') };
  blockSources.set(block, source);
  return source;
}

function nestedHeadings(block: PmNode): { offset: number; level: number }[] {
  const headings: { offset: number; level: number }[] = [];
  block.descendants((node, pos) => {
    if (node.type.name === 'heading') headings.push({ offset: pos + 1, level: node.attrs.level });
    return !node.isTextblock;
  });
  return headings;
}

function parsedHeadings(node: MdastNode, found: { line: number; depth: number }[]): void {
  if (node.type === 'heading') {
    found.push({ line: node.position ? node.position.start.line - 1 : -1, depth: node.depth });
    return;
  }
  if ('children' in node) for (const child of node.children) parsedHeadings(child, found);
}

function headingLines(block: PmNode, markdown: string): ReadonlyMap<number, number> {
  if (block.type.name === 'heading') return new Map([[0, 0]]);
  const nested = nestedHeadings(block);
  if (nested.length === 0) return NO_HEADINGS;
  const parsed: { line: number; depth: number }[] = [];
  parsedHeadings(getSharedMarkdownManager().parseToEditorMdast(markdown), parsed);
  if (parsed.length !== nested.length) return NO_HEADINGS;
  const lines = new Map<number, number>();
  for (const [index, heading] of parsed.entries()) {
    const own = nested[index];
    if (own === undefined || own.level !== heading.depth) return NO_HEADINGS;
    lines.set(heading.line, own.offset);
  }
  return lines;
}

function headingAt(block: PmNode, source: BlockSource, line: number): number | undefined {
  source.headingAtLine ??= headingLines(block, source.markdown);
  return source.headingAtLine.get(line);
}

export function editorOutline(doc: PmNode): EditorOutline {
  const cached = outlines.get(doc);
  if (cached) return cached;
  const rows: EditorOutlineRow[] = [];
  const rowIndexesBySlug = new Map<string, number[]>();
  const slugCounts = new Map<string, number>();
  const isInCodeFence = createCodeFenceTracker();
  doc.forEach((block, blockPos) => {
    const source = blockSource(block);
    for (const [line, text] of source.lines.entries()) {
      if (isInCodeFence(text)) continue;
      const row = scanHeadingLine(text, slugCounts);
      if (!row) continue;
      const offset = headingAt(block, source, line);
      const indexes = rowIndexesBySlug.get(row.slug);
      if (indexes) indexes.push(rows.length);
      else rowIndexesBySlug.set(row.slug, [rows.length]);
      rows.push({ ...row, pos: offset === undefined ? null : blockPos + offset });
    }
  });
  const outline = { rows, rowIndexesBySlug };
  outlines.set(doc, outline);
  return outline;
}

function isSameHeading(a: HeadingEntry, b: HeadingEntry): boolean {
  return a.text === b.text && a.level === b.level;
}

export function sameHeadings(a: readonly HeadingEntry[], b: readonly HeadingEntry[]): boolean {
  return (
    a === b || (a.length === b.length && a.every((row, index) => isSameHeading(row, b[index])))
  );
}

export function alignOutlineRows(
  published: readonly HeadingEntry[],
  live: readonly HeadingEntry[],
  reader: { published: number; live: number },
): number[] {
  const shared = Math.min(published.length, live.length);
  const shift = live.length - published.length;
  let prefix = 0;
  while (prefix < shared && isSameHeading(published[prefix], live[prefix])) prefix++;
  let suffix = 0;
  while (
    suffix < shared &&
    isSameHeading(published[published.length - 1 - suffix], live[live.length - 1 - suffix])
  ) {
    suffix++;
  }

  if (prefix + suffix > shared) {
    if (reader.published >= 0 && reader.published + shift === reader.live) prefix = shared - suffix;
    else suffix = shared - prefix;
  }

  const middle = new Map<string, number>();
  for (let row = prefix; row < live.length - suffix; row++) middle.set(live[row].slug, row);
  let last = prefix - 1;
  return published.map((heading, row) => {
    if (row < prefix) return row;
    if (row >= published.length - suffix) return row + shift;
    const candidate = middle.get(heading.slug);
    if (candidate === undefined || candidate <= last) return -1;
    last = candidate;
    return candidate;
  });
}

export function withSlugOccurrences<Row extends Pick<HeadingEntry, 'slug'>>(
  rows: readonly Row[],
): (Row & OutlineRowRef)[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const occurrence = seen.get(row.slug) ?? 0;
    seen.set(row.slug, occurrence + 1);
    return { ...row, occurrence };
  });
}

export function editorRowIndex(outline: EditorOutline, ref: OutlineRowRef): number {
  return outline.rowIndexesBySlug.get(ref.slug)?.[ref.occurrence] ?? -1;
}

export function outlineRowHeadings(
  view: EditorView,
  refs: readonly OutlineRowRef[],
): (HTMLElement | undefined)[] {
  const outline = editorOutline(view.state.doc);
  return refs.map((ref) => headingElement(view, outline.rows[editorRowIndex(outline, ref)]));
}

export function headingElement(
  view: EditorView,
  row: EditorOutlineRow | undefined,
): HTMLElement | undefined {
  const element = row === undefined || row.pos === null ? null : view.nodeDOM(row.pos);
  return element instanceof HTMLElement ? element : undefined;
}
