import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { prerenderedScriptManifest } from './static-script-policy-build.mjs';

const immutable = { initialRevalidateSeconds: false };

describe('the build script policy manifest', () => {
  it('records paths and exact executable script bytes only from immutable documents', () => {
    const inline = 'self.__next_f.push([0]);\n';
    const hash = createHash('sha256').update(inline).digest('base64');
    const metadata = '<script type="application/ld+json">{"name":"Product docs"}</script>';
    const flight = `<script>${inline.replace('\n', '\r\n')}</script>`;
    const html = `<script src="/vc-ap-9f09/_next/static/chunks/a.js?dpl=123"></script>${flight}${flight}${metadata}`;
    const read = (path: string) =>
      path === '/api/github-stars' ? undefined : { html, status: path === '/docs' ? 308 : 200 };
    const manifest = prerenderedScriptManifest(
      {
        '/landing/macos': immutable,
        '/landing/linux': immutable,
        '/release': { initialRevalidateSeconds: 3600 },
        '/404': { ...immutable, initialStatus: 404 },
        '/_not-found': immutable,
        '/docs': immutable,
        '/docs/partial': { ...immutable, renderingMode: 'PARTIALLY_STATIC' },
        '/d/[encoded]': immutable,
        '/api/github-stars': immutable,
      },
      read,
    );
    expect(manifest).toEqual({
      assets: ['/vc-ap-9f09/_next/static/'],
      routes: {
        '/landing/macos': [`'sha256-${hash}'`],
        '/landing/linux': [`'sha256-${hash}'`],
      },
    });
  });

  it('does not authorize scripts from another path or a CDN', () => {
    for (const src of ['/ingest/script.js', 'https://example.test/main.js']) {
      expect(() =>
        prerenderedScriptManifest({ '/': immutable }, () => ({
          html: `<script src="${src}"></script>`,
        })),
      ).toThrow(/Unrecognized external script/);
    }
  });

  it('does not opt in a deployment whose script-enabled srcdoc would inherit the policy', () => {
    const html =
      '<iframe sandbox="allow-scripts" srcdoc="&lt;script&gt;preview()&lt;/script&gt;"></iframe>';
    expect(() =>
      prerenderedScriptManifest({ '/docs/preview': immutable }, () => ({ html }), true),
    ).toThrow(/srcdoc requires isolation/);
  });
});
