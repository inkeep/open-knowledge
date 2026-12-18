import { Session } from 'node:inspector/promises';
import { maskNonRenderingContexts } from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import { expect, test } from 'vitest';
import { startWorkProfiler } from '../../../test-support/work-growth.vitest.test-helper.ts';
import { extractLocalTargetOccurrences } from './local-target-occurrences.ts';
import {
  extractMarkdownHrefOccurrencesFromMarkdown,
  extractWikiLinksFromMarkdown,
} from './markdown-link-analysis.ts';
import { extractRenameReferences } from './rename-reference-sites.ts';

const serverSource = new URL('./', import.meta.url).href;
const coreSource = new URL('../../core/src/', import.meta.url).href;

const shapes = [
  {
    label: 'unmatched openers',
    source: (count: number) => '[a'.repeat(count),
    endsWithLink: false,
  },
  {
    label: 'unmatched openers between words',
    source: (count: number) => 'w [x '.repeat(count),
    endsWithLink: false,
  },
  {
    label: 'unmatched openers around closed pairs',
    source: (count: number) => '[a [b] '.repeat(count),
    endsWithLink: false,
  },
  {
    label: 'unmatched openers before a link',
    source: (count: number) => `${'[a '.repeat(count)}[x](./x.md)`,
    endsWithLink: true,
  },
  {
    label: 'badges around images with unclosed parenthesized titles',
    source: (count: number) => '[![a](x ('.repeat(count),
    endsWithLink: false,
    countedTitleScan: 'findParenTitleStop',
  },
];

const extractors = [
  {
    label: 'link index occurrences',
    read: (markdown: string) => extractLocalTargetOccurrences(markdown).map(({ href }) => href),
    link: ['./x.md'],
  },
  {
    label: 'rename references',
    read: (markdown: string) =>
      extractRenameReferences(markdown).map(({ form, value }) => `${form} ${value}`),
    link: ['markdown-href ./x.md', 'markdown-href ./x.md', 'markdown-href ./x.md'],
  },
  {
    label: 'link analysis',
    read: (markdown: string) =>
      extractMarkdownHrefOccurrencesFromMarkdown(markdown).map(({ href }) => href),
    link: ['./x.md'],
  },
];

test('unmatched label openers and unclosed titles keep the server link extractors linear', async () => {
  const measureWork = await startWorkProfiler(
    Session,
    (url) =>
      (url.startsWith(serverSource) || url.startsWith(coreSource)) && url !== import.meta.url,
  );
  for (const { label, source, endsWithLink, countedTitleScan } of shapes) {
    const small = `${source(128)}\n`;
    const large = `${source(512)}\n`;
    for (const extractor of extractors) {
      const name = `${label}, ${extractor.label}`;
      const links = endsWithLink ? extractor.link : [];
      const smallRead = await measureWork(() => extractor.read(small));
      const largeRead = await measureWork(() => extractor.read(large));
      expect.soft(smallRead.result, name).toEqual(links);
      expect.soft(largeRead.result, name).toEqual(links);
      expect(largeRead.ran, name).toContain('scanBalancedLabelLink');
      if (countedTitleScan) expect(largeRead.ran, name).toContain(countedTitleScan);
      expect(largeRead.work).toBeGreaterThan(smallRead.work);
      expect
        .soft(largeRead.work / smallRead.work, name)
        .toBeLessThanOrEqual((large.length / small.length) ** 1.5);
    }
  }
});

test('unmatched backtick runs of every width keep the server link scanners linear', async () => {
  const measureWork = await startWorkProfiler(
    Session,
    (url) =>
      (url.startsWith(serverSource) || url.startsWith(coreSource)) && url !== import.meta.url,
  );
  const source = (widths: number) =>
    `${Array.from({ length: widths }, (_, i) => `x${'`'.repeat(i + 1)}`).join('')}${'x'.repeat(256 * widths)} [x](./x.md)\n`;
  const small = source(16);
  const large = source(256);
  for (const extractor of [
    ...extractors,
    {
      label: 'wiki links',
      read: (markdown: string) =>
        extractWikiLinksFromMarkdown(`${markdown.trimEnd()}[[visible]]`, '', 0, 'none').map(
          ({ target }) => target,
        ),
      link: ['visible'],
    },
    {
      label: 'masked page',
      read: (markdown: string) => maskNonRenderingContexts(markdown) === markdown,
      link: true,
    },
  ]) {
    const smallRead = await measureWork(() => extractor.read(small));
    const largeRead = await measureWork(() => extractor.read(large));
    expect.soft(smallRead.result, extractor.label).toEqual(extractor.link);
    expect.soft(largeRead.result, extractor.label).toEqual(extractor.link);
    expect(largeRead.work).toBeGreaterThan(smallRead.work);
    expect
      .soft(largeRead.work / smallRead.work, extractor.label)
      .toBeLessThanOrEqual((large.length / small.length) ** 1.5);
  }
});

test('restarts after many tags over unmatched backtick runs keep the server link scanners linear', async () => {
  const measureWork = await startWorkProfiler(
    Session,
    (url) =>
      (url.startsWith(serverSource) || url.startsWith(coreSource)) && url !== import.meta.url,
  );
  const source = (tags: number) => `${'<a t="`">\\``` ` '.repeat(tags)}[x](./x.md)\n`;
  const small = source(256);
  const large = source(4096);
  for (const extractor of extractors) {
    const smallRead = await measureWork(() => extractor.read(small));
    const largeRead = await measureWork(() => extractor.read(large));
    expect.soft(smallRead.result, extractor.label).toEqual(extractor.link);
    expect.soft(largeRead.result, extractor.label).toEqual(extractor.link);
    expect(largeRead.work).toBeGreaterThan(smallRead.work);
    expect
      .soft(largeRead.work / smallRead.work, extractor.label)
      .toBeLessThanOrEqual((large.length / small.length) ** 1.5);
  }
});
