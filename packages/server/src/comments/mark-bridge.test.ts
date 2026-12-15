import { COMMENT_THREAD_MARK_NAME, findCommentThreadRange } from '@inkeep/openknowledge-core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { mdManager, schema } from '../md-manager.ts';
import { fragmentHasCommentThreadMark, withPreservedCommentThreadMarks } from './mark-bridge.ts';

function parse(markdown: string): PmNode {
  return schema.nodeFromJSON(mdManager.parse(markdown));
}

function rangeOf(doc: PmNode, phrase: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null || !node.isText || node.text == null) return true;
    const at = node.text.indexOf(phrase);
    if (at !== -1) found = { from: pos + at, to: pos + at + phrase.length };
    return true;
  });
  if (found === null) throw new Error(`phrase not found: ${phrase}`);
  return found;
}

function findImage(doc: PmNode): number {
  let at: number | null = null;
  doc.descendants((node, pos) => {
    if (at === null && node.type.name === 'image') at = pos;
    return true;
  });
  if (at === null) throw new Error('no image node in fixture');
  return at;
}

function withThread(doc: PmNode, phrase: string, threadId: string): PmNode {
  const { from, to } = rangeOf(doc, phrase);
  const transform = new Transform(doc);
  transform.addMark(from, to, schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId }));
  return transform.doc;
}

function fragmentHolding(node: PmNode): { doc: Y.Doc; fragment: Y.XmlFragment } {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  doc.transact(() => {
    updateYFragment(doc, fragment, node, { mapping: new Map(), isOMark: new Map() });
  });
  return { doc, fragment };
}

describe('fragmentHasCommentThreadMark', () => {
  test('is false for a document nobody has commented on', () => {
    const { fragment } = fragmentHolding(parse('Alpha beta.\n\n- list item\n\n> quoted line'));

    expect(fragmentHasCommentThreadMark(fragment)).toBe(false);
  });

  test('is true once a thread mark lands anywhere in the tree', () => {
    const marked = withThread(
      parse('Alpha beta.\n\n- a nested list item\n\n> quoted line'),
      'nested list',
      'thread-1',
    );
    const { fragment } = fragmentHolding(marked);

    expect(fragmentHasCommentThreadMark(fragment)).toBe(true);
  });

  test('is true when the mark is carried on an inline element rather than a text run', () => {
    const doc = parse('Before ![alt text](pic.png) after.');
    const image = findImage(doc);
    const transform = new Transform(doc);
    transform.addMark(
      image,
      image + 1,
      schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId: 'thread-1' }),
    );
    const { fragment } = fragmentHolding(transform.doc);

    expect(findCommentThreadRange(transform.doc, 'thread-1')).not.toBeNull();
    expect(fragmentHasCommentThreadMark(fragment)).toBe(true);
  });
});

describe('withPreservedCommentThreadMarks', () => {
  test('returns the parsed node untouched when the live fragment has no thread marks', () => {
    const { fragment } = fragmentHolding(parse('Alpha beta gamma.'));
    const rebuilt = parse('Alpha beta gamma delta.');

    expect(withPreservedCommentThreadMarks(fragment, schema, rebuilt)).toBe(rebuilt);
  });

  test('carries a live mark onto the rebuilt node when the passage survives', () => {
    const { fragment } = fragmentHolding(
      withThread(parse('Intro line.\n\nAlpha beta gamma delta.'), 'beta gamma', 'thread-1'),
    );

    const derived = withPreservedCommentThreadMarks(
      fragment,
      schema,
      parse('Rewritten intro.\n\nAlpha beta gamma delta.'),
    );
    const range = findCommentThreadRange(derived, 'thread-1');

    expect(range).not.toBeNull();
    expect(derived.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe('beta gamma');
  });

  test('drops the mark when the commented passage is gone from the rebuilt node', () => {
    const { fragment } = fragmentHolding(
      withThread(parse('Alpha beta gamma delta.'), 'beta gamma', 'thread-1'),
    );

    const derived = withPreservedCommentThreadMarks(
      fragment,
      schema,
      parse('An entirely different sentence.'),
    );

    expect(findCommentThreadRange(derived, 'thread-1')).toBeNull();
  });

  test.each([
    { name: 'prose', body: 'Alpha beta gamma delta.', phrase: 'beta gamma' },
    {
      name: 'a single-line code selection',
      body: '```ts\nconst timeoutMs = 5000;\n```',
      phrase: '5000',
    },
    {
      name: 'a multiline code selection',
      body: '```ts\nconst min = 1000;\nconst max = 5000;\nconst timeoutMs = Math.min(min, max);\n```',
      phrase: 'const min = 1000;\nconst max = 5000;',
    },
  ])('a preserved mark on $name survives writing back into the fragment', ({ body, phrase }) => {
    const { doc, fragment } = fragmentHolding(
      withThread(parse(`Intro line.\n\n${body}`), phrase, 'thread-1'),
    );
    const rebuilt = parse(`Rewritten intro.\n\n${body}`);
    const derived = withPreservedCommentThreadMarks(fragment, schema, rebuilt);
    doc.transact(() => {
      updateYFragment(doc, fragment, derived, { mapping: new Map(), isOMark: new Map() });
    });

    const live = yXmlFragmentToProseMirrorRootNode(fragment, schema);

    expect(findCommentThreadRange(live, 'thread-1')).toEqual({
      threadId: 'thread-1',
      ...rangeOf(rebuilt, phrase),
    });
    expect(mdManager.serialize(live.toJSON())).toBe(mdManager.serialize(rebuilt.toJSON()));
  });
});
