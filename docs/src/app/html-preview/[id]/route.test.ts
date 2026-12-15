import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { reviewedHtmlPreviewId } from '@/lib/html-preview-catalogue';
import { GET, generateStaticParams } from './route';

const get = (id: string) =>
  GET(new Request(`https://openknowledge.ai/html-preview/${id}`), {
    params: Promise.resolve({ id }),
  });

describe('the reviewed HTML preview catalogue', () => {
  it('serves only the fixed prerendered catalogue under its own enforced response sandbox', async () => {
    const params = generateStaticParams();
    expect(params.length).toBeGreaterThan(0);
    for (const { id } of params) {
      const response = await get(id);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(createHash('sha256').update(html).digest('hex')).toBe(id);
      const policy = response.headers.get('content-security-policy');
      expect(policy).toContain("sandbox allow-scripts; default-src 'none'");
      expect(policy).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'(?: 'sha256-[A-Za-z0-9+/=]+')*;/);
      const servedHashes = new Set(
        [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(
          ([, text]) =>
            `'sha256-${createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('base64')}'`,
        ),
      );
      expect(policy?.split('; ').find((directive) => directive.startsWith('script-src '))).toBe(
        `script-src ${[...servedHashes].join(' ')}`,
      );
      expect(policy).not.toContain('allow-same-origin');
      expect(policy).toContain("form-action 'none'");
      expect(policy).toContain("frame-ancestors 'self'");
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    }
  });

  it('rejects both an unspecified id and markup outside the reviewed source set', async () => {
    expect((await get('0'.repeat(64))).status).toBe(404);
    expect(() => reviewedHtmlPreviewId('<p>not a reviewed preview</p>')).toThrow(
      /not in the reviewed catalogue/,
    );
  });
});
