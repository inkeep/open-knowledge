import { describe, expect, test } from 'vitest';
import { createWriteAdvisor } from './write-advisor.ts';
import type { WriteAdvisoryTargets } from './write-advisory-links.ts';

const TARGETS: WriteAdvisoryTargets = {
  fileExists: () => false,
  folderExists: () => false,
  fileExcluded: () => false,
  imagePathExcluded: null,
  resolveWikiFile: null,
  resolveFileByBasename: null,
};

const SOURCE = '---\ntype: note\n---\n\n# Pics\n\n### Skipped a level\n\n![logo](./logo.png)\n';
const links = { admitted: ['pics.md'], targets: TARGETS };

describe('createWriteAdvisor', () => {
  test('a write gets its broken links', async () => {
    const advice = await createWriteAdvisor()({
      documentPath: 'pics.md',
      source: SOURCE,
      links,
    });
    expect(advice).toEqual({
      brokenLinks: [expect.objectContaining({ href: './logo.png', reason: 'no_such_asset' })],
    });
  });

  test('a write with no link inventory reveals nothing about other targets', async () => {
    const advice = await createWriteAdvisor()({
      documentPath: 'pics.md',
      source: SOURCE,
    });
    expect(advice).toEqual({ brokenLinks: [] });
  });

  test('a reserved log page has its broken links suppressed and counted', async () => {
    const advice = await createWriteAdvisor()({
      documentPath: 'notes/log.md',
      source: SOURCE,
      links,
    });
    expect(advice.brokenLinks).toEqual([]);
    expect(advice.brokenLinkSuppression).toMatchObject({ count: 1 });
  });
});
