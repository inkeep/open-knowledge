import { flattenTree } from 'fumadocs-core/page-tree';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { assert, describe, expect, test } from 'vitest';
import { GET, generateStaticParams } from '@/app/llms.mdx/[...slug]/route';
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

test('Overview links to every Cloud guide in the docs collection and sidebar', async () => {
  const overview = source.getPage(['get-started', 'overview']);
  assert(overview);
  expect(overview.data.toc.map((item) => item.url)).toEqual(
    expect.arrayContaining([
      '#three-layers',
      '#additional-features',
      '#where-to-start',
      '#get-started',
      '#use-the-app',
      '#teams-and-sharing',
      '#connect-ai-tools',
      '#migrate',
      '#help',
    ]),
  );
  const links = hrefsIn(await getLLMText(overview));
  const sidebar = flattenTree(source.pageTree.children).map((item) => item.url);
  expect(sidebar).toContain('https://app.openknowledge.com/v1/docs');
  for (const slug of [
    'ai-tools/agent-guide',
    'ai-tools/agent-memory',
    'ai-tools/cli',
    'ai-tools/connect-mcp',
    'ai-tools/mcp-tools',
    'app/comments',
    'app/edit-pages',
    'app/folder-sync',
    'app/version-history',
    'get-started/desktop-app',
    'get-started/sign-up',
    'help/security-and-privacy',
    'help/troubleshooting',
    'migrate/notion',
    'migrate/v0-to-v1',
    'teams/plans-and-billing',
    'teams/share-a-page',
    'teams/workspaces-and-members',
  ]) {
    const url = `/docs/${slug}`;
    const page = source.getPage(slug.split('/'));
    assert(page, url);
    expect(page.url).toBe(url);
    expect(sidebar.filter((item) => item === url)).toEqual([url]);
    expect(links).toContain(absoluteSiteUrl(url));
  }
});

test('docs redirects never shadow canonical pages or their Markdown versions', async () => {
  assert(nextConfig.redirects);
  const redirects = await nextConfig.redirects();
  const sources = new Set(redirects.map(({ source }) => source));
  expect(sources.size).toBeGreaterThan(0);
  const paths = pages.flatMap(({ url }) =>
    ['', '/', ...MARKDOWN_TWIN_SUFFIXES].map((suffix) => url + suffix),
  );
  expect(paths.filter((path) => sources.has(path))).toEqual([]);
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

test('the index Markdown alias serves the canonical Overview and has one static entry', async () => {
  const overview = source.getPage(['get-started', 'overview']);
  assert(overview);
  const response = await GET(new Request(absoluteSiteUrl('/docs/index.md')), {
    params: Promise.resolve({ slug: ['index'] }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
  expect(response.headers.get('vary')).toBe('Accept');
  expect(response.headers.get('link')).toBe(
    `<${SITE_URL}/docs/get-started/overview>; rel="canonical"`,
  );
  const body = await response.text();
  expect(body.trim()).not.toBe('');
  expect(body).toBe(await getLLMText(overview));
  expect(generateStaticParams().filter(({ slug }) => slug.join('/') === 'index')).toHaveLength(1);
});

test('skills Markdown keeps its canonical URL and links to the skill discovery section', async () => {
  const response = await GET(new Request(absoluteSiteUrl('/docs/features/skills.md')), {
    params: Promise.resolve({ slug: ['features', 'skills'] }),
  });
  expect(response.status).toBe(200);
  const markdown = await response.text();
  expect(markdown.split('\n')[0]).toBe(`# Skills Studio (${SITE_URL}/docs/features/skills)`);
  expect(hrefsIn(markdown)).toContain(
    `${SITE_URL}/docs/features/skills/cloud-brains#skills-that-come-with-tool-results`,
  );
});

test('the migration warning keeps its title in Markdown', async () => {
  const page = source.getPage(['migrate', 'v0-to-v1']);
  assert(page);
  expect(await getLLMText(page)).toContain('> **Cloud sign-in and syncing in v1**');
});

test('the agent guide keeps both fenced examples inside Markdown code blocks', async () => {
  const guide = source.getPage(['ai-tools', 'agent-guide']);
  assert(guide);
  expect(guide.data.toc.map((item) => item.url)).toContain('#write-pages-for-people');
  const tree = unified()
    .use(remarkParse)
    .parse(await getLLMText(guide));
  const examples = tree.children.filter((node) => node.type === 'code' && node.lang === 'md');
  expect(examples).toMatchObject([
    { value: expect.stringMatching(/^```mermaid\n[\s\S]+\n```$/) },
    { value: expect.stringMatching(/^```html preview\n[\s\S]+\n```$/) },
  ]);
});
