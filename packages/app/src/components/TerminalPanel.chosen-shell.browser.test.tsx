import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { WindowsTerminalShell } from '@inkeep/openknowledge-core/settings';
import type { Messages } from '@lingui/core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { OkDesktopBridge, OkPtyNotice } from '@/lib/desktop-bridge-types';
import { i18n } from '@/lib/i18n';
import spanishCatalog from '@/locales/es/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

class MockFitAddon {
  fit = vi.fn(() => {});
}
class MockWebglAddon {}
class MockWebLinksAddon {}
class MockUnicode11Addon {}

const terminals: MockTerminal[] = [];

class MockTerminal {
  cols = 80;
  rows = 24;
  unicode = { activeVersion: '6' };
  modes = { bracketedPasteMode: false, mouseTrackingMode: 'none' as string };
  options: Record<string, unknown>;
  hasSelection = vi.fn(() => false);
  getSelection = vi.fn(() => '');
  clearSelection = vi.fn(() => {});
  resize = vi.fn((cols: number, rows: number) => {
    this.cols = cols;
    this.rows = rows;
  });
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
    terminals.push(this);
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

function makeBridge(noticesBeforeAdopt: readonly OkPtyNotice[] = []) {
  const noticeSubs: Array<(m: OkPtyNotice) => void> = [];
  const notify = (notice: OkPtyNotice) => {
    for (const subscriber of noticeSubs) subscriber(notice);
  };
  const terminal = {
    create: vi.fn(async () => ({ ok: true as const, ptyId: 'pty-1' })),
    input: vi.fn((_id: string, _d: string) => {}),
    resize: vi.fn(() => {}),
    kill: vi.fn(async () => {}),
    drain: vi.fn(() => {}),
    adopt: vi.fn(async () => {
      for (const notice of noticesBeforeAdopt) notify(notice);
      return { ok: true as const, replay: '' };
    }),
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
      platform: 'win32',
      getPathForFile: (file: File) => `C:\\Users\\me\\Downloads\\${file.name}`,
    } as unknown as OkDesktopBridge,
    terminal,
    notify,
  };
}

const { TerminalPanel } = await import('./TerminalPanel');

function runningTerminal(): Element | null {
  return document.querySelector('[data-terminal-status="running"]');
}

async function renderRunningTerminal() {
  const harness = makeBridge();
  renderWithI18n(<TerminalPanel bridge={harness.bridge} />);
  await waitFor(() => expect(runningTerminal()).not.toBeNull());
  return harness;
}

async function renderAdoptedTerminal(noticesBeforeAdopt: readonly OkPtyNotice[]) {
  const harness = makeBridge(noticesBeforeAdopt);
  renderWithI18n(<TerminalPanel bridge={harness.bridge} adoptPtyId="pty-1" />);
  await waitFor(() => expect(runningTerminal()).not.toBeNull());
  return harness;
}

function unavailable(chosenShell: WindowsTerminalShell, ptyId = 'pty-1'): OkPtyNotice {
  return { ptyId, notice: 'chosen-shell-unavailable', chosenShell };
}

function fallbackBanner(): HTMLElement | undefined {
  return screen
    .queryAllByRole('status')
    .find((element) => element.textContent?.includes('the Windows folder or your user folder'));
}

function typeIntoTerminal(data: string): void {
  const terminal = terminals.at(-1);
  if (terminal === undefined) throw new Error('no terminal was opened');
  act(() => {
    for (const [listen] of terminal.onData.mock.calls) listen(data);
  });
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

describe('a terminal tab whose saved Windows shell is not on this computer', () => {
  beforeEach(() => {
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  });
  afterEach(() => {
    cleanup();
    terminals.length = 0;
  });

  test.for([
    ['pwsh', 'PowerShell 7'],
    ['windows_powershell', 'Windows PowerShell'],
    ['cmd', 'Command Prompt'],
    ['git_bash', 'Git Bash'],
  ] as const)(
    'says %s was not found where shells are looked for, that the automatic shell opened, and where to change it',
    async ([chosenShell, name]) => {
      const { notify } = await renderRunningTerminal();

      act(() => notify(unavailable(chosenShell)));

      await waitFor(() => expect(fallbackBanner()).toBeDefined());
      expect(fallbackBanner()?.textContent).toBe(
        `${name} wasn't found in Program Files, the Windows folder or your user folder, so this terminal opened the shell Automatic finds instead. You can change the terminal shell in Settings.`,
      );
    },
  );

  test('keeps the terminal taking input while the banner shows and after it is dismissed, and puts focus back in the terminal', async () => {
    const { notify, terminal } = await renderRunningTerminal();
    act(() => notify(unavailable('git_bash')));
    await waitFor(() => expect(fallbackBanner()).toBeDefined());

    typeIntoTerminal('dir\r');
    expect(terminal.input).toHaveBeenLastCalledWith('pty-1', 'dir\r');

    const dismiss = fallbackBanner()?.querySelector('button');
    if (!dismiss) throw new Error('the banner has no dismiss button');
    expect(dismiss.getAttribute('aria-label')).toBe('Dismiss');
    const xterm = terminals.at(-1);
    xterm?.focus.mockClear();
    await userEvent.click(dismiss);

    await waitFor(() => expect(fallbackBanner()).toBeUndefined());
    expect(xterm?.focus).toHaveBeenCalledTimes(1);
    expect(runningTerminal()).not.toBeNull();
    expect(terminal.kill).not.toHaveBeenCalled();
    typeIntoTerminal('echo ok\r');
    expect(terminal.input).toHaveBeenLastCalledWith('pty-1', 'echo ok\r');
  });

  test('shows the banner once an adopted tab attaches when the notice arrived before it', async () => {
    const { terminal } = await renderAdoptedTerminal([unavailable('cmd')]);
    expect(terminal.adopt).toHaveBeenCalledWith('pty-1');
    expect(terminal.create).not.toHaveBeenCalled();

    await waitFor(() =>
      expect(fallbackBanner()?.textContent).toMatch(/^Command Prompt wasn't found/),
    );
  });

  test('shows nothing in a tab that started its own shell or another tab’s notice', async () => {
    const { notify } = await renderRunningTerminal();

    act(() => {
      notify({ ptyId: 'pty-1', notice: 'shell-resolved', shellFamily: 'powershell' });
      notify(unavailable('git_bash', 'pty-2'));
    });
    expect(runningTerminal()).not.toBeNull();
    expect(fallbackBanner()).toBeUndefined();

    act(() => notify(unavailable('git_bash')));
    await waitFor(() => expect(fallbackBanner()).toBeDefined());
  });

  test('lets a dropped-file notice show first and returns to the shell notice after it', async () => {
    const { notify } = await renderRunningTerminal();
    act(() => notify(unavailable('git_bash')));
    await waitFor(() => expect(fallbackBanner()).toBeDefined());

    dropFile('notes.md');

    const pathDrop = await screen.findByTestId('terminal-path-drop-notice-banner');
    expect(fallbackBanner()).toBeUndefined();
    const dismiss = pathDrop.querySelector('button');
    if (!dismiss) throw new Error('the dropped-file banner has no dismiss button');
    await userEvent.click(dismiss);

    await waitFor(() => expect(fallbackBanner()).toBeDefined());
  });
});

describe('the unavailable-shell banner in another language', () => {
  beforeEach(() => {
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
    i18n.load('es', spanishCatalog.messages as unknown as Messages);
    act(() => i18n.activate('es'));
  });
  afterEach(() => {
    cleanup();
    terminals.length = 0;
    act(() => i18n.activate(FALLBACK_LOCALE));
  });

  test.for([
    ['cmd', 'Símbolo del sistema'],
    ['git_bash', 'Git Bash'],
  ] as const)('names %s the way a Spanish reader knows it', async ([chosenShell, name]) => {
    const { notify } = await renderRunningTerminal();

    act(() => notify(unavailable(chosenShell)));

    const banner = await screen.findByText(`No se encontró ${name} en Program Files`, {
      exact: false,
    });
    expect(banner.closest('[role="status"]')?.textContent).toBe(
      `No se encontró ${name} en Program Files, en la carpeta de Windows ni en tu carpeta de usuario, así que esta terminal abrió en su lugar el shell que encuentra «Automático». Puedes cambiar el shell de la terminal en Ajustes.`,
    );
  });
});
