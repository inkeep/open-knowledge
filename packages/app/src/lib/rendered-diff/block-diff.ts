import { isRepresentationAttribute } from '@inkeep/openknowledge-core/markdown/representation-attributes';
import type { Mark, Node as PMNode } from '@tiptap/pm/model';
import { diffArrays } from 'diff';

export interface SpanChange {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

export interface MarkChange extends SpanChange {
  markName: string;
  kind: 'add' | 'remove';
}

interface Block {
  node: PMNode;
  from: number;
  to: number;
  key: string;
}

export const RENDERED_CHANGE_CEILING = 400;

const LIST_TYPES = new Set(['list', 'bulletList', 'orderedList', 'taskList']);

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

type Shape = { text: string } | { type: string; attrs: unknown; marks: unknown; content: Shape[] };

function comparisonAttrs(node: PMNode) {
  return Object.fromEntries(
    Object.entries(node.attrs).filter(([name]) => !isRepresentationAttribute(node.type.name, name)),
  );
}

function comparisonMark(mark: Mark) {
  return {
    type: mark.type.name,
    attrs: Object.fromEntries(
      Object.entries(mark.attrs).filter(([name]) => !isRepresentationAttribute(undefined, name)),
    ),
  };
}

function shape(node: PMNode): Shape {
  if (node.isText) return { text: node.text ?? '' };
  const content: Shape[] = [];
  node.forEach((child) => {
    const next = shape(child);
    const last = content.at(-1);
    if ('text' in next && last && 'text' in last) last.text += next.text;
    else content.push(next);
  });
  return {
    type: node.type.name,
    attrs: comparisonAttrs(node),
    marks: node.isInline && node.isLeaf ? [] : node.marks.map(comparisonMark),
    content,
  };
}

function collectBlocks(doc: PMNode): Block[] {
  const blocks: Block[] = [];
  doc.forEach((node, offset) => {
    if (LIST_TYPES.has(node.type.name) && node.childCount > 0) {
      node.forEach((item, itemOffset) => {
        const from = offset + 1 + itemOffset;
        blocks.push({
          node: item,
          from,
          to: from + item.nodeSize,
          key: stable({
            parent: node.type.name,
            attrs: comparisonAttrs(node),
            marks: node.marks.map(comparisonMark),
            item: shape(item),
          }),
        });
      });
    } else {
      blocks.push({ node, from: offset, to: offset + node.nodeSize, key: stable(shape(node)) });
    }
  });
  return blocks;
}

function markRuns(block: Block) {
  const runs: { from: number; to: number; marks: { name: string; key: string }[] }[] = [];
  block.node.descendants((node, offset) => {
    if (!node.isInline || !node.isLeaf) return;
    runs.push({
      from: offset + 1,
      to: offset + 1 + node.nodeSize,
      marks: node.marks.map((mark) => ({
        name: mark.type.name,
        key: stable(comparisonMark(mark)),
      })),
    });
    return false;
  });
  return runs;
}

function compareMarks(a: Block, b: Block): MarkChange[] {
  const before = markRuns(a);
  const after = markRuns(b);
  const bounds = [...new Set([...before, ...after].flatMap((run) => [run.from, run.to]))].sort(
    (a, b) => a - b,
  );
  const changes: MarkChange[] = [];
  let ai = 0;
  let bi = 0;
  for (let i = 0; i < bounds.length - 1; i++) {
    const from = bounds[i];
    const to = bounds[i + 1];
    while (ai < before.length && before[ai].to <= from) ai++;
    while (bi < after.length && after[bi].to <= from) bi++;
    const am = before[ai]?.from <= from ? before[ai].marks : [];
    const bm = after[bi]?.from <= from ? after[bi].marks : [];
    for (const [kind, left, right] of [
      ['remove', am, bm],
      ['add', bm, am],
    ] as const) {
      for (const mark of left) {
        if (!right.some((other) => other.key === mark.key)) {
          changes.push({
            fromA: a.from + from,
            toA: a.from + to,
            fromB: b.from + from,
            toB: b.from + to,
            kind,
            markName: mark.name,
          });
        }
      }
    }
  }
  return changes;
}

export function compareBlocks(beforeDoc: PMNode, afterDoc: PMNode) {
  const before = collectBlocks(beforeDoc);
  const after = collectBlocks(afterDoc);
  const tokens = new Map<string, number>();
  function token(block: Block): number {
    const existing = tokens.get(block.key);
    if (existing !== undefined) return existing;
    const id = tokens.size;
    tokens.set(block.key, id);
    return id;
  }
  const alignment = diffArrays(before.map(token), after.map(token), {
    maxEditLength: RENDERED_CHANGE_CEILING,
  });
  if (!alignment) return { ok: false, reason: 'ceiling' } as const;
  const changes: SpanChange[] = [];
  const markChanges: MarkChange[] = [];
  let ai = 0;
  let bi = 0;
  let cursor = 0;
  for (const operation of alignment) {
    for (let i = 0; i < operation.count; i++) {
      if (operation.removed) {
        const block = before[ai++];
        changes.push({ fromA: block.from, toA: block.to, fromB: cursor, toB: cursor });
      } else if (operation.added) {
        const block = after[bi++];
        changes.push({ fromA: 0, toA: 0, fromB: block.from, toB: block.to });
        cursor = block.to;
      } else {
        markChanges.push(...compareMarks(before[ai++], after[bi]));
        cursor = after[bi++].to;
      }
      if (changes.length + markChanges.length > RENDERED_CHANGE_CEILING)
        return { ok: false, reason: 'ceiling' } as const;
    }
  }
  return { ok: true, changes, markChanges } as const;
}
