import { getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from './extensions/shared.ts';
import { MarkdownManager } from './markdown/index.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

const meta = () => ({ mapping: new Map(), isOMark: new Map() });

const commitRow = (n: number, author = 'Andrew') =>
  `| 2026-10-${String(1 + (n % 28)).padStart(2, '0')} | Fix tracker regression ${n} ([#${5000 + n}](https://github.com/inkeep/agents-private/pull/${5000 + n})) | ${author} |`;

function details(authors: Record<number, string> = {}): string {
  return [
    '# Launch tracker',
    '',
    '<details>',
    '<summary>Commits, newest first</summary>',
    '',
    '| Date | Commit | Author |',
    '| - | - | - |',
    ...Array.from({ length: 120 }, (_, i) => commitRow(400 - i, authors[i])),
    '',
    '</details>',
    '',
  ].join('\n');
}

function codeBlock(changed: Record<number, string> = {}): string {
  return [
    '```html preview',
    ...Array.from(
      { length: 80 },
      (_, i) => changed[i] ?? `<div class="card" data-id="w${i}"><b>${40 + (i % 50)}%</b></div>`,
    ),
    '```',
    '',
  ].join('\n');
}

const pm = (md: string): PmNode => schema.nodeFromJSON(mdManager.parse(md));

function derive(doc: Y.Doc, md: string): number {
  let bytes = 0;
  const onUpdate = (update: Uint8Array) => {
    bytes += update.length;
  };
  doc.on('update', onUpdate);
  doc.transact(() => updateYFragment(doc, doc.getXmlFragment('default'), pm(md), meta()));
  doc.off('update', onUpdate);
  return bytes;
}

function derived(md: string): Y.Doc {
  const doc = new Y.Doc();
  derive(doc, md);
  return doc;
}

function components(doc: Y.Doc): Y.XmlElement[] {
  const found: Y.XmlElement[] = [];
  const walk = (node: Y.XmlFragment | Y.XmlElement) => {
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === 'jsxComponent') found.push(child);
      walk(child);
    }
  };
  walk(doc.getXmlFragment('default'));
  return found;
}

const read = (doc: Y.Doc) =>
  yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema);

function peerOf(doc: Y.Doc): Y.Doc {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  return peer;
}

describe('a component source stored as text', () => {
  test('every reader sees the source as the same string the parser produced', () => {
    const md = details();
    const doc = derived(md);
    const [accordion] = components(doc);

    expect(accordion?.getAttribute('sourceRaw')).toBeInstanceOf(Y.Text);
    expect(read(doc).toJSON()).toEqual(pm(md).toJSON());
    expect(read(peerOf(doc)).toJSON()).toEqual(pm(md).toJSON());
    expect(read(doc).child(1).attrs.sourceRaw).toBe(pm(md).child(1).attrs.sourceRaw);
    expect(mdManager.serialize(read(doc).toJSON())).toBe(md);
  });

  test('an edit inside a container component stores a diff of its source, not the whole source', () => {
    const doc = derived(details());
    const sourceBytes = String(components(doc)[0]?.getAttribute('sourceRaw')).length;
    const next = details({ 3: 'Mira', 40: 'Sam', 90: 'Lee' });

    const bytes = derive(doc, next);

    expect(sourceBytes).toBeGreaterThan(10_000);
    expect(bytes).toBeLessThan(600);
    expect(read(doc).toJSON()).toEqual(pm(next).toJSON());
    expect(mdManager.serialize(read(doc).toJSON())).toBe(next);
  });

  test('a peer that receives the diff reads the new source', () => {
    const doc = derived(details());
    const peer = peerOf(doc);
    const next = details({ 7: 'Mira' });
    const before = Y.encodeStateVector(doc);

    derive(doc, next);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, before));

    expect(read(peer).toJSON()).toEqual(pm(next).toJSON());
  });

  test('re-deriving an unchanged document writes nothing', () => {
    const md = details();
    const doc = derived(md);

    expect(derive(doc, md)).toBe(0);
  });

  test('a source stored as a plain string by an earlier version is read as is and becomes text on its first change', () => {
    const md = details();
    const doc = derived(md);
    const accordion = components(doc)[0];
    if (!accordion) throw new Error('no accordion');
    doc.transact(() =>
      accordion.setAttribute('sourceRaw', String(accordion.getAttribute('sourceRaw'))),
    );
    expect(typeof accordion.getAttribute('sourceRaw')).toBe('string');

    expect(derive(doc, md)).toBe(0);

    const next = details({ 12: 'Sam' });
    derive(doc, next);
    expect(accordion.getAttribute('sourceRaw')).toBeInstanceOf(Y.Text);
    expect(read(doc).toJSON()).toEqual(pm(next).toJSON());
  });

  test('moving a component re-creates its source as new text that a synced peer reads', () => {
    const doc = derived(details());
    const peer = peerOf(doc);
    const current = read(doc);
    const moved = current.type.create(current.attrs, [current.child(1), current.child(0)]);
    const before = Y.encodeStateVector(doc);

    doc.transact(() => updateYFragment(doc, doc.getXmlFragment('default'), moved, meta()));
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, before));

    expect(components(peer)[0]?.getAttribute('sourceRaw')).toBeInstanceOf(Y.Text);
    expect(read(peer).toJSON()).toEqual(moved.toJSON());
  });

  test('undoing the removal of a component restores its source on every peer', () => {
    const md = details();
    const doc = derived(md);
    const fragment = doc.getXmlFragment('default');
    const undo = new Y.UndoManager(fragment);
    const index = fragment
      .toArray()
      .findIndex((node) => components(doc).includes(node as Y.XmlElement));

    doc.transact(() => fragment.delete(index, 1));
    expect(components(doc)).toHaveLength(0);
    undo.undo();

    expect(read(doc).toJSON()).toEqual(pm(md).toJSON());
    expect(read(peerOf(doc)).toJSON()).toEqual(pm(md).toJSON());
  });

  test('a short source stays a plain string', () => {
    const doc = derived('> [!NOTE]\n> Short.\n');
    const [callout] = components(doc);

    expect(typeof callout?.getAttribute('sourceRaw')).toBe('string');
  });
});

describe('a code block edited in several places', () => {
  test('stores the changed lines, not the span between the first and last change', () => {
    const doc = derived(codeBlock());
    const next = codeBlock({
      4: '<div class="card" data-id="w4"><b>49%</b></div>',
      41: '<div class="card" data-id="w41"><b>12%</b></div>',
      77: '<div class="card" data-id="w77"><b>3%</b></div>',
    });

    const bytes = derive(doc, next);

    expect(bytes).toBeLessThan(250);
    expect(mdManager.serialize(read(doc).toJSON())).toBe(next);
  });
});

const line = fc.stringMatching(/^[a-z0-9 %<>"=/-]{0,24}$/);
const lines = fc.array(line, { maxLength: 40 });

const edits = (base: string[]) =>
  fc
    .array(
      fc.record({
        at: fc.nat(),
        kind: fc.constantFrom('insert', 'delete', 'replace', 'type'),
        text: line,
      }),
      { maxLength: 12 },
    )
    .map((ops) => {
      const out = [...base];
      for (const op of ops) {
        const at = out.length === 0 ? 0 : op.at % (out.length + 1);
        if (op.kind === 'insert' || out.length === 0) out.splice(at, 0, op.text);
        else if (op.kind === 'delete') out.splice(Math.min(at, out.length - 1), 1);
        else if (op.kind === 'replace') out[Math.min(at, out.length - 1)] = op.text;
        else {
          const i = Math.min(at, out.length - 1);
          out[i] = `${out[i]}${op.text.slice(0, 2)}`;
        }
      }
      return out;
    });

const codeDoc = (text: string) =>
  schema.node('doc', null, [
    schema.node('codeBlock', { language: 'text' }, text ? [schema.text(text)] : []),
  ]);
const componentDoc = (sourceRaw: string) =>
  schema.node('doc', null, [schema.node('jsxComponent', { componentName: 'Raw', sourceRaw })]);

describe('character diffs converge', () => {
  for (const [label, build, value] of [
    ['code block text', codeDoc, (node: PmNode) => node.firstChild?.textContent ?? ''],
    [
      'component source',
      componentDoc,
      (node: PmNode) => String(node.firstChild?.attrs.sourceRaw ?? ''),
    ],
  ] as const) {
    test(`${label}: any edit leaves every peer with exactly the new value`, () => {
      fc.assert(
        fc.property(
          lines.chain((base) => fc.tuple(fc.constant(base), edits(base))),
          ([base, edited]) => {
            const before = `${base.join('\n')}\n${'x'.repeat(80)}`;
            const after = `${edited.join('\n')}\n${'x'.repeat(80)}`;
            const doc = new Y.Doc();
            const fragment = doc.getXmlFragment('default');
            doc.transact(() => updateYFragment(doc, fragment, build(before), meta()));
            const peer = peerOf(doc);
            const vector = Y.encodeStateVector(doc);
            doc.transact(() => updateYFragment(doc, fragment, build(after), meta()));
            Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, vector));

            expect(value(read(doc))).toBe(after);
            expect(value(read(peer))).toBe(after);
          },
        ),
        { numRuns: 300 },
      );
    });
  }

  test('two peers changing the same source concurrently agree on one value', () => {
    fc.assert(
      fc.property(
        lines.chain((base) => fc.tuple(fc.constant(base), edits(base), edits(base))),
        ([base, left, right]) => {
          const pad = 'y'.repeat(80);
          const doc = new Y.Doc();
          doc.transact(() =>
            updateYFragment(
              doc,
              doc.getXmlFragment('default'),
              componentDoc(`${base.join('\n')}${pad}`),
              meta(),
            ),
          );
          const a = peerOf(doc);
          const b = peerOf(doc);
          a.transact(() =>
            updateYFragment(
              a,
              a.getXmlFragment('default'),
              componentDoc(`${left.join('\n')}${pad}`),
              meta(),
            ),
          );
          b.transact(() =>
            updateYFragment(
              b,
              b.getXmlFragment('default'),
              componentDoc(`${right.join('\n')}${pad}`),
              meta(),
            ),
          );
          Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
          Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

          expect(read(a).toJSON()).toEqual(read(b).toJSON());
          expect(typeof read(a).firstChild?.attrs.sourceRaw).toBe('string');
        },
      ),
      { numRuns: 200 },
    );
  });
});
