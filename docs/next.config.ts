import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withMicrofrontends } from '@vercel/microfrontends/next/config';
import { createMDX } from 'fumadocs-mdx/next';
import type { NextConfig } from 'next';
import { MARKDOWN_TWIN_SUFFIXES, markdownRewrites } from './src/lib/markdown-routes';

const RENAMED_PAGES = [
  ['/docs/features/share', '/docs/teams/share-a-page'],
  ['/docs/features/cloud-projects', '/docs/features/cloud-brains'],
  ['/docs/features/skills/cloud-projects', '/docs/features/skills/cloud-brains'],
  ['/docs/reference/what-open-knowledge-writes', '/docs/reference/what-openknowledge-writes'],
  ['/docs/reference/components/toggle', '/docs/reference/components/accordion'],
] as const;

function temporaryPageRedirects(source: string, destination: string, markdownBase = destination) {
  return [
    { source, destination, permanent: false },
    { source: `${source}/`, destination, permanent: false },
    ...MARKDOWN_TWIN_SUFFIXES.map((suffix) => ({
      source: `${source}${suffix}`,
      destination: `${markdownBase}${suffix}`,
      permanent: false,
    })),
  ];
}

const isolated = process.env.OK_DOCS_BUILD_PROFILE;

const nextConfig: NextConfig = {
  env: {
    OK_DOCS_BUILD_PROFILE: isolated ?? '',
  },
  reactStrictMode: true,
  reactCompiler: {
    panicThreshold: 'all_errors',
  },
  turbopack: {
    root: fileURLToPath(new URL('..', import.meta.url)),
  },
  experimental: {
    // UPSTREAM(vercel/next.js#99579): Vercel restores the previous build's .next/cache into every build and a failed build never replaces it, so a Turbopack cache that runs next build out of memory fails every later build.
    turbopackFileSystemCacheForBuild: false,
  },
  skipTrailingSlashRedirect: true,
  // WARN: Next strips rsc from normalized proxy requests; the CSP filter needs the raw Flight header.
  skipProxyUrlNormalize: true,
  async rewrites() {
    return {
      beforeFiles: markdownRewrites(),
      afterFiles: isolated
        ? []
        : [
            {
              source: '/ingest/array/:token(phc_[A-Za-z0-9]+)/config',
              destination: 'https://us-assets.i.posthog.com/array/:token/config',
            },
            {
              source: '/ingest/:endpoint(e|s|flags)/',
              destination: 'https://us.i.posthog.com/:endpoint/',
            },
            {
              source: '/ingest/i/v0/e/',
              destination: 'https://us.i.posthog.com/i/v0/e/',
            },
          ],
    };
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          ...(isolated ? [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }] : []),
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
        ],
      },
      {
        source: '/d/:token*',
        headers: [{ key: 'Referrer-Policy', value: 'origin' }],
      },
    ];
  },
  async redirects() {
    return [
      ...RENAMED_PAGES.flatMap(([source, destination]) =>
        temporaryPageRedirects(source, destination),
      ),
      ...['/docs/plugins/okf', '/docs/workflows/supporting-open-knowledge-format'].flatMap(
        (source) =>
          temporaryPageRedirects(
            source,
            '/docs/reference/local-host-upgrade#editor-and-brain-settings',
            '/docs/reference/local-host-upgrade',
          ),
      ),
      { source: '/docs', destination: '/docs/get-started/overview', permanent: false },
      { source: '/docs/', destination: '/docs/get-started/overview', permanent: false },
      { source: '/docs/index', destination: '/docs/get-started/overview', permanent: false },
      { source: '/docs/index/', destination: '/docs/get-started/overview', permanent: false },
      {
        source: '/docs/features/skills/manage-and-share',
        destination: '/docs/features/skills/symlink-skills',
        permanent: true,
      },
      {
        source: '/docs/features/skills/manage-and-share/',
        destination: '/docs/features/skills/symlink-skills',
        permanent: true,
      },
      {
        source: '/docs/get-started/install',
        destination: '/docs/get-started/quickstart',
        permanent: true,
      },
      {
        source: '/docs/get-started/install/',
        destination: '/docs/get-started/quickstart',
        permanent: true,
      },
      {
        source: '/docs/features/ignore-patterns',
        destination: '/docs/reference/configuration#excluded-paths',
        permanent: false,
      },
      {
        source: '/docs/features/ignore-patterns/',
        destination: '/docs/reference/configuration#excluded-paths',
        permanent: false,
      },
      {
        source: '/docs/features/templates',
        destination: '/docs/features/editor#file-sidebar',
        permanent: false,
      },
      {
        source: '/docs/features/templates/',
        destination: '/docs/features/editor#file-sidebar',
        permanent: false,
      },
      {
        source: '/docs/advanced/folders-and-templates',
        destination: '/docs/features/editor#file-sidebar',
        permanent: false,
      },
      {
        source: '/docs/advanced/folders-and-templates/',
        destination: '/docs/features/editor#file-sidebar',
        permanent: false,
      },
      {
        source: '/docs/advanced/content-rules/overview',
        destination: '/docs/features/broken-links',
        permanent: false,
      },
      {
        source: '/docs/advanced/content-rules/overview/',
        destination: '/docs/features/broken-links',
        permanent: false,
      },
      {
        source: '/docs/advanced/content-rules',
        destination: '/docs/features/broken-links',
        permanent: false,
      },
      {
        source: '/docs/advanced/content-rules/',
        destination: '/docs/features/broken-links',
        permanent: false,
      },
      ...temporaryPageRedirects(
        '/docs/features/github',
        '/docs/features/folder-sync#git-branches',
        '/docs/features/folder-sync',
      ),
      {
        source: '/docs/features/git/github',
        destination: '/docs/features/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/features/git/github/',
        destination: '/docs/features/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/features/github-sync',
        destination: '/docs/features/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/features/github-sync/',
        destination: '/docs/features/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/features/git/sync',
        destination: '/docs/features/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/features/git/sync/',
        destination: '/docs/features/folder-sync#git-branches',
        permanent: false,
      },
      {
        source: '/docs/get-started/obsidian',
        destination: '/docs/migrate/obsidian',
        permanent: true,
      },
      {
        source: '/docs/get-started/obsidian/',
        destination: '/docs/migrate/obsidian',
        permanent: true,
      },
      {
        source: '/docs/remote-control',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      ...temporaryPageRedirects('/docs/remote-control/methods/cli', '/docs/reference/cli'),
      ...temporaryPageRedirects('/docs/remote-control/connecting-agents', '/docs/reference/mcp'),
      {
        source: '/docs/remote-control/:path*',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      {
        source: '/docs/deploy/remote-access',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      {
        source: '/docs/deploy/remote-access/',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/npm',
        destination: '/docs/reference/cli',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/npm/',
        destination: '/docs/reference/cli',
        permanent: false,
      },
      {
        source: '/docs/deploy/connecting-agents',
        destination: '/docs/reference/mcp',
        permanent: false,
      },
      {
        source: '/docs/deploy/connecting-agents/',
        destination: '/docs/reference/mcp',
        permanent: false,
      },
      {
        source: '/docs/self-hosting',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/overview',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/overview/',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/authentication',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/authentication/',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/connecting-agents',
        destination: '/docs/reference/mcp',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/connecting-agents/',
        destination: '/docs/reference/mcp',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/cli',
        destination: '/docs/reference/cli',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/cli/',
        destination: '/docs/reference/cli',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/docker',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      {
        source: '/docs/self-hosting/methods/docker/',
        destination: '/docs/features/cloud-brains',
        permanent: false,
      },
      ...(isolated
        ? []
        : [
            {
              source: '/download',
              destination: '/download/stable',
              permanent: false,
            },
            {
              source: '/download/',
              destination: '/download/stable',
              permanent: false,
            },
          ]),
    ];
  },
};

const withMDX = createMDX();
const baseConfig = withMDX(nextConfig);

const microfrontendsConfig = fileURLToPath(new URL('./microfrontends.json', import.meta.url));

export default !isolated && existsSync(microfrontendsConfig)
  ? withMicrofrontends(baseConfig)
  : baseConfig;
