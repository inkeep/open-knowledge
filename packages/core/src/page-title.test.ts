import { describe, expect, test } from 'vitest';
import { fileNameTitle } from './constants/doc-extensions.ts';
import { documentNotificationTitle } from './notifications/brain-event.ts';
import { extractPageTitle } from './page-title.ts';

describe('fileNameTitle', () => {
  test.each([
    ['guides/setup.md', 'guides/setup'],
    ['notes/draft.mdx', 'notes/draft'],
    ['README.MD', 'README'],
    ['beta.md.md', 'beta.md'],
    ['config.yaml', 'config.yaml'],
    ['setup', 'setup'],
  ])('%s shows as %s', (fileName, title) => {
    expect(fileNameTitle(fileName)).toBe(title);
  });
});

describe('titles that fall back to the file name', () => {
  test('a page with no declared title is titled by its path without the extension', () => {
    expect(extractPageTitle('Plain body text.', 'guides/setup.md')).toBe('guides/setup');
  });

  test('a declared title wins over the file name', () => {
    expect(extractPageTitle('# Setup guide\n', 'guides/setup.md')).toBe('Setup guide');
  });

  test('a notification names the document by its file name without the extension', () => {
    expect(documentNotificationTitle('guides/setup.mdx')).toBe('setup');
    expect(documentNotificationTitle('config.yaml')).toBe('config.yaml');
    expect(documentNotificationTitle(null)).toBeNull();
  });
});
