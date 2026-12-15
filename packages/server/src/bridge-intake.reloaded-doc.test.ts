import { applyFastDiff, stripFrontmatter } from '@inkeep/openknowledge-core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { deriveFragmentFromYtext } from './bridge-intake.ts';
import { mdManager, schema } from './md-manager.ts';
import { STAGED_DERIVE_ORIGIN } from './staged-write-origin.ts';

const TABLE_ROWS = Array.from(
  { length: 40 },
  (_, i) =>
    `| [Issue ${i}](https://example.com/issues/${i}) | **owner ${i}** | \`state-${i}\` | [doc](https://docs.example.com/${i}) |`,
).join('\n');

const NOTES = Array.from(
  { length: 30 },
  (_, i) => `- note ${i} links [ref ${i}](https://notes.example.com/${i}) and \`x${i}\``,
).join('\n');

const TRACKER = `# Tracker\n\nIntro with a [link](https://a.example.com/c), [another](https://b.example.com/d) and \`code\`.\n\n| Issue | Owner | State | Doc |\n| :- | - | -: | - |\n${TABLE_ROWS}\n\n## Notes\n\n${NOTES}\n`;

interface UpdateShape {
  readonly bytes: number;
  readonly strings: number;
  readonly formats: number;
  readonly anys: number;
}

function shapeOf(updates: readonly Uint8Array[]): UpdateShape {
  if (updates.length === 0) return { bytes: 0, strings: 0, formats: 0, anys: 0 };
  const merged = Y.mergeUpdates([...updates]);
  const shape = { bytes: merged.byteLength, strings: 0, formats: 0, anys: 0 };
  for (const struct of Y.decodeUpdate(merged).structs) {
    if (!(struct instanceof Y.Item)) continue;
    if (struct.content instanceof Y.ContentString) shape.strings += 1;
    if (struct.content instanceof Y.ContentFormat) shape.formats += 1;
    if (struct.content instanceof Y.ContentAny) shape.anys += 1;
  }
  return shape;
}

function recordUpdates(doc: Y.Doc, mutate: () => void): UpdateShape {
  const updates: Uint8Array[] = [];
  const onUpdate = (update: Uint8Array) => updates.push(update);
  doc.on('update', onUpdate);
  try {
    doc.transact(mutate, STAGED_DERIVE_ORIGIN);
  } finally {
    doc.off('update', onUpdate);
  }
  return shapeOf(updates);
}

function seededDoc(markdown: string): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    doc.getText('source').insert(0, markdown);
    deriveFragmentFromYtext(doc);
  }, STAGED_DERIVE_ORIGIN);
  return doc;
}

function reloaded(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

function fragmentJson(doc: Y.Doc): unknown {
  return yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema).toJSON();
}

function parsedJson(markdown: string): unknown {
  return schema
    .nodeFromJSON(mdManager.parseWithFallback(stripFrontmatter(markdown).body, undefined))
    .toJSON();
}

function editSource(doc: Y.Doc, next: string): UpdateShape {
  const ytext = doc.getText('source');
  return recordUpdates(doc, () => {
    applyFastDiff(ytext, ytext.toString(), next);
    deriveFragmentFromYtext(doc);
  });
}

describe('deriveFragmentFromYtext on a document reloaded from its stored update', () => {
  test('writes nothing when the source is unchanged', () => {
    const doc = reloaded(seededDoc(TRACKER));
    const before = fragmentJson(doc);

    const shape = recordUpdates(doc, () => deriveFragmentFromYtext(doc));

    expect(shape.bytes).toBe(0);
    expect(fragmentJson(doc)).toEqual(before);
    expect(doc.getText('source').toString()).toBe(TRACKER);
  });

  test('writes an update proportional to a one-line insertion', () => {
    const doc = reloaded(seededDoc(TRACKER));
    const next = TRACKER.replace('## Notes\n', '## Notes\n\nA new paragraph.\n');

    const shape = editSource(doc, next);

    expect(shape.formats).toBe(0);
    expect(shape.bytes).toBeLessThan(1_000);
    expect(doc.getText('source').toString()).toBe(next);
    expect(fragmentJson(doc)).toEqual(parsedJson(next));
    expect(fragmentJson(doc)).toEqual(fragmentJson(seededDoc(next)));
  });

  test('inserts a paragraph above linked paragraphs without rewriting them', () => {
    const paragraphs = Array.from(
      { length: 30 },
      (_, i) => `Paragraph ${i} cites [source ${i}](https://cite.example.com/${i}).`,
    ).join('\n\n');
    const markdown = `# Sources\n\n${paragraphs}\n`;
    const doc = reloaded(seededDoc(markdown));
    const next = markdown.replace('# Sources\n\n', '# Sources\n\nA new first paragraph.\n\n');

    const shape = editSource(doc, next);

    expect(shape.formats).toBe(0);
    expect(shape.bytes).toBeLessThan(500);
    expect(fragmentJson(doc)).toEqual(parsedJson(next));
  });

  test('keeps the link marks of an edited paragraph instead of rewriting them', () => {
    const doc = reloaded(seededDoc(TRACKER));
    const next = TRACKER.replace('Intro with a', 'Intro text with a');

    const shape = editSource(doc, next);

    expect(shape.formats).toBe(0);
    expect(shape.bytes).toBeLessThan(500);
    expect(fragmentJson(doc)).toEqual(parsedJson(next));
  });

  test('keeps the unchanged attributes of a table whose cell is edited', () => {
    const doc = reloaded(seededDoc(TRACKER));
    const next = TRACKER.replace('**owner 7**', '**owner 77**');

    const shape = editSource(doc, next);

    expect(shape.anys).toBe(0);
    expect(shape.formats).toBe(0);
    expect(shape.bytes).toBeLessThan(500);
    expect(fragmentJson(doc)).toEqual(parsedJson(next));
  });
});
