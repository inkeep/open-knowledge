import { assert, expect, test } from 'vitest';
import nextConfig from '../next.config.ts';

const pageSuffixes = ['', '/', '.md', '.mdx', '.html.md'];

assert(nextConfig.redirects);
const redirects = await nextConfig.redirects();
const bySource = new Map(redirects.map((rule) => [rule.source, rule]));

test('each source has a single redirect', () => {
  expect(bySource.size).toBe(redirects.length);
});

test('only established docs destinations are permanent during the migration', () => {
  const permanent = redirects.filter((rule) => rule.permanent).map((rule) => rule.source);
  expect(permanent.sort()).toEqual([
    '/docs/features/skills/manage-and-share',
    '/docs/features/skills/manage-and-share/',
    '/docs/get-started/install',
    '/docs/get-started/install/',
    '/docs/get-started/obsidian',
    '/docs/get-started/obsidian/',
  ]);
});

test.each([
  ['features/share', 'teams/share-a-page'],
  ['features/cloud-projects', 'features/cloud-brains'],
  ['features/skills/cloud-projects', 'features/skills/cloud-brains'],
  ['reference/what-open-knowledge-writes', 'reference/what-openknowledge-writes'],
])('temporarily redirects renamed page %s and its Markdown versions', (from, to) => {
  for (const suffix of pageSuffixes) {
    const source = `/docs/${from}${suffix}`;
    expect(bySource.get(source), source).toMatchObject({
      destination: `/docs/${to}${suffix === '/' ? '' : suffix}`,
      permanent: false,
    });
  }
});

test('redirects the removed Git repositories page and its older URLs to Folder sync', () => {
  for (const suffix of pageSuffixes) {
    const source = `/docs/features/github${suffix}`;
    expect(bySource.get(source), source).toMatchObject({
      destination: `/docs/features/folder-sync${suffix.startsWith('.') ? suffix : '#git-branches'}`,
      permanent: false,
    });
  }
  for (const from of ['git/github', 'github-sync', 'git/sync']) {
    for (const suffix of ['', '/']) {
      const source = `/docs/features/${from}${suffix}`;
      expect(bySource.get(source)?.destination, source).toBe(
        '/docs/features/folder-sync#git-branches',
      );
    }
  }
});

test.each(['/docs/plugins/okf', '/docs/workflows/supporting-open-knowledge-format'])(
  'redirects %s to the OKF retirement notice and its Markdown versions',
  (from) => {
    const target = '/docs/reference/local-host-upgrade';
    for (const suffix of pageSuffixes) {
      const source = from + suffix;
      expect(bySource.get(source), source).toMatchObject({
        destination: target + (suffix.startsWith('.') ? suffix : '#editor-and-brain-settings'),
        permanent: false,
      });
    }
  },
);

test.each([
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
  'errors',
  'warnings',
  'migrate/notion',
  'migrate/v0-to-v1',
  'teams/plans-and-billing',
  'teams/share-a-page',
  'teams/workspaces-and-members',
])('serves %s and its Markdown versions without redirects', (slug) => {
  for (const suffix of pageSuffixes) {
    const source = `/docs/${slug}${suffix}`;
    expect(bySource.has(source), source).toBe(false);
  }
});

test('only HTML index aliases redirect to Overview', () => {
  for (const source of ['/docs', '/docs/']) {
    expect(bySource.get(source), source).toMatchObject({
      destination: '/docs/get-started/overview',
      permanent: false,
    });
  }
  for (const suffix of pageSuffixes) {
    const source = `/docs/index${suffix}`;
    if (suffix.startsWith('.')) expect(bySource.has(source), source).toBe(false);
    else
      expect(bySource.get(source), source).toMatchObject({
        destination: '/docs/get-started/overview',
        permanent: false,
      });
  }
});

test('no redirects send readers back to the Cloud docs host', () => {
  expect(redirects.map(({ destination }) => destination)).not.toContainEqual(
    expect.stringContaining('docs.openknowledge.com'),
  );
});

test.each([
  ['self-hosting/methods/npm', 'reference/cli'],
  ['self-hosting/methods/cli', 'reference/cli'],
  ['remote-control/methods/cli', 'reference/cli'],
  ['deploy/connecting-agents', 'reference/mcp'],
  ['self-hosting/connecting-agents', 'reference/mcp'],
  ['remote-control/connecting-agents', 'reference/mcp'],
])('%s goes to the same page as the source it replaced', (from, to) => {
  for (const suffix of ['', '/']) {
    const source = `/docs/${from}${suffix}`;
    expect(bySource.get(source)?.destination, source).toBe(`/docs/${to}`);
  }
});

test.each([
  ['remote-control/methods/cli', 'reference/cli'],
  ['remote-control/connecting-agents', 'reference/mcp'],
])('the Markdown versions of %s go to the Markdown versions of its new page', (from, to) => {
  for (const suffix of ['.md', '.mdx', '.html.md']) {
    const source = `/docs/${from}${suffix}`;
    expect(bySource.get(source), source).toMatchObject({
      destination: `/docs/${to}${suffix}`,
      permanent: false,
    });
  }
});

test('remote-control pages with their own destination match before the section catch-all', () => {
  const catchAll = redirects.findIndex((rule) => rule.source === '/docs/remote-control/:path*');
  const specific = redirects.flatMap((rule, index) =>
    rule.source.startsWith('/docs/remote-control/') && rule !== redirects[catchAll] ? [index] : [],
  );
  expect(specific.length).toBeGreaterThan(0);
  expect(Math.max(...specific)).toBeLessThan(catchAll);
});
