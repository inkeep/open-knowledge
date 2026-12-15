import { describe, expect, test, vi } from 'vitest';
import { KNOWN_TARGETS } from '../../../app/src/lib/handoff/targets.ts';
import {
  ALLOWED_SCHEMES,
  checkOutboundUrl,
  handleShellOpenExternal,
  openExternalFailureReason,
} from '../../src/main/shell-allowlist.ts';

describe('checkOutboundUrl (D47 outbound scheme allowlist)', () => {
  test('allows https:', () => {
    expect(checkOutboundUrl('https://example.com')).toEqual({ ok: true });
  });

  test('allows http:', () => {
    expect(checkOutboundUrl('http://example.com')).toEqual({ ok: true });
  });

  test('allows mailto:', () => {
    expect(checkOutboundUrl('mailto:hello@example.com')).toEqual({ ok: true });
  });

  test('allows openknowledge: (our own deep-link scheme)', () => {
    expect(checkOutboundUrl('openknowledge://open?project=/tmp')).toEqual({ ok: true });
  });

  test('rejects ms-msdt: (Shabarkin 2022 RCE class)', () => {
    const result = checkOutboundUrl('ms-msdt:launch?id=xyz');
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('scheme-not-allowed');
  });

  test('rejects file:', () => {
    const result = checkOutboundUrl('file:///etc/passwd');
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('scheme-not-allowed');
  });

  test('rejects javascript:', () => {
    const result = checkOutboundUrl('javascript:alert(1)');
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('scheme-not-allowed');
  });

  test('rejects search-ms:', () => {
    const result = checkOutboundUrl('search-ms:query=x');
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('scheme-not-allowed');
  });

  test('rejects malformed URL', () => {
    const result = checkOutboundUrl('not a url');
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-url');
  });

  test('rejects data: (data URI RCE class)', () => {
    const result = checkOutboundUrl('data:text/html,<script>alert(1)</script>');
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('scheme-not-allowed');
  });

  describe('M4 US-008 AC — per-scheme verification', () => {
    test.each([
      ['https://example.com', true],
      ['http://example.com', true],
      ['mailto:hi@example.com', true],
      ['openknowledge://open?project=/tmp&doc=x', true],
      ['file:///etc/passwd', false],
      ['javascript:alert(1)', false],
      ['data:text/html,x', false],
    ] as const)('checkOutboundUrl(%s) allowed=%s', (url, allowed) => {
      const result = checkOutboundUrl(url);
      expect(result.ok).toBe(allowed);
    });
  });
});

describe('handleShellOpenExternal (preload → main bridge enforcement)', () => {
  test('delegates to openExternal for allowed schemes', async () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const handle = handleShellOpenExternal({ openExternal });
    await handle('https://example.com');
    expect(openExternal).toHaveBeenCalledWith('https://example.com');
  });

  test('delegates to openExternal for openknowledge:// (our own scheme)', async () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const handle = handleShellOpenExternal({ openExternal });
    await handle('openknowledge://open?project=/tmp&doc=x');
    expect(openExternal).toHaveBeenCalledWith('openknowledge://open?project=/tmp&doc=x');
  });

  test('rejects file:// with a scheme-not-allowed error (no openExternal call)', async () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const handle = handleShellOpenExternal({ openExternal });
    await expect(handle('file:///etc/passwd')).rejects.toThrow(/scheme-not-allowed/);
    expect(openExternal).not.toHaveBeenCalled();
  });

  test('rejects javascript: with a scheme-not-allowed error', async () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const handle = handleShellOpenExternal({ openExternal });
    await expect(handle('javascript:alert(1)')).rejects.toThrow(/scheme-not-allowed/);
    expect(openExternal).not.toHaveBeenCalled();
  });

  test('rejects data: with a scheme-not-allowed error', async () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const handle = handleShellOpenExternal({ openExternal });
    await expect(handle('data:text/html,x')).rejects.toThrow(/scheme-not-allowed/);
    expect(openExternal).not.toHaveBeenCalled();
  });

  test('rejects malformed URL with invalid-url reason', async () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const handle = handleShellOpenExternal({ openExternal });
    await expect(handle('not a url')).rejects.toThrow(/invalid-url/);
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('ALLOWED_SCHEMES exact-set contract (D47 + handoff extension)', () => {
  test('exact-set allowlist membership', () => {
    expect([...ALLOWED_SCHEMES].sort()).toEqual([
      'claude:',
      'codex:',
      'cursor:',
      'http:',
      'https:',
      'mailto:',
      'openknowledge:',
    ]);
  });
});

describe('checkOutboundUrl — handoff scheme coverage (specs/2026-04-21-open-in-agent-desktop §6.6)', () => {
  test.each([
    ['claude://code/new?q=x&folder=y&file=z', true],
    ['codex://new?prompt=x&path=y', true],
    ['cursor://anysphere.cursor-deeplink/prompt?text=x&project=y&mode=agent', true],
    ['file:///etc/passwd', false],
    ['ms-msdt:/id/PCWDiagnostic', false],
    ['javascript:alert(1)', false],
  ] as const)('checkOutboundUrl(%s).ok === %s', (url, expected) => {
    expect(checkOutboundUrl(url).ok).toBe(expected);
  });
});

describe('checkOutboundUrl — links that open a file in a JetBrains IDE', () => {
  test.each([
    'jetbrains://php-storm/navigate/reference?project=example-project&path=src%2FExample.php',
    'jetbrains://idea/navigate/reference?project=handbook&path=src/main/App.kt:42',
  ])('%s is handed to the system', (url) => {
    expect(checkOutboundUrl(url)).toEqual({ ok: true });
  });

  test.each([
    'jetbrains://idea/plugin?id=com.example.plugin',
    'jetbrains://idea/checkout/git?checkout.repo=https://example.com/repo.git',
    'jetbrains://idea/settings?name=Plugins',
    'jetbrains://idea/plugin/../navigate/reference?project=handbook',
    'jetbrains://idea/navigate/../plugin?id=com.example.plugin',
    'jetbrains://idea/navigate/%2e%2e/plugin?id=com.example.plugin',
    'jetbrains://idea/navigate/reference/../../plugin?id=com.example.plugin',
    'jetbrains:///navigate/reference?project=handbook',
    'jetbrains:navigate/reference?project=handbook',
  ])('%s is refused', (url) => {
    expect(checkOutboundUrl(url).ok).toBe(false);
  });
});

describe('drift detector — KNOWN_TARGETS schemes ⊆ ALLOWED_SCHEMES', () => {
  test('every KNOWN_TARGETS scheme is in ALLOWED_SCHEMES', () => {
    const knownSchemes = new Set(KNOWN_TARGETS.flatMap((t) => t.schemes));
    expect(knownSchemes.size).toBeGreaterThan(0);
    for (const scheme of knownSchemes) {
      expect(ALLOWED_SCHEMES.has(scheme)).toBe(true);
    }
  });
});

describe('openExternalFailureReason', () => {
  test('names the refusal of a blocked address without the address', async () => {
    const open = handleShellOpenExternal({ openExternal: async () => {} });
    const refusal = await open('ms-msdt:/id PCWDiagnostic').catch((err: unknown) => err);

    expect(openExternalFailureReason(refusal)).toBe('blocked: scheme-not-allowed');
  });

  test('gives one bounded reason for a failure of the system itself', () => {
    expect(openExternalFailureReason(new Error('Failed to open https://example.com/private'))).toBe(
      'not-opened',
    );
  });
});
