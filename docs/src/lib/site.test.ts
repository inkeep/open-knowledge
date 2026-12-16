import { afterEach, describe, expect, test, vi } from 'vitest';
import { metaDescription, SITE_DESCRIPTION } from './site.ts';

describe('NEXT_PUBLIC_SITE_URL', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  test.each([
    [undefined, 'https://openknowledge.ai'],
    ['', 'https://openknowledge.ai'],
    ['https://openknowledge.ai', 'https://openknowledge.ai'],
    ['https://openknowledge.com', 'https://openknowledge.com'],
  ])('builds absolute links with the site origin for %j', async (value, expected) => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', value);
    vi.resetModules();
    const { SITE_URL, absoluteSiteUrl } = await import('./site.ts');
    expect(SITE_URL).toBe(expected);
    expect(absoluteSiteUrl('/docs/overview')).toBe(`${expected}/docs/overview`);
  });

  test.each([
    'https://openknowledge.com/docs',
    'https://openknowledge.com/',
    ' https://openknowledge.ai',
    'https://example.org',
    'not a URL',
  ])('rejects %j as a site origin and names the value it read', async (value) => {
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', value);
    vi.resetModules();
    await expect(import('./site.ts')).rejects.toThrow(
      `NEXT_PUBLIC_SITE_URL must be https://openknowledge.ai or https://openknowledge.com, got ${JSON.stringify(value)}`,
    );
  });
});

const MAX = 160;

describe('metaDescription', () => {
  test('falls back to SITE_DESCRIPTION for empty / whitespace / null / undefined', () => {
    expect(metaDescription('')).toBe(SITE_DESCRIPTION);
    expect(metaDescription('   ')).toBe(SITE_DESCRIPTION);
    expect(metaDescription(null)).toBe(SITE_DESCRIPTION);
    expect(metaDescription(undefined)).toBe(SITE_DESCRIPTION);
  });

  test('honors an explicit fallback when text is empty', () => {
    expect(metaDescription('', 'custom fallback')).toBe('custom fallback');
  });

  test('passes short text through unchanged', () => {
    const s = 'A concise, healthy-length description.';
    expect(metaDescription(s)).toBe(s);
  });

  test('collapses internal whitespace and trims', () => {
    expect(metaDescription('  hello   world\n\tagain  ')).toBe('hello world again');
  });

  test('passes through text exactly at the limit without truncating', () => {
    const s = 'a'.repeat(MAX);
    expect(metaDescription(s)).toBe(s);
  });

  test('truncates over-long text to within the limit with an ellipsis', () => {
    const s = 'word '.repeat(60);
    const out = metaDescription(s);
    expect(out.length).toBeLessThanOrEqual(MAX);
    expect(out.endsWith('…')).toBe(true);
  });

  test('prefers a word boundary — does not cut mid-word when a space is available', () => {
    const s = `${'alpha '.repeat(40)}END`;
    const out = metaDescription(s);
    const body = out.replace(/…$/, '');
    expect(body.endsWith(' ')).toBe(false);
    expect(body).toBe(body.trimEnd());
    for (const token of body.split(' ')) {
      expect(token).toBe('alpha');
    }
  });

  test('hard-slices when there is no usable space in the truncation window', () => {
    const s = 'x'.repeat(MAX + 50);
    const out = metaDescription(s);
    expect(out.length).toBeLessThanOrEqual(MAX);
    expect(out.endsWith('…')).toBe(true);
  });
});
