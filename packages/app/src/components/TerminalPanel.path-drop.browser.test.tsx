import type { TerminalShellFamily } from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OkDesktopBridge, OkPtyNotice } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

class MockFitAddon {
  fit = vi.fn(() => {});
}
class MockWebglAddon {}
class MockWebLinksAddon {}
class MockUnicode11Addon {}

class MockTerminal {
  cols = 80;
  rows = 24;
  unicode = { activeVersion: '6' };
  modes = { bracketedPasteMode: false, mouseTrackingMode: 'none' as string };
  options: Record<string, unknown>;
  hasSelection = vi.fn(() => false);
  getSelection = vi.fn(() => '');
  clearSelection = vi.fn(() => {});
  open = vi.fn(() => {});
  focus = vi.fn(() => {});
  dispose = vi.fn(() => {});
  paste = vi.fn((_data: string) => {});
  write = vi.fn((_data: string, cb?: () => void) => {
    cb?.();
  });
  loadAddon = vi.fn(() => {});
  onData = vi.fn((_cb: (d: string) => void) => ({ dispose() {} }));
  onTitleChange = vi.fn((_cb: (title: string) => void) => ({ dispose() {} }));
  attachCustomKeyEventHandler = vi.fn((_h: (e: KeyboardEvent) => boolean) => {});
  attachCustomWheelEventHandler = vi.fn(() => {});
  registerLinkProvider = vi.fn(() => ({ dispose() {} }));
  get buffer() {
    return { active: { getLine: () => ({ translateToString: () => '' }) } };
  }
  constructor(options: Record<string, unknown>) {
    this.options = options;
  }
}

class MockResizeObserver {
  observe = vi.fn(() => {});
  unobserve = vi.fn(() => {});
  disconnect = vi.fn(() => {});
}

vi.doMock('@xterm/xterm', async (importOriginal) => {
  const actualXterm = await importOriginal<object>();
  return { ...actualXterm, Terminal: MockTerminal };
});
vi.doMock('@xterm/addon-fit', async (importOriginal) => {
  const actualFit = await importOriginal<object>();
  return { ...actualFit, FitAddon: MockFitAddon };
});
vi.doMock('@xterm/addon-webgl', async (importOriginal) => {
  const actualWebgl = await importOriginal<object>();
  return { ...actualWebgl, WebglAddon: MockWebglAddon };
});
vi.doMock('@xterm/addon-web-links', async (importOriginal) => {
  const actualWebLinks = await importOriginal<object>();
  return { ...actualWebLinks, WebLinksAddon: MockWebLinksAddon };
});
vi.doMock('@xterm/addon-unicode11', async (importOriginal) => {
  const actualUnicode11 = await importOriginal<object>();
  return { ...actualUnicode11, Unicode11Addon: MockUnicode11Addon };
});

function makeBridge(platform: OkDesktopBridge['platform']) {
  const noticeSubs: Array<(m: OkPtyNotice) => void> = [];
  const terminal = {
    create: vi.fn(async () => ({ ok: true as const, ptyId: 'pty-1' })),
    input: vi.fn((_id: string, _d: string) => {}),
    resize: vi.fn(() => {}),
    kill: vi.fn(async () => {}),
    drain: vi.fn(() => {}),
    adopt: vi.fn(async () => ({ ok: true as const, replay: '' })),
    start: vi.fn(async () => ({ ok: true as const, replay: '' })),
    onData: vi.fn(() => vi.fn(() => {})),
    onExit: vi.fn(() => vi.fn(() => {})),
    onNotice: vi.fn((cb: (m: OkPtyNotice) => void) => {
      noticeSubs.push(cb);
      return vi.fn(() => {});
    }),
    claudePreflight: vi.fn(async () => ({ claude: 'present' as const })),
    cliPreflight: vi.fn(async () => ({ onPath: 'present' as const })),
  };
  return {
    bridge: {
      terminal,
      shell: { openExternal: vi.fn(async () => {}) },
      config: { e2eSmoke: false },
      platform,
      getPathForFile: (file: File) => `/Users/me/Downloads/${file.name}`,
    } as unknown as OkDesktopBridge,
    terminal,
    resolveShell: (shellFamily: TerminalShellFamily) => {
      for (const notify of noticeSubs)
        notify({ ptyId: 'pty-1', notice: 'shell-resolved', shellFamily });
    },
  };
}

const { TerminalPanel } = await import('./TerminalPanel');

async function renderRunningTerminal(platform: OkDesktopBridge['platform']) {
  const harness = makeBridge(platform);
  renderWithI18n(<TerminalPanel bridge={harness.bridge} />);
  await waitFor(() =>
    expect(document.querySelector('[data-terminal-status="running"]')).not.toBeNull(),
  );
  return harness;
}

function dropFile(name: string): void {
  const container = document.querySelector('[data-terminal-status]');
  if (container === null) throw new Error('terminal container not found');
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(['x'], name, { type: 'text/markdown' }));
  act(() => {
    container.dispatchEvent(
      new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }),
    );
  });
}

const HOSTILE_NAME = "x\\'(touch pwned-fish)\\'.md";

describe('dropping a file onto a macOS or Linux terminal', () => {
  beforeEach(() => {
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  });
  afterEach(() => {
    cleanup();
  });

  test.for(['posix', 'fish'] as const)(
    'types the path so POSIX shells and fish both read it literally when the login shell family is %s',
    async (family) => {
      const { terminal, resolveShell } = await renderRunningTerminal('darwin');
      act(() => resolveShell(family));

      dropFile(HOSTILE_NAME);

      expect(terminal.input).toHaveBeenCalledWith(
        'pty-1',
        "'/Users/me/Downloads/x'\\\\\\''(touch pwned-fish)'\\\\\\''.md' ",
      );
      expect(screen.queryByTestId('terminal-path-drop-notice-banner')).toBeNull();
    },
  );

  test('types nothing and says so when the shell is neither POSIX nor fish', async () => {
    const { terminal, resolveShell } = await renderRunningTerminal('linux');
    act(() => resolveShell('fallback'));

    dropFile('notes.md');

    expect(terminal.input).not.toHaveBeenCalled();
    expect(await screen.findByTestId('terminal-path-drop-notice-banner')).toBeTruthy();
  });

  test('types nothing and says so before the shell family is known', async () => {
    const { terminal } = await renderRunningTerminal('darwin');

    dropFile('notes.md');

    expect(terminal.input).not.toHaveBeenCalled();
    expect(await screen.findByTestId('terminal-path-drop-notice-banner')).toBeTruthy();
  });
});
