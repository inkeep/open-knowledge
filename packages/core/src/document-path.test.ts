import { describe, expect, test } from 'vitest';
import { DocumentPathSchema, newPagePath } from './document-path.ts';

describe('newPagePath', () => {
  test('names the Markdown file a new page is written to', () => {
    expect(newPagePath('guides/setup')).toBe('guides/setup.md');
  });

  test('names an MDX file when the page is created as MDX', () => {
    expect(newPagePath('guides/setup', '.mdx')).toBe('guides/setup.mdx');
  });

  test('adds the extension to a name that already ends in one', () => {
    expect(newPagePath('beta.md')).toBe('beta.md.md');
  });
});

describe('DocumentPathSchema', () => {
  test('accepts a path as given, extension included', () => {
    expect(DocumentPathSchema.parse('notes/plan.mdx')).toBe('notes/plan.mdx');
  });

  test('refuses an empty path', () => {
    expect(DocumentPathSchema.safeParse('').success).toBe(false);
  });
});
