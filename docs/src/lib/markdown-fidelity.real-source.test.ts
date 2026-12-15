import { flattenTree } from 'fumadocs-core/page-tree';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { assert, describe, expect, test } from 'vitest';
import { getLLMText } from '@/lib/get-llm-text';
import type { FidelityViolation } from '@/lib/markdown-fidelity.test-helper';
import { markdownFidelityViolations } from '@/lib/markdown-fidelity.test-helper';
import { MARKDOWN_TWIN_SUFFIXES } from '@/lib/markdown-routes';
import { absoluteSiteUrl, SITE_URL } from '@/lib/site';
import { source } from '@/lib/source';
import nextConfig from '../../next.config.ts';

const pages = source.getPages();

function hrefsIn(markdown: string): string[] {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown);
  const urls: string[] = [];
  visit(tree, (node) => {
    if (node.type === 'link' || node.type === 'image' || node.type === 'definition') {
      urls.push(node.url);
    }
  });
  return urls;
}

describe('every page the real loader hands to the Markdown pipeline', () => {
  test('is a census, so a broken content glob cannot vacuously pass this suite', () => {
    expect(pages.length).toBeGreaterThan(50);
  });

  test('reads as Markdown, with no JSX, indented code, base64 or source-form links', async () => {
    const violations: FidelityViolation[] = [];
    for (const page of pages) {
      violations.push(...markdownFidelityViolations(page.url, await getLLMText(page)));
    }
    expect(violations.map((violation) => violation.message)).toEqual([]);
  });

  test('resolves every docs href to a page the loader actually serves', async () => {
    const pageUrls = new Set(pages.map((page) => absoluteSiteUrl(page.url)));
    const failures: string[] = [];
    for (const page of pages) {
      for (const href of hrefsIn(await getLLMText(page))) {
        const target = href.split(/[#?]/)[0] ?? href;
        if (target.startsWith(`${SITE_URL}/docs/`) && !pageUrls.has(target)) {
          failures.push(`${page.url}: resolved docs href is not a page (${target})`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

test.each([
  ['errors', 'plan-limit'],
  ['warnings', 'skill_copy_kept'],
])('loads %s from the docs collection and lists it in the sidebar', async (slug, example) => {
  const page = source.getPage([slug]);
  assert(page);
  expect(page.url).toBe(`/docs/${slug}`);
  await expect(page.data.getText('raw')).resolves.toContain(`## ${example}`);
  expect(flattenTree(source.pageTree.children).map((item) => item.url)).toContain(page.url);
});

test('temporary Cloud docs redirects never shadow a page the real loader serves', async () => {
  assert(nextConfig.redirects);
  const sources = new Set(
    (await nextConfig.redirects())
      .filter(({ destination }) => destination.startsWith('https://docs.openknowledge.com/'))
      .map(({ source }) => source),
  );
  expect(sources.has('/docs/migrate/notion')).toBe(true);
  expect(pages.map((page) => page.url).filter((url) => sources.has(url))).toEqual([]);
});

test('OKF redirects leave live pages intact and point to a real upgrade section', async () => {
  assert(nextConfig.redirects);
  const redirects = await nextConfig.redirects();
  const pageUrls = pages.map((page) => page.url);
  for (const path of ['/docs/plugins/okf', '/docs/workflows/supporting-open-knowledge-format']) {
    expect(redirects).toContainEqual(expect.objectContaining({ source: path, permanent: false }));
    expect(pageUrls).not.toContain(path);
  }

  const upgrade = source.getPage(['reference', 'local-host-upgrade']);
  assert(upgrade);
  expect(upgrade.data.toc.map((item) => item.url)).toContain('#editor-and-brain-settings');
});

test('docs redirects resolve to pages the real loader serves', async () => {
  assert(nextConfig.redirects, 'The docs redirect table must exist');
  const redirects = (await nextConfig.redirects()).filter(({ destination }) =>
    destination.startsWith('/docs/'),
  );
  expect(redirects.length).toBeGreaterThan(0);
  const pageUrls = new Set(pages.map((page) => page.url));
  const missing = redirects.filter(({ destination }) => {
    const pathname = new URL(destination, SITE_URL).pathname.replace(/\/$/, '');
    const twin = MARKDOWN_TWIN_SUFFIXES.find((suffix) => pathname.endsWith(suffix));
    return !pageUrls.has(twin === undefined ? pathname : pathname.slice(0, -twin.length));
  });
  expect(missing.map(({ source, destination }) => `${source} → ${destination}`)).toEqual([]);
});

describe('the real loader derives a page from its file', () => {
  test('nests the URL by directory rather than flattening or keeping the extension', () => {
    const page = source.getPage(['reference', 'components', 'callout']);
    expect(page?.url).toBe('/docs/reference/components/callout');
    expect(page?.data.title).toBe('Callout');
  });

  test('reads the title from frontmatter rather than from the filename', () => {
    const page = source.getPage(['get-started', 'quickstart']);
    expect(page?.url).toBe('/docs/get-started/quickstart');
    expect(page?.data.title).toBe('Quickstart');
  });

  test('serves raw source, not the compiled rendition, for the document body', async () => {
    const page = source.getPage(['reference', 'components', 'callout']);
    await expect(page?.data.getText('raw')).resolves.toContain('title: "Callout"');
  });
});
