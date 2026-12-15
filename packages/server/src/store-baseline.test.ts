import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { sourceRendersAsBaseline, storeKeepsBaseline } from './store-baseline.ts';

const LISTED = '# Todo\n\n1. first\n1. second\n';

class TabDroppingManager extends MarkdownManager {
  override parseWithFallback(
    markdown: string,
    opts?: Parameters<MarkdownManager['parseWithFallback']>[1],
  ): ReturnType<MarkdownManager['parseWithFallback']> {
    return super.parseWithFallback(markdown.replace(/^\t/gm, '    '), opts);
  }
}

class FailingManager extends MarkdownManager {
  override parseWithFallback(): ReturnType<MarkdownManager['parseWithFallback']> {
    throw new Error('unparseable');
  }
}

const tabDropping = {
  documentName: 'notes',
  mdManager: new TabDroppingManager({ extensions: sharedExtensions }),
};

test('the source the file already holds keeps the baseline', () => {
  expect(storeKeepsBaseline(LISTED, LISTED)).toBe(true);
});

test('a renumbered ordered list keeps the baseline, since the bridge normal form numbers every item 1', () => {
  expect(storeKeepsBaseline(LISTED, '# Todo\n\n1. first\n2. second\n')).toBe(true);
});

test('frontmatter must stay as written', () => {
  const baseline = `---\ntitle: Todo\n---\n${LISTED}`;
  expect(
    storeKeepsBaseline(baseline, `---\ntitle: Todo\n---\n# Todo\n\n1. first\n2. second\n`),
  ).toBe(true);
  expect(storeKeepsBaseline(baseline, `---\ntitle: Done\n---\n${LISTED}`)).toBe(false);
});

test('a changed word is an edit, with or without the canonical baseline', () => {
  expect(storeKeepsBaseline(LISTED, '# Todo\n\n1. first\n1. third\n')).toBe(false);
  expect(
    storeKeepsBaseline(LISTED, '# Todo\n\n1. first\n1. third\n', { documentName: 'todo' }),
  ).toBe(false);
});

test('without the canonical baseline, added blank lines are an edit', () => {
  expect(storeKeepsBaseline('Line one\n\nLine two\n', 'Line one\n\n\n\nLine two\n')).toBe(false);
});

test('with the canonical baseline, added blank lines keep it, as on the Node server, because the bridge normal form folds blank runs', () => {
  expect(
    storeKeepsBaseline('Line one\n\nLine two\n', 'Line one\n\n\n\nLine two\n', {
      documentName: 'notes',
    }),
  ).toBe(true);
});

test('a source only the manager’s canonical form reaches keeps the baseline through the canonical clause alone', () => {
  expect(storeKeepsBaseline('\tfoo\n', '    foo\n')).toBe(false);
  expect(storeKeepsBaseline('\tfoo\n', '    foo\n', tabDropping)).toBe(true);
});

test('a canonical baseline that fails to parse is treated as not kept', () => {
  expect(
    storeKeepsBaseline('\tfoo\n', '    foo\n', {
      documentName: 'notes',
      mdManager: new FailingManager({ extensions: sharedExtensions }),
    }),
  ).toBe(false);
});

const notes = { documentName: 'notes' };

test('representation changes render as the baseline: list numbering and markers, emphasis delimiters', () => {
  expect(sourceRendersAsBaseline(LISTED, '# Todo\n\n1. first\n2. second\n', notes)).toBe(true);
  expect(sourceRendersAsBaseline('* a\n* b\n', '- a\n- b\n', notes)).toBe(true);
  expect(sourceRendersAsBaseline('*x* y\n', '_x_ y\n', notes)).toBe(true);
});

test('edits the bridge normal form folds still change the rendered document', () => {
  const escaped = '\\*literal\\* note\n';
  const unescaped = '*literal* note\n';
  expect(storeKeepsBaseline(escaped, unescaped)).toBe(true);
  expect(sourceRendersAsBaseline(escaped, unescaped, notes)).toBe(false);
  const soft = 'line one\nline two\n';
  const hard = 'line one  \nline two\n';
  expect(storeKeepsBaseline(soft, hard)).toBe(true);
  expect(sourceRendersAsBaseline(soft, hard, notes)).toBe(false);
  expect(sourceRendersAsBaseline(LISTED, '# Todo\n\n1. first\n1. third\n', notes)).toBe(false);
  expect(storeKeepsBaseline('a\n\nb\n', 'a\n\n\n\nb\n', notes)).toBe(true);
  expect(sourceRendersAsBaseline('a\n\nb\n', 'a\n\n\n\nb\n', notes)).toBe(false);
});

test('frontmatter must stay as written to render as the baseline', () => {
  const baseline = `---\ntitle: Todo\n---\n${LISTED}`;
  expect(
    sourceRendersAsBaseline(
      baseline,
      `---\ntitle: Todo\n---\n# Todo\n\n1. first\n2. second\n`,
      notes,
    ),
  ).toBe(true);
  expect(sourceRendersAsBaseline(baseline, `---\ntitle:  Todo\n---\n${LISTED}`, notes)).toBe(false);
});

test('a source that fails to parse is treated as edited', () => {
  expect(
    sourceRendersAsBaseline(LISTED, '# Todo\n\n1. first\n2. second\n', {
      documentName: 'notes',
      mdManager: new FailingManager({ extensions: sharedExtensions }),
    }),
  ).toBe(false);
});

test('a JSX block keeps its raw source, so reformatting it counts as an edit', () => {
  expect(sourceRendersAsBaseline('<Foo a="1"/>\n', '<Foo a="1" />\n', notes)).toBe(false);
});
