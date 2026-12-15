import type { PhrasingContent, Root, Text } from 'mdast';
import type { InlineMath } from 'mdast-util-math';
import type { MdxTextExpression } from 'mdast-util-mdx-expression';
import type { VFile } from 'vfile';
import { SKIP, visitMdast } from './mdast-visit.ts';
import {
  deriveFragmentPosition,
  escapedValueOffsets,
  isEscapeDerivedRun,
  makePosition,
  sliceTextWithProvenance,
  valueOffsetAtSourceOffset,
} from './promoter-position.ts';

const SINGLE_DOLLAR_MATH_RE = /(?<!\\)\$(?=\S)([^$\n]*?[^\s$])\$(?!\d)/g;

type RunNode = Text | MdxTextExpression;

interface SourceSpan {
  start: number;
  end: number;
}

interface Run {
  nodes: RunNode[];
  spans: SourceSpan[];
}

function sourceSpan(node: PhrasingContent): SourceSpan | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  return typeof start === 'number' && typeof end === 'number' ? { start, end } : null;
}

function isRunNode(node: PhrasingContent): node is RunNode {
  return node.type === 'text' || node.type === 'mdxTextExpression';
}

function collectRun(children: readonly PhrasingContent[], start: number): Run {
  const run: Run = { nodes: [], spans: [] };
  for (let index = start; index < children.length; index++) {
    const node = children[index];
    const span = sourceSpan(node);
    const previous = run.spans.at(-1);
    if (!isRunNode(node) || span === null) break;
    if (previous !== undefined && span.start !== previous.end) break;
    run.nodes.push(node);
    run.spans.push(span);
  }
  return run;
}

function promoteRun({ nodes, spans }: Run, source: string): PhrasingContent[] {
  const runStart = spans[0].start;
  const runSource = source.slice(runStart, spans[spans.length - 1].end);
  const nodeAt = (offset: number) =>
    spans.findIndex((span) => offset >= span.start && offset < span.end);
  const out: PhrasingContent[] = [];
  const emitFrom = (index: number, from: number) => {
    const node = nodes[index];
    if (from === 0) out.push(node);
    else if (node.type === 'text' && from < node.value.length) {
      out.push(sliceTextWithProvenance(source, node, from, node.value.length));
    }
  };
  let current = 0;
  let consumed = 0;
  for (const match of runSource.matchAll(SINGLE_DOLLAR_MATH_RE)) {
    const open = runStart + match.index;
    const close = open + match[0].length - 1;
    const openIndex = nodeAt(open);
    const closeIndex = nodeAt(close);
    if (openIndex === closeIndex || openIndex < current) continue;
    const openNode = nodes[openIndex];
    const closeNode = nodes[closeIndex];
    if (openNode.type !== 'text' || closeNode.type !== 'text') continue;
    if (source[close - 1] === '\\') continue;
    const openValue = valueOffsetAtSourceOffset(source, openNode, open);
    const closeValue = valueOffsetAtSourceOffset(source, closeNode, close);
    if (openValue === null || closeValue === null) continue;
    if (openIndex === current && openValue < consumed) continue;
    for (let index = current; index < openIndex; index++) {
      emitFrom(index, index === current ? consumed : 0);
    }
    const before = openIndex === current ? consumed : 0;
    if (openValue > before) out.push(sliceTextWithProvenance(source, openNode, before, openValue));
    const math: InlineMath = {
      type: 'inlineMath',
      value: match[1],
      position: makePosition(source, open, close + 1),
    };
    out.push(math);
    current = closeIndex;
    consumed = closeValue + 1;
  }
  for (let index = current; index < nodes.length; index++) {
    emitFrom(index, index === current ? consumed : 0);
  }
  return out;
}

function promoteAcrossExpressions(children: PhrasingContent[], source: string): void {
  const next: PhrasingContent[] = [];
  let index = 0;
  while (index < children.length) {
    const run = collectRun(children, index);
    const crossesExpression =
      run.nodes.length > 2 && run.nodes.some((node) => node.type === 'mdxTextExpression');
    if (crossesExpression) next.push(...promoteRun(run, source));
    else next.push(...children.slice(index, index + Math.max(run.nodes.length, 1)));
    index += Math.max(run.nodes.length, 1);
  }
  children.splice(0, children.length, ...next);
}

export function singleDollarMathPromoterPlugin() {
  return (tree: Root, file: VFile) => {
    const source = typeof file.value === 'string' ? file.value : '';
    visitMdast(tree, (node) => {
      if (!('children' in node)) return;
      const children = node.children as PhrasingContent[];
      if (children.some((child) => child.type === 'mdxTextExpression')) {
        promoteAcrossExpressions(children, source);
      }
    });
    visitMdast(tree, 'text', (node: Text, index, parent) => {
      if (parent === undefined || index === undefined || index === null) return;

      const value = node.value;
      if (value.indexOf('$') === -1) return;

      const escaped = escapedValueOffsets(node);
      SINGLE_DOLLAR_MATH_RE.lastIndex = 0;
      const matches: RegExpExecArray[] = [];
      let m: RegExpExecArray | null;
      // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex iteration
      while ((m = SINGLE_DOLLAR_MATH_RE.exec(value)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (isEscapeDerivedRun(escaped, start, 1) || isEscapeDerivedRun(escaped, end - 1, 1)) {
          SINGLE_DOLLAR_MATH_RE.lastIndex = start + 1;
          continue;
        }
        matches.push(m);
      }
      if (matches.length === 0) return;

      const replacements: PhrasingContent[] = [];
      let cursor = 0;
      for (const match of matches) {
        const start = match.index;
        const end = start + match[0].length;
        if (start > cursor) {
          replacements.push(sliceTextWithProvenance(source, node, cursor, start));
        }
        const mathNode: InlineMath = { type: 'inlineMath', value: match[1] };
        const fullPos = deriveFragmentPosition(source, node, start, end);
        if (fullPos) mathNode.position = fullPos;
        replacements.push(mathNode as unknown as PhrasingContent);
        cursor = end;
      }
      if (cursor < value.length) {
        replacements.push(sliceTextWithProvenance(source, node, cursor, value.length));
      }

      const arr = (parent as { children: PhrasingContent[] }).children;
      arr.splice(index, 1, ...replacements);
      return [SKIP, index + replacements.length];
    });
  };
}
