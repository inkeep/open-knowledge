import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { prerenderedScriptManifest } from './static-script-policy-build.mjs';

vi.mock('node:fs', () => ({ readFileSync: vi.fn() }));

const knownHost = 'docs-preview.example.test';
const connect = "connect-src 'self'";
const hash = `'sha256-${createHash('sha256').update('fixture').digest('base64')}'`;

beforeEach(() => {
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('OK_PUBLIC_CSP_MODE', undefined);
  vi.stubEnv('OK_PUBLIC_CONNECT_CSP_MODE', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

function manifest(mode: 'report-only' | 'enforce') {
  return JSON.stringify({
    ...prerenderedScriptManifest({ '/docs/known': { initialRevalidateSeconds: false } }, () => ({
      html: '<script src="/vc-ap-123abc/_next/static/a.js"></script><script>fixture</script>',
    })),
    deploymentHosts: [knownHost],
    mode,
  });
}

async function responseFor(host: string, pathname = '/docs/known') {
  const { applyPublicHtmlPolicy } = await import('./static-script-policy');
  const response = new Headers();
  applyPublicHtmlPolicy(response, new Headers({ host }), pathname, connect);
  return response;
}

test('composes script and connect directives in one reporting field', async () => {
  vi.mocked(readFileSync).mockReturnValue(manifest('report-only'));
  const response = await responseFor(knownHost);
  const assets = `https://${knownHost}/vc-ap-123abc/_next/static/`;
  expect(response.get('Content-Security-Policy-Report-Only')).toBe(
    `${connect}; script-src ${assets} ${hash}; worker-src ${assets} blob:`,
  );
  expect(response.get('Content-Security-Policy')).not.toContain('script-src ');
});

test('does not silently omit enforced script policy for an unmatched deployment host', async () => {
  vi.mocked(readFileSync).mockReturnValue(manifest('enforce'));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const response = await responseFor('unlisted.example.test');
  expect(response.get('Content-Security-Policy')).toContain("script-src 'none'");
  expect(response.get('Content-Security-Policy-Report-Only')).toBe(connect);
  await responseFor('unlisted.example.test');
  expect(error).toHaveBeenCalledTimes(1);
});

test('an unusable hosted manifest is visible and fails closed in enforcement mode', async () => {
  vi.stubEnv('OK_PUBLIC_CSP_MODE', 'enforce');
  vi.mocked(readFileSync).mockReturnValue('{"mode":"enforce"}');
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const response = await responseFor(knownHost);
  expect(response.get('Content-Security-Policy')).toContain("script-src 'none'");
  expect(error).toHaveBeenCalledOnce();
});
