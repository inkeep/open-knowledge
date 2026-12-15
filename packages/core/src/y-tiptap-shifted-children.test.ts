import { getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from './extensions/shared.ts';
import { MarkdownManager } from './markdown/index.ts';

const schema = getSchema(sharedExtensions);
const mdManager = new MarkdownManager({ extensions: sharedExtensions });

interface Binding {
  readonly mapping: Map<Y.AbstractType<unknown>, PmNode | PmNode[]>;
  readonly isOMark: Map<unknown, boolean>;
}

const binding = (): Binding => ({ mapping: new Map(), isOMark: new Map() });

const parse = (markdown: string): PmNode => schema.nodeFromJSON(mdManager.parse(markdown));

function storedDoc(markdown: string): Y.Doc {
  const writer = new Y.Doc();
  updateYFragment(writer, writer.getXmlFragment('default'), parse(markdown), binding());
  const reloaded = new Y.Doc();
  Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(writer));
  writer.destroy();
  return reloaded;
}

interface UpdateShape {
  readonly bytes: number;
  readonly formats: number;
  readonly createdTypes: number;
}

function sync(doc: Y.Doc, target: PmNode, meta: Binding = binding()): UpdateShape {
  const updates: Uint8Array[] = [];
  const record = (update: Uint8Array) => updates.push(update);
  doc.on('update', record);
  try {
    updateYFragment(doc, doc.getXmlFragment('default'), target, meta);
  } finally {
    doc.off('update', record);
  }
  if (updates.length === 0) return { bytes: 0, formats: 0, createdTypes: 0 };
  const merged = Y.mergeUpdates(updates);
  let formats = 0;
  let createdTypes = 0;
  for (const struct of Y.decodeUpdate(merged).structs) {
    if (!(struct instanceof Y.Item)) continue;
    if (struct.content instanceof Y.ContentFormat) formats += 1;
    if (struct.content instanceof Y.ContentType) createdTypes += 1;
  }
  return { bytes: merged.byteLength, formats, createdTypes };
}

const readBack = (doc: Y.Doc) =>
  yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema).toJSON();

const commitRow = (n: number) =>
  `| 2026-10-${String(1 + (n % 28)).padStart(2, '0')} | [\`c${n}\`](https://github.com/inkeep/agents-private/commit/c${n}) Fix ${n} ([#${5000 + n}](https://github.com/inkeep/agents-private/pull/${5000 + n})) |`;

function commitsTable(newest: number, count: number): string {
  const rows = Array.from({ length: count }, (_, i) => commitRow(newest - i));
  return `## Commits\n\n| Date | Commit |\n| - | - |\n${rows.join('\n')}\n\n\`\`\`mermaid\nflowchart LR\n  a --> b\n\`\`\`\n`;
}

function tableRows(doc: Y.Doc): Y.XmlElement[] {
  const table = doc
    .getXmlFragment('default')
    .toArray()
    .find((child) => child instanceof Y.XmlElement && child.nodeName === 'table');
  if (!(table instanceof Y.XmlElement)) throw new Error('no table in the fragment');
  return table.toArray() as Y.XmlElement[];
}

const rowLabel = (row: Y.XmlElement) => row.toArray()[1]?.toString() ?? '';

describe('updateYFragment keeps children that only moved', () => {
  test('rows added at the top of a table and dropped at its bottom leave the other rows in place', () => {
    const doc = storedDoc(commitsTable(60, 60));
    const kept = new Map(tableRows(doc).map((row) => [rowLabel(row), row]));
    const target = parse(commitsTable(63, 60));
    const insertOnly = sync(storedDoc(commitsTable(60, 60)), parse(commitsTable(63, 63)));

    const shape = sync(doc, target);

    expect(readBack(doc)).toEqual(target.toJSON());
    const rows = tableRows(doc);
    for (const row of rows.slice(4)) expect(kept.get(rowLabel(row))).toBe(row);
    expect(shape.createdTypes).toBe(insertOnly.createdTypes);
    expect(shape.formats).toBe(insertOnly.formats);
    expect(shape.bytes).toBeLessThan(insertOnly.bytes + 200);
  });

  test('a paragraph removed near the start and another added near the end leave the rest in place', () => {
    const paragraphs = Array.from(
      { length: 40 },
      (_, i) => `Paragraph ${i} cites [source ${i}](https://cite.example.com/${i}).`,
    );
    const doc = storedDoc(paragraphs.join('\n\n'));
    const before = doc.getXmlFragment('default').toArray();
    const next = [...paragraphs.slice(0, 2), ...paragraphs.slice(3, 38), 'A new paragraph.'];
    next.push(...paragraphs.slice(38));
    const target = parse(next.join('\n\n'));

    const shape = sync(doc, target);

    expect(readBack(doc)).toEqual(target.toJSON());
    const after = doc.getXmlFragment('default').toArray();
    const kept = [...before.slice(0, 2), ...before.slice(3, 38), undefined, ...before.slice(38)];
    expect(after.map((child, i) => child === kept[i])).toEqual(
      kept.map((child) => child !== undefined),
    );
    expect(shape.createdTypes).toBe(2);
    expect(shape.formats).toBe(0);
  });

  test('a rewrite larger than the alignment budget still converges', () => {
    const doc = storedDoc(
      Array.from({ length: 300 }, (_, i) => `Old paragraph ${i}.`).join('\n\n'),
    );
    const target = parse(Array.from({ length: 280 }, (_, i) => `New ${i}.`).join('\n\n'));

    sync(doc, target);

    expect(readBack(doc)).toEqual(target.toJSON());
  });
});

const block = fc.integer({ min: 0, max: 9_999 });

type Edit =
  | { readonly kind: 'insert'; readonly at: number; readonly id: number }
  | { readonly kind: 'delete'; readonly at: number }
  | { readonly kind: 'modify'; readonly at: number };

const edit: fc.Arbitrary<Edit> = fc.oneof(
  fc.record({ kind: fc.constant('insert' as const), at: fc.nat(), id: block }),
  fc.record({ kind: fc.constant('delete' as const), at: fc.nat() }),
  fc.record({ kind: fc.constant('modify' as const), at: fc.nat() }),
);

function applyEdits(start: readonly string[], edits: readonly Edit[]): string[] {
  const out = [...start];
  for (const step of edits) {
    if (step.kind === 'insert') {
      out.splice(step.at % (out.length + 1), 0, `Inserted block ${step.id}-${out.length}.`);
    } else if (out.length > 0 && step.kind === 'delete') {
      out.splice(step.at % out.length, 1);
    } else if (out.length > 0) {
      const index = step.at % out.length;
      out[index] = `${out[index]?.slice(0, -1)} edited.`;
    }
  }
  return out;
}

function blocksOf(lines: readonly string[]): string {
  return lines
    .map((line, i) =>
      i % 5 === 4 ? `| ${line} | [link](https://x.example.com/${i}) |\n| - | - |` : line,
    )
    .join('\n\n');
}

describe('updateYFragment child alignment properties', () => {
  test('any edit script converges and keeps the binding mapping consistent', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 30 }),
        fc.array(edit, { maxLength: 12 }),
        (size, edits) => {
          const start = Array.from(
            { length: size },
            (_, i) => `Block ${i} [ref](https://r.example.com/${i}).`,
          );
          const doc = storedDoc(blocksOf(start));
          const target = parse(blocksOf(applyEdits(start, edits)));
          const meta = binding();

          sync(doc, target, meta);

          expect(readBack(doc)).toEqual(target.toJSON());
          const children = doc.getXmlFragment('default').toArray();
          target.forEach((node, _offset, index) => {
            expect(meta.mapping.get(children[index] as Y.XmlElement)).toBe(node);
          });
        },
      ),
      { numRuns: 300 },
    );
  });

  test('inserting and deleting whole blocks never rewrites a surviving block', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }),
        fc.array(
          edit.filter((step) => step.kind !== 'modify'),
          { maxLength: 12 },
        ),
        (size, edits) => {
          const start = Array.from(
            { length: size },
            (_, i) => `Block ${i} [ref](https://r.example.com/${i}).`,
          );
          const doc = storedDoc(start.join('\n\n'));
          const original = new Map(
            doc
              .getXmlFragment('default')
              .toArray()
              .map((child, i) => [start[i], child]),
          );
          const next = applyEdits(start, edits);

          sync(doc, parse(next.join('\n\n')));

          const children = doc.getXmlFragment('default').toArray();
          next.forEach((line, i) => {
            const survivor = original.get(line);
            if (survivor) expect(children[i]).toBe(survivor);
          });
        },
      ),
      { numRuns: 300 },
    );
  });
});
