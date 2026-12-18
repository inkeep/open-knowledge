import { readFile } from 'node:fs/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { isolatedContent } from '../../scripts/isolated-content';
import { readCorpus } from './docs-corpus.test-helper';
import { isolatedBuild } from './isolated-build';

const build = {
  id: '8e210460b9ae8199',
  cloud: 'https://api.example.test',
  site: 'https://site.example.test',
};

const cli = 'openknowledge-internal-' + build.id;

function enable() {
  vi.stubEnv('OK_DOCS_BUILD_PROFILE', JSON.stringify(build));
  vi.stubEnv('OK_ISOLATED_BUILD', '1');
  vi.stubEnv('OK_CLOUD_ORIGIN', build.cloud);
  vi.stubEnv('OK_SITE_ORIGIN', build.site);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

test('the shared desktop environment alone never activates the docs compiler', async () => {
  enable();
  vi.stubEnv('OK_DOCS_BUILD_PROFILE', undefined);
  vi.stubEnv('OK_DOCS_PROFILE_ID', 'stale');
  expect(isolatedBuild()).toBeUndefined();
  expect((await import('./site')).SITE_URL).toBe('https://openknowledge.ai');
});

test.each(['site', 'cloud', 'id'])('rejects a missing compiled %s', (key) => {
  vi.stubEnv('OK_DOCS_BUILD_PROFILE', JSON.stringify({ ...build, [key]: undefined }));
  expect(isolatedBuild).toThrow('build:isolated');
});

test('refuses unrecognized public-only markup rather than publishing its children', () => {
  expect(() => isolatedContent("<PublicOnly otherwise='x'>public</PublicOnly>", build)).toThrow(
    'Unmapped',
  );
});

test('preserves unrelated links', () => {
  const unrelated =
    'https://example.com/download https://openknowledge.com.example.test https://notopenknowledge.ai';
  expect(isolatedContent(unrelated, build)).toBe(unrelated);
});

test('projects the complete corpus, including generated API pages and navigation', async () => {
  const pages = new Map(
    (await readCorpus()).map((page) => [page.slug, isolatedContent(page.source, build)]),
  );
  expect(pages.size).toBeGreaterThan(50);
  for (const slug of ['errors', 'warnings'])
    expect(pages.get(slug)).toContain(build.cloud + '/v1/docs');
  const sidebar = await readFile(
    new URL('../../content/reference/meta.json', import.meta.url),
    'utf8',
  );
  expect(isolatedContent(sidebar, build)).toContain(build.cloud + '/v1/docs');
  expect(pages.get('get-started/sign-up')).toContain(
    '[' + new URL(build.cloud).host + '](' + build.cloud + ')',
  );
  expect(pages.get('ai-tools/agent-guide')).toContain(build.site + '/docs/ai-tools/agent-guide.md');
  expect(pages.get('ai-tools/connect-mcp')).toContain(
    'codex mcp add ' + cli + ' --url ' + build.cloud + '/mcp',
  );
  expect(pages.get('ai-tools/connect-mcp')).toContain('codex mcp login ' + cli);
  expect(pages.get('ai-tools/cli')).toContain(cli + ' login --server ' + build.cloud);
  expect(pages.get('reference/cloud-cli')).toContain(cli + ' login --server ' + build.cloud);
  expect(pages.get('reference/cloud-cli')).toContain('Use this server for this environment.');
  expect(pages.get('reference/cloud-cli')).not.toContain('OK_CLOUD_ORIGIN');
  expect(pages.get('integrations/cursor')).toContain(`"command": "${cli}"`);
  expect(pages.get('integrations/hermes')).toContain('command: ' + cli);
  expect(pages.get('integrations/codex')).toContain(`command = "${cli}"`);
  expect(pages.get('get-started/quickstart')).toContain(
    'bundled with OpenKnowledge Internal ' + build.id,
  );
  expect(pages.get('get-started/overview')).toContain('Sign in and open a brain.');
  expect(pages.get('get-started/overview')).toContain(
    'Sign in and work with a brain from a terminal.',
  );
  expect(pages.get('get-started/quickstart')).toContain(cli + ' brains create_local');
  expect(pages.get('get-started/quickstart')).toContain('approve `' + cli + '`');
  expect(pages.get('ai-tools/cli')).toContain('Terminal command');
  expect(pages.get('reference/cli')).toContain('#where-openknowledge-mcp-runs-a-tool-call');
  expect(pages.get('reference/cli')).toContain('~/.openknowledge/local/server-authority.sqlite');
  expect(pages.get('reference/cli')).toContain(cli + ' uninstall --dry-run --brain-path');
  expect(pages.get('ai-tools/cli')).toContain('resources\\cli\\bin\\' + cli + '.cmd --help');
  expect(pages.get('integrations/claude-code')).toContain('lists `' + cli + '`');
  expect(pages.get('get-started/quickstart')).toContain('### Create and serve a local brain');
  expect(pages.get('migrate/v0-to-v1')).toContain('`~/.openknowledge-beta`');
  for (const slug of [
    'migrate/v0-to-v1',
    'reference/local-host-upgrade',
    'reference/what-openknowledge-writes',
  ]) {
    expect(pages.get(slug)).toContain('brain.internal-' + build.id + '.json');
  }
  for (const slug of [
    'reference/cli',
    'ai-tools/cli',
    'reference/cloud-cli',
    'reference/what-openknowledge-writes',
  ]) {
    expect(pages.get(slug)).toContain('local brain databases');
    expect(pages.get(slug)).toContain('edit-backups/');
    expect(pages.get(slug)).toContain('unless you use `--purge-content`');
  }
  expect(pages.get('reference/cloud-cli')).toContain('Internal builds do not update');
  expect(pages.get('reference/cloud-cli')).toContain('leaves public editions');
  expect(pages.get('reference/components/embed')).toContain(build.site + '/ok-logo.png');
  const corpus = [...pages.values()].join('\n');
  expect(corpus).not.toContain(build.site + '/legal/');
  expect(corpus).not.toContain(cli + ' update');
  expect(corpus).not.toContain('sudo apt remove');
  expect(corpus).not.toMatch(
    /(?:^|`| -- |which |where )openknowledge(?:-cloud|-beta)?(?: |\.cmd)|mcp login openknowledge\s/m,
  );
  expect(corpus).not.toMatch(
    /https?:\/\/(?:app\.)?openknowledge\.(com|ai)|@inkeep\/openknowledge|<DownloadButton|\/plugin install/,
  );
});

test('isolated integration guides keep editor-specific setup and omit public plugins', async () => {
  enable();
  const { serializeMdx } = await import('./mdx-serializer');
  const { DOCS_SERIALIZER_REGISTRY } = await import('./mdx-serializer-registry');
  const guides = (await readCorpus()).filter((page) => page.source.includes('<McpInstall'));
  expect(guides.length).toBeGreaterThan(0);
  for (const guide of guides) {
    const { body } = serializeMdx(isolatedContent(guide.source, build), {
      registry: DOCS_SERIALIZER_REGISTRY,
      pageUrl: build.site + '/docs/' + guide.slug,
    });
    expect(body).toContain('Set up OpenKnowledge integrations');
    expect(body).not.toContain('openknowledge-plugins');
    if (guide.source.includes('After the entry is added'))
      expect(body).toContain('After the entry is added');
  }
});

test('isolated release routes stop before resolving assets or redirecting', async () => {
  enable();
  const request = new Request(build.site + '/download/stable?os=mac&arch=arm64');
  const fetch = vi.fn(() => {
    throw new Error('unexpected network request');
  });
  vi.stubGlobal('fetch', fetch);
  const updates = await import('../app/updates/[channel]/[...path]/route');
  const responses = [
    await updates.HEAD(
      new Request(build.site + '/updates/v1-stable/latest.yml', { method: 'HEAD' }),
      {
        params: Promise.resolve({ channel: 'v1-stable', path: ['latest.yml'] }),
      },
    ),
    (await import('../app/download/stable/route')).GET(request),
    await (await import('../app/download/beta/route')).GET(request),
    await (await import('../app/download/cloud/route')).GET(request),
    await (await import('../app/updates/[channel]/[...path]/route')).GET(request, {
      params: Promise.resolve({ channel: 'stable', path: ['latest.yml'] }),
    }),
  ];
  expect(fetch).not.toHaveBeenCalled();
  for (const response of responses) {
    expect(response.status).toBe(404);
    expect(response.headers.has('location')).toBe(false);
  }
  expect((await import('../app/robots')).default().rules).toEqual({
    userAgent: '*',
    disallow: '/',
  });
});

test('isolated stable and Cloud downloads reject valid installer selectors without fetching', async () => {
  const query = 'os=macos&arch=arm64&format=dmg';
  const cloudRequest = new Request(`${build.site}/download/cloud?${query}`, {
    headers: { 'sec-purpose': 'prefetch' },
  });
  const stableRequest = new Request(`${build.site}/download/stable?${query}`);
  const tag = 'v0.89.16-cloud.19223';
  const assetName = 'OpenKnowledge-Cloud-arm64.dmg';
  const assetUrl = `https://github.com/inkeep/openknowledge/releases/download/${tag}/${assetName}`;
  const fetch = vi.fn(async () =>
    Response.json([
      {
        tag_name: tag,
        draft: false,
        prerelease: true,
        assets: [{ name: assetName, browser_download_url: assetUrl }],
      },
    ]),
  );
  vi.stubGlobal('fetch', fetch);
  vi.stubEnv('OK_DOCS_BUILD_PROFILE', undefined);

  const normalCloud = await import('../app/download/cloud/route');
  const normalResponse = await normalCloud.GET(cloudRequest);
  expect(fetch).toHaveBeenCalled();
  expect(normalResponse.status).toBe(302);
  expect(normalResponse.headers.get('location')).toBe(assetUrl);

  fetch.mockClear();
  vi.resetModules();
  enable();
  const stable = await import('../app/download/stable/route');
  const cloud = await import('../app/download/cloud/route');
  const responses = [stable.GET(stableRequest), await cloud.GET(cloudRequest)];

  expect(fetch).not.toHaveBeenCalled();
  for (const response of responses) {
    expect(response.status).toBe(404);
    expect(response.headers.has('location')).toBe(false);
  }
});
