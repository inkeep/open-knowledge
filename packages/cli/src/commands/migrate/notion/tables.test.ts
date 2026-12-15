import { markdownToPlainText } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { buildStubPage, extractStubTitle, renderCsvTable } from './tables.ts';

describe('renderCsvTable', () => {
  test('renders a header, separator, and rows', () => {
    const { table, columns, wide } = renderCsvTable('Name,Status\nAlpha,Done\nBeta,Todo\n');
    expect(columns).toBe(2);
    expect(wide).toBe(false);
    expect(table).toBe(
      ['| Name | Status |', '| --- | --- |', '| Alpha | Done |', '| Beta | Todo |'].join('\n'),
    );
  });

  test('flattens embedded newlines to <br> and escapes pipes', () => {
    const { table } = renderCsvTable('Name,Note\n"Alpha","line one\nline two"\n"Beta","a | b"\n');
    expect(table).toContain('| Alpha | line one<br>line two |');
    expect(table).toContain('| Beta | a \\| b |');
  });

  test('flags a wide table past the threshold but still renders it', () => {
    const header = Array.from({ length: 40 }, (_, i) => `c${i}`).join(',');
    const { columns, wide, table } = renderCsvTable(`${header}\n`);
    expect(columns).toBe(40);
    expect(wide).toBe(true);
    expect(table.startsWith('| c0 |')).toBe(true);
  });

  test('links the title column to the encoded path the resolver returns', () => {
    const { table } = renderCsvTable('Title,Status\nMy Row,Done\n', {
      linkForTitle: (t) => (t === 'My Row' ? 'DB/My Row abc.md' : null),
    });
    expect(table).toContain('| [My Row](DB/My%20Row%20abc.md) | Done |');
  });

  test('encodes a # in a row page name so the link does not become an anchor', () => {
    const { table } = renderCsvTable('Title\nIssue #4\n', {
      linkForTitle: () => '../DB/Issue #4 abc.md',
    });
    expect(table).toContain('[Issue #4](../DB/Issue%20%234%20abc.md)');
  });

  test('falls back to plain text when the resolver returns null', () => {
    const { table } = renderCsvTable('Title,Status\nGhost,Done\n', { linkForTitle: () => null });
    expect(table).toContain('| Ghost | Done |');
  });

  test('honors a non-zero title column', () => {
    const { table } = renderCsvTable('Status,Title\nDone,My Row\n', {
      titleColumn: 1,
      linkForTitle: () => 'row.md',
    });
    expect(table).toContain('| Done | [My Row](row.md) |');
  });

  test('renders a header-only CSV as a table with no body rows', () => {
    const { table } = renderCsvTable('A,B,C\n');
    expect(table).toBe(['| A | B | C |', '| --- | --- | --- |'].join('\n'));
  });
});

describe('buildStubPage + extractStubTitle', () => {
  test('regeneration is idempotent for a fixed (title, csv)', () => {
    const csv = 'Name,Status\nAlpha,Done\n';
    const title = extractStubTitle(
      '# Content Plan\n\n[Content Plan](Content%20Plan_all.csv)\n',
      'fallback',
    );
    expect(title).toBe('Content Plan');
    const once = buildStubPage(title, renderCsvTable(csv).table);
    const twice = buildStubPage(extractStubTitle(once, 'fallback'), renderCsvTable(csv).table);
    expect(twice).toBe(once);
  });
});

test('renders literal backslashes before pipes in headers, labels and regular cells without introducing columns', () => {
  const value = String.raw`a\|b`;
  const { table } = renderCsvTable(`Title,${value},Status\n${value},${value},Done`, {
    linkForTitle: () => 'row.md',
  });
  expect(markdownToPlainText(table)).toBe(`Title | ${value} | Status\n${value} | ${value} | Done`);
});

test('preserves backslashes in code spans and escaped link destinations', () => {
  const value = '[doc](draft\\).md) and `C:\\Users`';
  const { table } = renderCsvTable(`Notes\n${value}`);
  expect(table).toContain(`| ${value} |`);
});
