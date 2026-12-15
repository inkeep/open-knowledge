import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import type {
  ClaudeReadiness,
  OkDesktopBridge,
  OkPtyAdoptResult,
  OkPtyCreateResult,
} from '@/lib/desktop-bridge-types';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const SESSION_FOLDER = '/Users/me/project';

type ProvidedLink = { activate: (e: MouseEvent, t: string) => void; text: string };

let lastWebLinksHandler: ((event: MouseEvent, uri: string) => void) | null = null;
let lastTerm: MockTerminal | null = null;

class MockFitAddon {
  fit = vi.fn(() => {});
}
class MockWebglAddon {}
class MockWebLinksAddon {
  constructor(handler?: (event: MouseEvent, uri: string) => void) {
    lastWebLinksHandler = handler ?? null;
  }
}
class MockUnicode11Addon {}

class MockTerminal {
  cols = 80;
  rows = 24;
  unicode = { activeVersion: '6' };
  modes = { bracketedPasteMode: false, mouseTrackingMode: 'none' as string };
  element: HTMLElement | undefined = undefined;
  lineText = '';
  lineRows: string[] | null = null;
  options: Record<string, unknown>;
  linkProvider: {
    provideLinks(line: number, cb: (links: unknown[] | undefined) => void): void;
  } | null = null;
  linkProviderDispose = vi.fn(() => {});
  registerLinkProvider = vi.fn(
    (provider: {
      provideLinks(line: number, cb: (links: unknown[] | undefined) => void): void;
    }) => {
      this.linkProvider = provider;
      return { dispose: this.linkProviderDispose };
    },
  );
  hasSelection = vi.fn(() => false);
  getSelection = vi.fn(() => '');
  clearSelection = vi.fn(() => {});
  resize = vi.fn((cols: number, rows: number) => {
    this.cols = cols;
    this.rows = rows;
  });
  open = vi.fn((container: HTMLElement) => {
    const screen = document.createElement('div');
    screen.className = 'xterm-screen';
    container.appendChild(screen);
  });
  focus = vi.fn(() => {});
  dispose = vi.fn(() => {});
  paste = vi.fn((_data: string) => {});
  write = vi.fn((_data: string, callback?: () => void) => {
    callback?.();
  });
  loadAddon = vi.fn(() => {});
  onData = vi.fn(() => ({ dispose() {} }));
  onTitleChange = vi.fn(() => ({ dispose() {} }));
  attachCustomKeyEventHandler = vi.fn(() => {});
  attachCustomWheelEventHandler = vi.fn(() => {});
  get buffer() {
    return {
      active: {
        viewportY: 0,
        baseY: 0,
        getLine: (index: number) => {
          if (this.lineRows) {
            const row = this.lineRows[index];
            if (row === undefined) return undefined;
            return { translateToString: (_trim?: boolean) => row, isWrapped: index > 0 };
          }
          return { translateToString: (_trim?: boolean) => this.lineText, isWrapped: false };
        },
      },
    };
  }
  constructor(options: Record<string, unknown>) {
    this.options = options;
    lastTerm = this;
  }
}

class MockResizeObserver {
  observe = vi.fn(() => {});
  unobserve = vi.fn(() => {});
  disconnect = vi.fn(() => {});
}

vi.doMock('@xterm/xterm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/xterm')>();
  return {
    ...actual,
    Terminal: MockTerminal,
  };
});
vi.doMock('@xterm/addon-fit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/addon-fit')>();
  return {
    ...actual,
    FitAddon: MockFitAddon,
  };
});
vi.doMock('@xterm/addon-webgl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/addon-webgl')>();
  return {
    ...actual,
    WebglAddon: MockWebglAddon,
  };
});
vi.doMock('@xterm/addon-web-links', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/addon-web-links')>();
  return {
    ...actual,
    WebLinksAddon: MockWebLinksAddon,
  };
});
vi.doMock('@xterm/addon-unicode11', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xterm/addon-unicode11')>();
  return {
    ...actual,
    Unicode11Addon: MockUnicode11Addon,
  };
});

const WIRED: ClaudeReadiness = { claude: 'present' };

function makeBridge(
  createResult: OkPtyCreateResult = { ok: true, ptyId: 'pty-1', folder: SESSION_FOLDER },
  startedFolder: string | null = createResult.ok ? createResult.folder : null,
) {
  const openExternal = vi.fn(async (_url: string) => {});
  const openAsset = vi.fn(
    async (_relPath: string): Promise<{ ok: true } | { ok: false; reason: string }> => ({
      ok: true,
    }),
  );
  const revealAsset = vi.fn(async (_relPath: string) => ({ ok: true }) as { ok: true });
  const revealExternal = vi.fn(
    async (_absPath: string) =>
      ({ ok: true, outcome: 'revealed' }) as { ok: true; outcome: 'revealed' },
  );
  const checkTargetExists = vi.fn(
    async (request: {
      projectPath?: string;
      kind: 'doc' | 'folder';
      path: string;
    }): Promise<'exists' | 'missing' | 'unreadable'> =>
      request.projectPath === startedFolder ? 'exists' : 'unreadable',
  );
  const adopt = vi.fn(
    async (_id: string, _opts?: { start?: boolean }): Promise<OkPtyAdoptResult> => ({
      ok: true,
      replay: '',
      cols: 80,
      rows: 24,
    }),
  );
  const terminal = {
    create: vi.fn(async () => createResult),
    adopt,
    start: vi.fn((id: string) => adopt(id, { start: true })),
    input: vi.fn(() => {}),
    resize: vi.fn(() => {}),
    kill: vi.fn(async () => {}),
    drain: vi.fn(() => {}),
    onData: vi.fn(() => vi.fn(() => {})),
    onExit: vi.fn(() => vi.fn(() => {})),
    onNotice: vi.fn(() => vi.fn(() => {})),
    claudePreflight: vi.fn(async () => WIRED),
    cliPreflight: vi.fn(async () => ({ onPath: 'present' as const })),
  };
  return {
    bridge: {
      terminal,
      shell: { openExternal, openAsset, revealAsset, revealExternal },
      project: { checkTargetExists },
      config: { e2eSmoke: false },
      platform: 'darwin',
    } as unknown as OkDesktopBridge,
    terminal,
    openExternal,
    openAsset,
    revealAsset,
    revealExternal,
    checkTargetExists,
  };
}

function provide(term: MockTerminal, bufferLine = 1): Promise<ProvidedLink[]> {
  return new Promise((resolve) => {
    term.linkProvider?.provideLinks(bufferLine, (links) =>
      resolve((links ?? []) as ProvidedLink[]),
    );
  });
}

async function mountedTerminal(
  ui: Parameters<typeof renderWithI18n>[0],
): Promise<{ term: MockTerminal; unmount: () => void }> {
  const { unmount } = renderWithI18n(ui);
  await waitFor(() => expect(lastTerm?.linkProvider).toBeTruthy());
  return { term: lastTerm as MockTerminal, unmount };
}

const { TerminalPanel } = await import('./TerminalPanel');

describe('TerminalPanel clickable links', () => {
  beforeEach(() => {
    lastTerm = null;
    lastWebLinksHandler = null;
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  });
  afterEach(() => {
    cleanup();
    __resetPaneVisibilityStoreForTests();
    __resetPageListCacheForTests();
    window.location.hash = '';
  });

  test('routes URL clicks (WebLinksAddon + OSC 8) through the bridge', async () => {
    const { bridge, openExternal } = makeBridge();
    renderWithI18n(<TerminalPanel bridge={bridge} />);
    await waitFor(() => expect(lastTerm).not.toBeNull());

    expect(lastWebLinksHandler).not.toBeNull();
    lastWebLinksHandler?.({} as MouseEvent, 'https://example.com');
    expect(openExternal).toHaveBeenCalledWith('https://example.com');

    const linkHandler = lastTerm?.options.linkHandler as
      | { activate: (e: MouseEvent, uri: string) => void }
      | undefined;
    linkHandler?.activate({} as MouseEvent, 'https://osc8.example');
    expect(openExternal).toHaveBeenCalledWith('https://osc8.example');

    const cmdClick = new MouseEvent('mouseup', { metaKey: true });
    lastWebLinksHandler?.(cmdClick, 'https://example.com/plans');
    linkHandler?.activate(cmdClick, 'https://osc8.example/plans');
    expect(openExternal.mock.calls.slice(2)).toEqual([
      ['https://example.com/plans', { newWindow: true }],
      ['https://osc8.example/plans', { newWindow: true }],
    ]);
  });

  test('a link the system could not open says so and offers to try again', async () => {
    const { bridge, openExternal } = makeBridge();
    openExternal.mockRejectedValueOnce(new Error('no browser'));
    renderWithI18n(
      <>
        <BaseToaster />
        <TerminalPanel bridge={bridge} />
      </>,
    );
    await waitFor(() => expect(lastTerm).not.toBeNull());

    lastWebLinksHandler?.({} as MouseEvent, 'https://example.com/plans');

    expect(await screen.findByText("Couldn't open the link.")).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(openExternal.mock.calls).toEqual([
      ['https://example.com/plans'],
      ['https://example.com/plans'],
    ]);
  });

  test('a link that fails after its terminal closed offers no retry', async () => {
    const { bridge, openExternal } = makeBridge();
    const opening = Promise.withResolvers<void>();
    openExternal.mockImplementationOnce(() => opening.promise);
    const warn = vi.spyOn(console, 'warn');
    const view = renderWithI18n(
      <>
        <BaseToaster />
        <TerminalPanel bridge={bridge} />
      </>,
    );
    await waitFor(() => expect(lastTerm).not.toBeNull());
    lastWebLinksHandler?.({} as MouseEvent, 'https://example.com/plans');

    view.rerender(<BaseToaster />);
    opening.reject(new Error('no browser'));
    await expect
      .poll(() => warn.mock.calls.some(([message]) => String(message).startsWith('[terminal]')))
      .toBe(true);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    expect(screen.queryByText("Couldn't open the link.")).toBeNull();
  });

  test('a click that asks for a new window opens it right after a plain click on the same link', async () => {
    const { bridge, openExternal } = makeBridge();
    await mountedTerminal(<TerminalPanel bridge={bridge} />);

    lastWebLinksHandler?.(new MouseEvent('mouseup'), 'https://example.com/plans');
    lastWebLinksHandler?.(
      new MouseEvent('mouseup', { metaKey: true }),
      'https://example.com/plans',
    );

    expect(openExternal.mock.calls).toEqual([
      ['https://example.com/plans'],
      ['https://example.com/plans', { newWindow: true }],
    ]);
  });

  test.each([
    ['a secondary click', { button: 2 }],
    ['a Control-click on a Mac', { ctrlKey: true }],
  ])('%s on a link opens nothing', async (_name, click) => {
    const { bridge, openExternal } = makeBridge();
    await mountedTerminal(<TerminalPanel bridge={bridge} />);

    lastWebLinksHandler?.(new MouseEvent('mouseup', click), 'https://example.com/plans');

    expect(openExternal).not.toHaveBeenCalled();
  });

  test('a middle click on a link opens a new window while other text is selected', async () => {
    const { bridge, openExternal } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.hasSelection.mockReturnValue(true);

    lastWebLinksHandler?.(new MouseEvent('mouseup', { button: 1 }), 'https://example.com/plans');

    expect(openExternal.mock.calls).toEqual([['https://example.com/plans', { newWindow: true }]]);
  });

  test('a Shift-click on a link that ends a selection opens nothing', async () => {
    const { bridge, openExternal } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.hasSelection.mockReturnValue(true);

    lastWebLinksHandler?.(new MouseEvent('mouseup', { shiftKey: true }), 'https://example.com');

    expect(openExternal).not.toHaveBeenCalled();
  });

  test('registers a file-path link provider once the panel mounts', async () => {
    const { bridge } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    expect(term.registerLinkProvider).toHaveBeenCalledTimes(1);
  });

  test('clicking a markdown path navigates the editor to the doc', async () => {
    const { bridge } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.lineText = 'edited notes/a.md';

    const [link] = await provide(term);
    expect(link?.text).toBe('notes/a.md');
    window.location.hash = '';
    link?.activate({} as MouseEvent, link.text);
    expect(window.location.hash).toBe('#/notes/a.md');
  });

  test('clicking a listed text document opens it at its file path', async () => {
    setPageListCache({
      pages: new Set(['tool.py']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(new Map([['tool.py', storedDocumentPath('tool.py')]]), true),
    });
    const { bridge } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.lineText = 'edited ./tool.py';

    const [link] = await provide(term);
    expect(link?.text).toBe('./tool.py');
    window.location.hash = '';
    link?.activate({} as MouseEvent, link.text);
    expect(window.location.hash).toBe('#/tool.py');
  });

  test('an absolute path inside the folder the shell started in opens as a page', async () => {
    const { bridge } = makeBridge({ ok: true, ptyId: 'pty-1', folder: '/Users/me/started-here' });
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.lineText = 'edited /Users/me/started-here/notes/a.md';

    const [link] = await provide(term);
    expect(link?.text).toBe('/Users/me/started-here/notes/a.md');
    link?.activate({} as MouseEvent, link.text);
    expect(window.location.hash).toBe('#/notes/a.md');
  });

  test('a shell started outside any brain folder hands an absolute path to the system instead of opening it as a page', async () => {
    const { bridge, revealExternal } = makeBridge({ ok: true, ptyId: 'pty-1', folder: null });
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.lineText = 'edited /Users/me/notes/a.md';

    const [link] = await provide(term);
    expect(link?.text).toBe('/Users/me/notes/a.md');
    window.location.hash = '';
    link?.activate({} as MouseEvent, link.text);
    await waitFor(() => expect(revealExternal).toHaveBeenCalledWith('/Users/me/notes/a.md'));
    expect(window.location.hash).toBe('');
  });

  test('a relative path in an adopted shell links when it exists in the folder it was adopted with', async () => {
    const { bridge, terminal } = makeBridge(undefined, '/Users/me/adopted');
    const { term } = await mountedTerminal(
      <TerminalPanel bridge={bridge} adoptPtyId="pty-9" adoptFolder="/Users/me/adopted" />,
    );
    await waitFor(() => expect(terminal.adopt).toHaveBeenCalledWith('pty-9'));
    term.lineText = 'edited notes/b.md';

    const [link] = await provide(term);
    expect(link?.text).toBe('notes/b.md');
  });

  test('an adopted shell resolves paths against the folder it was adopted with', async () => {
    const { bridge, revealExternal, terminal } = makeBridge(undefined, '/Users/me/adopted');
    const { term } = await mountedTerminal(
      <TerminalPanel bridge={bridge} adoptPtyId="pty-9" adoptFolder="/Users/me/adopted" />,
    );
    await waitFor(() => expect(terminal.adopt).toHaveBeenCalledWith('pty-9'));
    term.lineText = 'edited /Users/me/adopted/notes/b.md';

    const [inside] = await provide(term);
    expect(inside?.text).toBe('/Users/me/adopted/notes/b.md');
    inside?.activate({} as MouseEvent, inside.text);
    expect(window.location.hash).toBe('#/notes/b.md');

    term.lineText = `wrote ${SESSION_FOLDER}/c.md`;
    const [outside] = await provide(term);
    outside?.activate({} as MouseEvent, outside.text);
    await waitFor(() => expect(revealExternal).toHaveBeenCalledWith(`${SESSION_FOLDER}/c.md`));
    expect(terminal.create).not.toHaveBeenCalled();
  });

  test('stitches a path wrapped across buffer rows and navigates it', async () => {
    const { bridge } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.cols = 19;
    term.lineRows = ['see docs/guide/very', '-long.md'];

    const [link] = await provide(term);
    expect(link?.text).toBe('docs/guide/very-long.md');
    window.location.hash = '';
    link?.activate({} as MouseEvent, link.text);
    expect(window.location.hash).toBe('#/docs/guide/very-long.md');
  });

  test('reconstructs a wrapped path when its continuation row is hovered (backward walk)', async () => {
    const { bridge } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.cols = 19;
    term.lineRows = ['see docs/guide/very', '-long.md'];
    const [link] = await provide(term, 2);
    expect(link?.text).toBe('docs/guide/very-long.md');
    window.location.hash = '';
    link?.activate({} as MouseEvent, link.text);
    expect(window.location.hash).toBe('#/docs/guide/very-long.md');
  });

  test('clicking a trailing-slash folder navigates the editor to that folder', async () => {
    const { bridge } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.lineText = 'cd packages/app/';

    const [link] = await provide(term);
    expect(link?.text).toBe('packages/app');
    window.location.hash = '';
    link?.activate({} as MouseEvent, link.text);
    expect(window.location.hash).toBe('#/packages/app/');
  });

  test.each([
    { kind: 'markdown path', line: 'edited notes/a.md', text: 'notes/a.md', hash: '#/notes/a.md' },
    {
      kind: 'trailing-slash folder',
      line: 'cd packages/app/',
      text: 'packages/app',
      hash: '#/packages/app/',
    },
  ])(
    'clicking a $kind shows a hidden editor before navigating to it',
    async ({ line, text, hash }) => {
      const reveals: Array<PaneVisibilityRequest & { hashWhenAsked: string }> = [];
      paneVisibilityStore.subscribeRequests((request) => {
        reveals.push({ ...request, hashWhenAsked: window.location.hash });
      });
      paneVisibilityStore.publish({
        editor: { open: false, onScreen: false },
        agents: null,
        terminal: null,
      });
      const { bridge } = makeBridge();
      const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
      term.lineText = line;

      const [link] = await provide(term);
      expect(link?.text).toBe(text);
      window.location.hash = '';
      link?.activate({} as MouseEvent, link.text);

      expect(reveals).toEqual([{ pane: 'editor', open: true, hashWhenAsked: '' }]);
      expect(window.location.hash).toBe(hash);
    },
  );

  test('a non-blocked openAsset failure surfaces silently — no reveal fallback', async () => {
    const { bridge, openAsset, revealAsset } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.lineText = 'wrote data/x.csv';

    const [link] = await provide(term);
    openAsset.mockResolvedValueOnce({ ok: false, reason: 'not-found' });
    link?.activate({} as MouseEvent, link.text);
    await waitFor(() => expect(openAsset).toHaveBeenCalledWith('data/x.csv'));
    expect(revealAsset).not.toHaveBeenCalled();
  });

  test('disposes the file-link provider on unmount', async () => {
    const { bridge } = makeBridge();
    const { term, unmount } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    unmount();
    expect(term.linkProviderDispose).toHaveBeenCalledTimes(1);
  });

  test('clicking a non-doc path OS-delegates via openAsset, revealing on block', async () => {
    const { bridge, openAsset, revealAsset } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.lineText = 'wrote data/x.csv';

    const [link] = await provide(term);
    expect(link?.text).toBe('data/x.csv');
    link?.activate({} as MouseEvent, link.text);
    await waitFor(() => expect(openAsset).toHaveBeenCalledWith('data/x.csv'));

    openAsset.mockResolvedValueOnce({ ok: false, reason: 'extension-blocked' });
    link?.activate({} as MouseEvent, link.text);
    await waitFor(() => expect(revealAsset).toHaveBeenCalledWith('data/x.csv'));

    openAsset.mockResolvedValueOnce({ ok: false, reason: 'not-a-file' });
    link?.activate({} as MouseEvent, link.text);
    await waitFor(() => expect(revealAsset).toHaveBeenCalledTimes(2));
  });

  test('clicking an out-of-brain absolute path routes the reveal-external dialog', async () => {
    const { bridge, revealExternal } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.lineText = 'built /tmp/out/report.pdf';
    const [link] = await provide(term);
    expect(link?.text).toBe('/tmp/out/report.pdf');
    link?.activate({} as MouseEvent, link.text);
    await waitFor(() => expect(revealExternal).toHaveBeenCalledWith('/tmp/out/report.pdf'));
  });

  test('defers URL clicks to a mouse-tracking TUI (no double-open with claude)', async () => {
    const { bridge, openExternal } = makeBridge();
    renderWithI18n(<TerminalPanel bridge={bridge} />);
    await waitFor(() => expect(lastTerm).not.toBeNull());
    (lastTerm as MockTerminal).modes.mouseTrackingMode = 'any';
    lastWebLinksHandler?.({} as MouseEvent, 'https://example.com');
    const osc8 = lastTerm?.options.linkHandler as {
      activate: (e: MouseEvent, u: string) => void;
    };
    osc8.activate({} as MouseEvent, 'https://example.com');
    expect(openExternal).not.toHaveBeenCalled();
  });

  test('still opens FILE clicks inside a mouse-tracking TUI (only URLs defer)', async () => {
    const { bridge, openAsset } = makeBridge();
    const { term } = await mountedTerminal(<TerminalPanel bridge={bridge} />);
    term.lineText = 'wrote data/x.csv';
    const [link] = await provide(term);
    term.modes.mouseTrackingMode = 'any';
    link?.activate({} as MouseEvent, link.text);
    await waitFor(() => expect(openAsset).toHaveBeenCalledWith('data/x.csv'));
  });
});
