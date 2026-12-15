import { getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { describe, expect, test } from 'vitest';
import {
  COMMENT_THREAD_MARK_NAME,
  findCommentThreadRange,
  findCommentThreadRanges,
} from '../extensions/comment-thread-mark.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import { MarkdownManager } from '../markdown/index.ts';
import { captureCommentThreadAnchors, reattachCommentThreadMarks } from './thread-mark-bridge.ts';

const schema = getSchema(sharedExtensions);
const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function parse(markdown: string): PmNode {
  return schema.nodeFromJSON(mdManager.parse(markdown));
}

function rangeOf(doc: PmNode, phrase: string, occurrence = 1): { from: number; to: number } {
  let seen = 0;
  let found: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null || !node.isText || node.text == null) return true;
    let at = node.text.indexOf(phrase);
    while (at !== -1) {
      seen += 1;
      if (seen === occurrence) {
        found = { from: pos + at, to: pos + at + phrase.length };
        return true;
      }
      at = node.text.indexOf(phrase, at + 1);
    }
    return true;
  });
  if (found === null) throw new Error(`no occurrence ${occurrence} of ${JSON.stringify(phrase)}`);
  return found;
}

function withThread(doc: PmNode, phrase: string, threadId: string, occurrence = 1): PmNode {
  const { from, to } = rangeOf(doc, phrase, occurrence);
  const transform = new Transform(doc);
  transform.addMark(from, to, schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId }));
  return transform.doc;
}

function threadText(doc: PmNode, threadId: string): string | null {
  const range = findCommentThreadRange(doc, threadId);
  return range === null ? null : doc.textBetween(range.from, range.to);
}

function rebuild(markedOld: PmNode, newMarkdown: string): PmNode {
  return reattachCommentThreadMarks(parse(newMarkdown), captureCommentThreadAnchors(markedOld));
}

describe('capture', () => {
  test('captures the quoted passage and its surrounding context per thread', () => {
    const marked = withThread(parse('Alpha beta gamma delta.'), 'beta gamma', 'thread-1');

    expect(captureCommentThreadAnchors(marked)).toEqual([
      {
        threadId: 'thread-1',
        quote: 'beta gamma',
        prefix: 'Alpha ',
        suffix: ' delta.',
        uniqueInSource: true,
      },
    ]);
  });

  test('records that a repeated passage was already ambiguous in the source', () => {
    const marked = withThread(parse('One target here.\n\nTwo target there.'), 'target', 'thread-1');

    expect(captureCommentThreadAnchors(marked)[0]?.uniqueInSource).toBe(false);
  });

  test('captures each thread separately when several passages are commented', () => {
    const once = withThread(parse('Alpha beta.\n\nGamma delta.'), 'Alpha', 'thread-1');
    const twice = withThread(once, 'delta', 'thread-2');

    expect(captureCommentThreadAnchors(twice).map((a) => [a.threadId, a.quote])).toEqual([
      ['thread-1', 'Alpha'],
      ['thread-2', 'delta'],
    ]);
  });

  test('a document with no thread marks captures nothing', () => {
    expect(captureCommentThreadAnchors(parse('Alpha beta gamma.'))).toEqual([]);
  });
});

describe('reattach after a rebuild', () => {
  test('an unchanged rebuild puts the mark back on the same words', () => {
    const source = 'Alpha beta gamma delta.';
    const marked = withThread(parse(source), 'beta gamma', 'thread-1');

    expect(threadText(rebuild(marked, source), 'thread-1')).toBe('beta gamma');
  });

  test('an edit in another block leaves the mark on its own words', () => {
    const marked = withThread(
      parse('Intro paragraph.\n\nAlpha beta gamma delta.'),
      'beta gamma',
      'thread-1',
    );

    const rebuilt = rebuild(marked, 'Rewritten intro.\n\nAlpha beta gamma delta.');

    expect(threadText(rebuilt, 'thread-1')).toBe('beta gamma');
  });

  test('an edit inside the same block but outside the range keeps the mark', () => {
    const marked = withThread(parse('Alpha beta gamma delta.'), 'beta gamma', 'thread-1');

    const rebuilt = rebuild(marked, 'Alpha beta gamma delta epsilon.');

    expect(threadText(rebuilt, 'thread-1')).toBe('beta gamma');
  });

  test('every thread in a multi-thread document is reattached', () => {
    const once = withThread(parse('Alpha beta.\n\nGamma delta.'), 'Alpha', 'thread-1');
    const marked = withThread(once, 'delta', 'thread-2');

    const rebuilt = rebuild(marked, 'Alpha beta.\n\nGamma delta.\n\nA new closing line.');

    expect(threadText(rebuilt, 'thread-1')).toBe('Alpha');
    expect(threadText(rebuilt, 'thread-2')).toBe('delta');
  });

  test('a structured replacement of the passage carries the mark to the replacement', () => {
    const marked = withThread(
      parse('The quick brown fox jumps over the lazy dog.'),
      'quick brown fox',
      'thread-1',
    );

    const rebuilt = rebuild(marked, 'The swift red hound jumps over the lazy dog.');

    expect(threadText(rebuilt, 'thread-1')).toBe('swift red hound');
  });

  test('a passage that moves to another block follows its own words', () => {
    const marked = withThread(
      parse('Alpha beta gamma delta.\n\nSecond block.'),
      'beta gamma',
      'thread-1',
    );

    const rebuilt = rebuild(marked, 'Second block.\n\nAlpha beta gamma delta.');

    expect(threadText(rebuilt, 'thread-1')).toBe('beta gamma');
  });
});

describe('refusing to guess', () => {
  test('deleting the commented passage leaves no mark', () => {
    const marked = withThread(
      parse('The quick brown fox jumps over the lazy dog.'),
      'quick brown fox',
      'thread-1',
    );

    const rebuilt = rebuild(marked, 'Nothing of the original sentence survives here.');

    expect(findCommentThreadRanges(rebuilt)).toEqual([]);
  });

  test('deleting the passage while identical words survive elsewhere leaves no mark', () => {
    const marked = withThread(
      parse('First mentions the target phrase here.\n\nSecond mentions the target phrase too.'),
      'target phrase',
      'thread-1',
    );

    const rebuilt = rebuild(marked, 'Second mentions the target phrase too.');

    expect(findCommentThreadRanges(rebuilt)).toEqual([]);
  });

  test('indistinguishable repeated text leaves no mark rather than picking an occurrence', () => {
    const repeated = Array.from({ length: 40 }, () => 'ab').join(' ');
    const marked = withThread(parse(repeated), 'ab', 'thread-1', 10);

    const rebuilt = rebuild(marked, `${repeated} tail.`);

    expect(findCommentThreadRanges(rebuilt)).toEqual([]);
  });

  test('repeated text with distinguishable context resolves to the right occurrence', () => {
    const source = 'Alpha marker one.\n\nBeta marker two.';
    const marked = withThread(parse(source), 'marker', 'thread-1', 2);

    const rebuilt = rebuild(marked, 'Alpha marker one.\n\nBeta marker two.\n\nTail.');

    expect(findCommentThreadRange(rebuilt, 'thread-1')).toEqual({
      threadId: 'thread-1',
      ...rangeOf(rebuilt, 'marker', 2),
    });
  });
});

describe('documents without thread marks', () => {
  test('reattach returns the parsed node untouched when there is nothing to reattach', () => {
    const parsed = parse('Alpha beta gamma.');

    expect(reattachCommentThreadMarks(parsed, [])).toBe(parsed);
  });

  test('reattach returns the parsed node untouched when no anchor can be placed', () => {
    const marked = withThread(parse('Alpha beta gamma.'), 'beta', 'thread-1');
    const parsed = parse('Entirely different prose.');

    expect(reattachCommentThreadMarks(parsed, captureCommentThreadAnchors(marked))).toBe(parsed);
  });
});

describe('markdown stays free of thread metadata', () => {
  test('a rebuilt document with a reattached mark serializes to the input markdown', () => {
    const source = 'Alpha beta gamma delta.';
    const marked = withThread(parse(source), 'beta gamma', 'thread-1');
    const rebuilt = rebuild(marked, source);

    expect(findCommentThreadRange(rebuilt, 'thread-1')).not.toBeNull();
    expect(mdManager.serialize(rebuilt.toJSON())).toBe(mdManager.serialize(parse(source).toJSON()));
  });
});
