import { describe, expect, test } from 'vitest';
import { isPagePath, pageExtensionOf } from './listed-entry';

describe('isPagePath', () => {
  test('a page path ends in .md or .mdx, whatever its case', () => {
    expect(isPagePath('notes/plan.md')).toBe(true);
    expect(isPagePath('notes/plan.MDX')).toBe(true);
    expect(isPagePath('config.yaml')).toBe(false);
    expect(isPagePath('Makefile')).toBe(false);
  });
});

describe('pageExtensionOf', () => {
  test('answers the page extension as the path spells it, or nothing for another file', () => {
    expect(pageExtensionOf('notes/plan.md')).toBe('.md');
    expect(pageExtensionOf('notes/plan.MDX')).toBe('.MDX');
    expect(pageExtensionOf('beta.md.md')).toBe('.md');
    expect(pageExtensionOf('config.yaml')).toBe('');
  });
});
