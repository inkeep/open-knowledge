import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema, type JSONContent } from '@tiptap/core';
import { describe, expect, test } from 'vitest';

import { sliceToFallbackHtml } from './serialize.ts';

const schema = getSchema(sharedExtensions);
const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function formula(value: string): JSONContent {
  return { type: 'mathInline', attrs: { formula: value, sourceDelimiter: '$' } };
}

function text(value: string): JSONContent {
  return { type: 'text', text: value };
}

function copiedBlocksHtml(...paragraphs: JSONContent[][]): string {
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: paragraphs.map((inline) => ({ type: 'paragraph', content: inline })),
  });
  return sliceToFallbackHtml(doc.slice(0, doc.content.size), schema, mdManager);
}

function copiedHtml(...inline: JSONContent[]): string {
  return copiedBlocksHtml(inline);
}

function formulaSpan(value: string): string {
  return `<span data-math-inline="" data-formula="${value}" data-source-delimiter="$">$${value}$</span>`;
}

describe('rich-text fallback for copied single-dollar formulas', () => {
  test('keeps literal text spelled like a formula as text after the formulas', () => {
    expect(
      copiedHtml(
        text('Use '),
        formula('a+1'),
        text(' and '),
        formula('b+2'),
        text(', not $a+1$ costs.'),
      ),
    ).toBe(`<p>Use ${formulaSpan('a+1')} and ${formulaSpan('b+2')}, not $a+1$ costs.</p>`);
  });

  test('keeps literal text spelled like a formula as text before and between formulas', () => {
    expect(
      copiedHtml(
        text('Not $a+1$ but '),
        formula('a+1'),
        text(', $a+1$ again, then '),
        formula('a+1'),
      ),
    ).toBe(`<p>Not $a+1$ but ${formulaSpan('a+1')}, $a+1$ again, then ${formulaSpan('a+1')}</p>`);
  });

  test('keeps a literal in a later paragraph as text when an empty paragraph sits between', () => {
    expect(
      copiedBlocksHtml(
        [text('First '), formula('a+1')],
        [],
        [text('Then $a+1$ and '), formula('b+2')],
      ),
    ).toBe(`<p>First ${formulaSpan('a+1')}</p>\n<p>Then $a+1$ and ${formulaSpan('b+2')}</p>`);
  });

  test('marks a formula beside an email domain and underscore emphasis without changing them', () => {
    expect(copiedHtml(text('Send to '), formula('x'), text('@example.com today'))).toBe(
      `<p>Send to ${formulaSpan('x')}@example.com today</p>`,
    );
    expect(
      copiedHtml(
        { type: 'text', text: 'Estimate', marks: [{ type: 'emphasis' }] },
        formula('x+1'),
        text(' now.'),
      ),
    ).toBe(`<p><em>Estimate</em>${formulaSpan('x+1')} now.</p>`);
  });
});
