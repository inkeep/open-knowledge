import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { dispatchExternalLinkClick, openExternalUrl } from './external-link.ts';

describe('openExternalUrl — Electron host', () => {
  test('routes through okDesktop.shell.openExternal and does NOT open a new window', () => {
    const openExternal = vi.fn(async () => {});
    const openWindow = vi.fn(() => null);
    openExternalUrl('https://youtube.com/watch?v=abc', {
      okDesktop: { shell: { openExternal } },
      openWindow,
    });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith('https://youtube.com/watch?v=abc');
    expect(openWindow).not.toHaveBeenCalled();
  });
});

describe('a desktop app that fails to open an address', () => {
  test('logs where the address points without its path, query or fragment', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failed = Promise.withResolvers<void>();
    const openExternal = vi.fn(async () => {
      failed.resolve();
      throw new TypeError('https://app.example/acme/wiki/~/secret?token=abc#plan');
    });
    openExternalUrl('https://app.example/acme/wiki/~/secret?token=abc#plan', {
      okDesktop: { shell: { openExternal } },
    });
    await failed.promise;
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/app\.example|secret|token|plan/);
    expect(warn.mock.calls[0]).toEqual(['[external-link] openExternal failed (TypeError)']);
    warn.mockRestore();
  });
});

describe('a click that asks for a new window', () => {
  const openExternal = vi.fn(async () => {});

  beforeEach(() => {
    openExternal.mockClear();
    vi.stubGlobal('window', { okDesktop: { shell: { openExternal } } });
  });

  afterEach(() => vi.unstubAllGlobals());

  test.each([
    ['a plain click', { button: 0 }, []],
    ['a Cmd click', { button: 0, metaKey: true }, [{ newWindow: true }]],
    ['a Ctrl click', { button: 0, ctrlKey: true }, [{ newWindow: true }]],
    ['a Shift click', { button: 0, shiftKey: true }, [{ newWindow: true }]],
    ['a middle click', { button: 1 }, [{ newWindow: true }]],
  ])('%s hands the bridge its address and what it asked for', (_name, click, options) => {
    const preventDefault = vi.fn();
    dispatchExternalLinkClick({ ...click, preventDefault }, 'https://example.com');
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(openExternal.mock.calls).toEqual([['https://example.com', ...options]]);
  });

  test('a link opened with a new window asked for hands that to the bridge', () => {
    openExternalUrl('https://example.com', { newWindow: true });
    expect(openExternal.mock.calls).toEqual([['https://example.com', { newWindow: true }]]);
  });
});

describe('openExternalUrl — web host (no bridge)', () => {
  test('falls back to window.open with the new-tab + noopener features', () => {
    const openWindow = vi.fn(() => null);
    openExternalUrl('https://example.com', { okDesktop: undefined, openWindow });
    expect(openWindow).toHaveBeenCalledTimes(1);
    expect(openWindow).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
  });

  test('falls back to window.open when the bridge has no openExternal', () => {
    const openWindow = vi.fn(() => null);
    openExternalUrl('https://example.com', { okDesktop: { shell: {} }, openWindow });
    expect(openWindow).toHaveBeenCalledTimes(1);
    expect(openWindow).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
  });
});

describe('openExternalUrl — structural scheme gate (internal)', () => {
  test('an unsafe scheme is refused on the web path — never reaches window.open', () => {
    const openWindow = vi.fn(() => null);
    // biome-ignore lint/suspicious/noExplicitAny: exercising the security gate with a hostile scheme
    openExternalUrl('javascript:alert(1)' as any, { okDesktop: undefined, openWindow });
    expect(openWindow).not.toHaveBeenCalled();
  });

  test('an unsafe scheme is refused on the desktop path — never reaches the bridge', () => {
    const openExternal = vi.fn(() => Promise.resolve());
    // biome-ignore lint/suspicious/noExplicitAny: exercising the security gate with a hostile scheme
    openExternalUrl('javascript:alert(1)' as any, { okDesktop: { shell: { openExternal } } });
    expect(openExternal).not.toHaveBeenCalled();
  });
});
