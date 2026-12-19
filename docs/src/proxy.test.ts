import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { proxy } from './proxy.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) =>
      typeof args[0] === 'string' && args[0].endsWith('static-script-policy.generated.json')
        ? '{}'
        : fs.readFileSync(...args),
  };
});

beforeEach(() => {
  vi.stubEnv('VERCEL', undefined);
  vi.stubEnv('OK_PUBLIC_CSP_MODE', undefined);
  vi.stubEnv('OK_PUBLIC_CONNECT_CSP_MODE', undefined);
});

afterEach(() => vi.unstubAllEnvs());

function run(host: string, pathAndQuery: string) {
  const req = new NextRequest(`https://${host}${pathAndQuery}`, { headers: { host } });
  return proxy(req);
}

const APEX = 'openknowledge.ai';
const WWW = 'www.openknowledge.ai';
const AASA = '/.well-known/apple-app-site-association';

describe('v0 Desktop return', () => {
  const preview = 'open-knowledge-git-feat.vercel.app';
  const query = '?port=12345&nonce=abc';

  test.each([
    ['GET', APEX, `/continue${query}`, APEX],
    ['GET', WWW, `/continue${query}`, APEX],
    ['GET', preview, `/continue${query}`, preview],
    ['HEAD', APEX, `/continue${query}`, APEX],
    ['GET', APEX, '/continue/', APEX],
    ['GET', WWW, `/continue/${query}`, APEX],
    ['GET', 'openknowledge.com', `/continue${query}`, 'openknowledge.com'],
    ['GET', 'www.openknowledge.com', `/continue${query}`, 'openknowledge.com'],
  ])('cleans %s https://%s%s in one hop', (method, host, path, destination) => {
    const res = proxy(new NextRequest(`https://${host}${path}`, { method, headers: { host } }));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`https://${destination}/continue`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  test.each([
    new NextRequest(`https://${APEX}/continue`),
    new NextRequest(`https://${APEX}/continue?_rsc=next`, { headers: { rsc: '1' } }),
    new NextRequest(`https://${APEX}/continue${query}`, { method: 'POST' }),
    new NextRequest(`https://${APEX}/docs/overview${query}`),
  ])('passes through $method $url', (request) => {
    const res = proxy(request);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
    expect(res.headers.get('location')).toBeNull();
  });
});

describe('proxy: www -> apex canonicalization', () => {
  test('www + AASA passes through (no redirect) so Apple gets a direct 200', () => {
    const res = run(WWW, AASA);
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  test('the whole /.well-known/* prefix is excluded on www, not just AASA', () => {
    const res = run(WWW, '/.well-known/assetlinks.json');
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  test('www + a normal page redirects 308 to apex', () => {
    const res = run(WWW, '/docs/get-started/quickstart');
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(`https://${APEX}/docs/get-started/quickstart`);
  });

  test('www + root redirects 308 to apex root', () => {
    const res = run(WWW, '/');
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(`https://${APEX}/`);
  });

  test('www redirect preserves the query string', () => {
    const res = run(WWW, '/docs/get-started/quickstart?ref=slack');
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(
      `https://${APEX}/docs/get-started/quickstart?ref=slack`,
    );
  });

  test('apex + a normal page is untouched (no redirect)', () => {
    const res = run(APEX, '/docs/get-started/quickstart');
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  test('apex + AASA is untouched (the working host stays working)', () => {
    const res = run(APEX, AASA);
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  test('preview/other hosts are not canonicalized to apex', () => {
    const res = run('open-knowledge-git-feat.vercel.app', '/docs');
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  test('www.openknowledge.com canonicalizes 308 to openknowledge.com and preserves /.well-known/*', () => {
    const page = run('www.openknowledge.com', '/docs/get-started/quickstart?ref=slack');
    expect(page.status).toBe(308);
    expect(page.headers.get('location')).toBe(
      'https://openknowledge.com/docs/get-started/quickstart?ref=slack',
    );

    const aasa = run('www.openknowledge.com', AASA);
    expect(aasa.headers.get('location')).toBeNull();
    expect(aasa.status).toBe(200);
  });
});

function negotiate(pathAndQuery: string, accept?: string) {
  const headers: Record<string, string> = { host: APEX };
  if (accept !== undefined) headers.accept = accept;
  const res = proxy(new NextRequest(`https://${APEX}${pathAndQuery}`, { headers }));
  const rewrite = res.headers.get('x-middleware-rewrite');
  return {
    status: res.status,
    location: res.headers.get('location'),
    rewrittenTo: rewrite ? new URL(rewrite).pathname : null,
  };
}

const MARKDOWN = 'text/markdown';
const BROWSER_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';

describe('public HTML policy', () => {
  function policy(path: string, headers?: HeadersInit) {
    return proxy(new NextRequest(`https://${APEX}${path}`, { headers })).headers.get(
      'content-security-policy',
    );
  }

  test.each([
    '/docs/get-started/quickstart',
    '/docs/changelog/v0.4.0',
    '/continue',
    '/continue/done',
    '/d/AWh0dHBzOi8vZ2l0aHViLmNvbS9hY21lL2hhbmRib29rL2Jsb2IvbWFpbi9SRUFETUUubWQ',
    '/d/notice.webmanifest',
    '/unknown-path',
  ])('protects %s', (path) => {
    expect(policy(path, { accept: BROWSER_ACCEPT })).toBe(
      "base-uri 'none'; object-src 'none'; script-src-attr 'none'; frame-ancestors 'none'",
    );
  });

  test('does not change the negotiated Markdown or Next data', () => {
    expect(policy('/docs/overview', { accept: MARKDOWN })).toBeNull();
    expect(policy('/docs/overview?_rsc=next', { rsc: '1' })).toBeNull();
  });

  test.each([
    '/docs/changelog/rss.xml',
    '/docs/overview.md',
    '/api/search',
    '/download/stable',
    '/html-preview/example',
    '/ingest/decide',
    '/llms.mdx/overview',
    '/og/docs/overview',
    '/updates/stable/example.yml',
    '/updates/v1-guide',
    '/updates/v1-notes',
    '/images/overview.png',
    '/manifest.webmanifest',
  ])('does not change %s', (path) => expect(policy(path)).toBeNull());
});

test('reports only for public HTML, preserving the two browser search destinations', () => {
  const header = 'content-security-policy-report-only';
  expect(
    proxy(new NextRequest(`https://${APEX}/docs/get-started/quickstart`)).headers.get(header),
  ).toBe("connect-src 'self' https://api.inkeep.com https://api.io.inkeep.com");
  expect(run(APEX, '/continue').headers.get(header)).toBe(
    "connect-src 'self' https://api.inkeep.com https://api.io.inkeep.com",
  );
  expect(proxy(new NextRequest(`https://${APEX}/d/abc123`)).headers.get(header)).toBe(
    "connect-src 'self' https://api.inkeep.com https://api.io.inkeep.com",
  );
  expect(proxy(new NextRequest(`https://${APEX}/api/search`)).headers.get(header)).toBeNull();
});

test('can enforce connections on an ordinary document without a script manifest entry', () => {
  vi.stubEnv('OK_PUBLIC_CONNECT_CSP_MODE', 'enforce');
  const page = run(APEX, '/unknown-path');
  expect(page.headers.get('content-security-policy')).toBe(
    "base-uri 'none'; object-src 'none'; script-src-attr 'none'; frame-ancestors 'none'; connect-src 'self' https://api.inkeep.com https://api.io.inkeep.com",
  );
  expect(page.headers.get('content-security-policy-report-only')).toBeNull();
});

describe('proxy: Accept negotiation', () => {
  test('a docs page requested as Markdown serves its Markdown rendition', () => {
    expect(negotiate('/docs/get-started/quickstart', MARKDOWN).rewrittenTo).toBe(
      '/llms.mdx/get-started/quickstart',
    );
  });

  test('a one-segment slug resolves too', () => {
    expect(negotiate('/docs/overview', MARKDOWN).rewrittenTo).toBe('/llms.mdx/overview');
  });

  test('a trailing slash still resolves', () => {
    expect(negotiate('/docs/overview/', MARKDOWN).rewrittenTo).toBe('/llms.mdx/overview');
  });

  test('the query string survives the rewrite', () => {
    const res = negotiate('/docs/overview?ref=agent', MARKDOWN);
    expect(res.rewrittenTo).toBe('/llms.mdx/overview');
  });

  test('a browser gets the page untouched', () => {
    const res = negotiate('/docs/get-started/quickstart', BROWSER_ACCEPT);
    expect(res.rewrittenTo).toBeNull();
    expect(res.status).toBe(200);
  });

  test('a request with no Accept gets the page', () => {
    expect(negotiate('/docs/overview').rewrittenTo).toBeNull();
  });

  test('negotiation rewrites rather than redirecting, so the URL stays shareable', () => {
    const res = negotiate('/docs/overview', MARKDOWN);
    expect(res.location).toBeNull();
    expect(res.status).toBe(200);
  });

  test.each([
    ['the docs index, which only redirects', '/docs'],
    ['the changelog, built from a different source adapter', '/docs/changelog'],
    ['a changelog release page', '/docs/changelog/v0.4.0'],
  ])('%s is never negotiated', (_label, path) => {
    expect(negotiate(path, MARKDOWN).rewrittenTo).toBeNull();
  });

  test.each(['/docs/overview.md', '/docs/overview.html.md', '/docs/overview.mdx'])(
    '%s is left to the rewrite rules rather than negotiated again',
    (path) => {
      expect(negotiate(path, MARKDOWN).rewrittenTo).toBeNull();
    },
  );

  test('host canonicalization wins over negotiation', () => {
    const res = proxy(
      new NextRequest(`https://${WWW}/docs/overview`, { headers: { host: WWW, accept: MARKDOWN } }),
    );
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(`https://${APEX}/docs/overview`);
  });

  test('the page a browser falls through to carries no Vary from the proxy', () => {
    const res = proxy(
      new NextRequest(`https://${APEX}/docs/overview`, {
        headers: { host: APEX, accept: BROWSER_ACCEPT },
      }),
    );
    expect(res.headers.get('x-middleware-rewrite')).toBeNull();
    expect(res.headers.get('vary')).toBeNull();
  });
});
