import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  dispatchExternalLinkClick,
  isPageSchemeAddress,
  openExternalUrl,
} from './external-link.ts';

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
    'claude://example/notes',
    'cursor://example/notes',
    'codex://example/notes',
    'jetbrains://idea/plugin?id=example',
  ])('cancels %s and reports that it did not open', async (url) => {
    const preventDefault = vi.fn();
    const opened = dispatchExternalLinkClick({ ctrlKey: true, preventDefault }, url);

    expect(preventDefault).toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    await expect(opened).resolves.toBe(false);
  });

  test.each([
    'https://example.com/notes',
    'http://example.com/notes',
    'mailto:team@example.com',
    'jetbrains://idea/navigate/reference?project=example&path=src/Main.java',
  ])('hands %s to the desktop and reports success', async (url) => {
    const preventDefault = vi.fn();
    const opened = dispatchExternalLinkClick({ ctrlKey: true, preventDefault }, url);

    expect(preventDefault).toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith(url, { newWindow: true });
    await expect(opened).resolves.toBe(true);
  });

  test('hands a phone link to the desktop and reports that the desktop refused it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    openExternal.mockRejectedValueOnce(new Error('shell.openExternal blocked: scheme-not-allowed'));
    const preventDefault = vi.fn();
    const opened = dispatchExternalLinkClick({ ctrlKey: true, preventDefault }, 'tel:+15555551234');

    expect(preventDefault).toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith('tel:+15555551234', { newWindow: true });
    await expect(opened).resolves.toBe(false);
  });

  test.each([
    [
      'a click',
      () =>
        dispatchExternalLinkClick(
          { button: 0, preventDefault: vi.fn() },
          'cursor://acme.example/wiki/secret?token=abc#plan',
        ),
    ],
    ['a direct open', () => openExternalUrl('cursor://acme.example/wiki/secret?token=abc#plan')],
  ])('%s on a refused link logs its scheme without the rest of its address', (_name, open) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    open();

    expect(warn.mock.calls).toEqual([['[external-link] blocked non-safe scheme (cursor:)']]);
  });

  test('a direct open of an address without a scheme logs that it has none', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    openExternalUrl('//docs.example.com/guide');

    expect(openExternal).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['[external-link] blocked an address without a scheme']]);
  });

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

describe('a link clicked in the web app, which has no desktop bridge', () => {
  beforeEach(() => vi.stubGlobal('window', {}));
  afterEach(() => vi.unstubAllGlobals());

  test.each(['cursor://example/notes', 'claude://example/notes', 'openknowledge://example/notes'])(
    'cancels %s and reports that it did not open',
    async (url) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const preventDefault = vi.fn();
      const opened = dispatchExternalLinkClick({ button: 0, preventDefault }, url);

      expect(preventDefault).toHaveBeenCalled();
      await expect(opened).resolves.toBe(false);
    },
  );

  test.each(['//docs.example.com/guide', 'https://docs.example.com/guide'])(
    'leaves %s for the browser to follow',
    (url) => {
      const preventDefault = vi.fn();
      const opened = dispatchExternalLinkClick({ button: 0, preventDefault }, url);

      expect(preventDefault).not.toHaveBeenCalled();
      expect(opened).toBeUndefined();
    },
  );
});

describe('an address on the scheme of the page showing it', () => {
  beforeEach(() => vi.stubGlobal('window', { location: { protocol: 'ok-app:' } }));
  afterEach(() => vi.unstubAllGlobals());

  test('a route in the desktop app counts as one', () => {
    expect(isPageSchemeAddress('ok-app://localhost/acme/handbook#/notes/intro')).toBe(true);
  });

  test.each(['cursor://example/notes', 'https://example.com/notes', '//docs.example.com/guide'])(
    '%s does not',
    (url) => {
      expect(isPageSchemeAddress(url)).toBe(false);
    },
  );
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
