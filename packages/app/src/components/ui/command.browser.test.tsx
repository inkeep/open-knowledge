import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { useDeferredValue, useEffect, useRef, useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { captureBugReport } from '@/lib/bug-report-capture';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  applyTheme,
  THEME_CASES,
  withAppStylesheet,
} from '../../../tests/foundation/theme-cases.test-helper';
import { textMeasurement } from '../../../tests/foundation/theme-contrast.test-helper';
import { recordCloseWatchers } from './close-watcher.test-helper';
import {
  Command,
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
  useSelectFirstItemOn,
} from './command';

type Visibility = { content: string; overlay: string };

function overlayOf(content: HTMLElement): HTMLElement {
  const overlay = content.parentElement?.querySelector<HTMLElement>('[data-slot="dialog-overlay"]');
  if (overlay == null) throw new Error('the dialog content has no sibling overlay');
  return overlay;
}

function recordVisibilityAtCapture(content: HTMLElement): { seen: Visibility | null } {
  const record: { seen: Visibility | null } = { seen: null };
  vi.stubGlobal('okDesktop', {
    bugReport: {
      captureScreenshot: async () => {
        record.seen = {
          content: getComputedStyle(content).visibility,
          overlay: getComputedStyle(overlayOf(content)).visibility,
        };
        return null;
      },
    },
  });
  return record;
}

function renderLauncherDialog(): HTMLElement {
  renderWithI18n(
    <CommandDialog open title="Palette" contentAttributes={{ 'data-bug-report-launcher': '' }}>
      <p>palette body</p>
    </CommandDialog>,
  );
  return screen.getByRole('dialog', { name: 'Palette' });
}

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await vi.waitFor(() =>
    expect(document.documentElement.hasAttribute('data-bug-report-capturing')).toBe(false),
  );
});

describe('CommandDialog marked as a bug-report launcher', () => {
  test('a report started from inside it leaves the dialog and its backdrop out of the shot', async () => {
    const content = renderLauncherDialog();
    const record = recordVisibilityAtCapture(content);

    await captureBugReport({ launcherBorne: true });

    expect(record.seen).toEqual({ content: 'hidden', overlay: 'hidden' });
  });

  test('the report shortcut photographs the open dialog and its backdrop', async () => {
    const content = renderLauncherDialog();
    const record = recordVisibilityAtCapture(content);

    await captureBugReport({ launcherBorne: false });

    expect(record.seen).toEqual({ content: 'visible', overlay: 'visible' });
  });
});

function deepActiveElement(): Element | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

function treeRow(path: string): HTMLButtonElement {
  const row = document.createElement('button');
  row.setAttribute('role', 'treeitem');
  row.setAttribute('data-item-path', path);
  row.textContent = path;
  return row;
}

function showHiddenRows(host: HTMLElement | null): void {
  const root = host?.shadowRoot;
  if (!root) return;
  const [first] = root.querySelectorAll('button');
  if (first === undefined) return;
  first.setAttribute('data-item-path', '.editorconfig');
  first.textContent = '.editorconfig';
  root.append(treeRow('visible.ts'));
}

function PaletteBesideShadowRow({
  commandRerendersTree = false,
}: {
  commandRerendersTree?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (host === null || host.shadowRoot !== null) return;
    host.attachShadow({ mode: 'open' }).append(treeRow('visible.ts'));
  }, []);
  useEffect(() => {
    const openOnShortcut = (event: KeyboardEvent) => {
      if (event.key === 'k' && event.ctrlKey) setOpen(true);
    };
    document.addEventListener('keydown', openOnShortcut);
    return () => document.removeEventListener('keydown', openOnShortcut);
  }, []);
  return (
    <>
      <Button>Search</Button>
      <div ref={hostRef} data-testid="tree-host" />
      <CommandDialog open={open} onOpenChange={setOpen} title="Palette">
        <CommandInput placeholder="Type a command" />
        <CommandList>
          <CommandItem
            onSelect={() => {
              if (commandRerendersTree) showHiddenRows(hostRef.current);
              setOpen(false);
            }}
          >
            Show hidden files
          </CommandItem>
        </CommandList>
      </CommandDialog>
    </>
  );
}

function shadowRow(path = 'visible.ts'): HTMLElement {
  const rows = screen.getByTestId('tree-host').shadowRoot?.querySelectorAll('button') ?? [];
  const row = [...rows].find((candidate) => candidate.getAttribute('data-item-path') === path);
  if (row === undefined) throw new Error(`no shadow row shows ${path}`);
  return row;
}

async function openPalette(): Promise<void> {
  await userEvent.keyboard('{Control>}k{/Control}');
  await vi.waitFor(() => expect(screen.getByRole('dialog', { name: 'Palette' })).toBeTruthy());
}

async function paletteClosed(): Promise<void> {
  await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Palette' })).toBeNull());
}

function holdClosingDialogs(): () => void {
  const style = document.createElement('style');
  style.textContent = `
    @keyframes held-dialog-exit { to { opacity: 0; } }
    [data-slot="dialog-content"][data-closed] { animation: held-dialog-exit 1s paused; }
  `;
  document.head.append(style);
  onTestFinished(() => style.remove());
  return () => style.remove();
}

describe('CommandDialog returns focus to where the keyboard was', () => {
  test('a row inside a shadow root gets focus back after Escape', async () => {
    renderWithI18n(<PaletteBesideShadowRow />);
    const row = shadowRow();
    row.focus();
    expect(deepActiveElement()).toBe(row);

    await openPalette();
    await userEvent.keyboard('{Escape}');
    await paletteClosed();

    await vi.waitFor(() => expect(deepActiveElement()).toBe(row));
  });

  test('a row inside a shadow root gets focus back after a command runs', async () => {
    renderWithI18n(<PaletteBesideShadowRow />);
    const row = shadowRow();
    row.focus();

    await openPalette();
    await userEvent.keyboard('hidden{Enter}');
    await paletteClosed();

    await vi.waitFor(() => expect(deepActiveElement()).toBe(row));
  });

  test('a command that redraws the tree returns focus to the same row, not the recycled element', async () => {
    renderWithI18n(<PaletteBesideShadowRow commandRerendersTree />);
    shadowRow().focus();

    await openPalette();
    await userEvent.keyboard('hidden{Enter}');
    await paletteClosed();

    await vi.waitFor(() => expect(deepActiveElement()).toBe(shadowRow('visible.ts')));
    expect(deepActiveElement()?.getAttribute('data-item-path')).toBe('visible.ts');
  });

  test('a palette reopened while it is still closing gives focus back to where the keyboard was', async () => {
    renderWithI18n(<PaletteBesideShadowRow />);
    const search = screen.getByRole('button', { name: 'Search' });
    search.focus();
    await openPalette();
    const palette = screen.getByRole('dialog', { name: 'Palette' });
    const releaseExit = holdClosingDialogs();

    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(palette).toHaveAttribute('data-closed'));
    await userEvent.keyboard('{Control>}k{/Control}');
    await vi.waitFor(() => expect(palette).toHaveAttribute('data-open'));
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByPlaceholderText('Type a command')),
    );
    releaseExit();
    await userEvent.keyboard('{Escape}');
    await paletteClosed();

    await vi.waitFor(() => expect(document.activeElement).toBe(search));
  });

  test('Back still closes a palette reopened during its exit', async () => {
    const requests = recordCloseWatchers();
    renderWithI18n(<PaletteBesideShadowRow />);
    await openPalette();
    const palette = screen.getByRole('dialog', { name: 'Palette' });
    const releaseExit = holdClosingDialogs();
    await requests.sendBackGesture();
    await vi.waitFor(() => expect(palette).toHaveAttribute('data-closed'));
    expect(requests.liveWatchers()).toBe(0);
    await openPalette();
    await vi.waitFor(() => expect(palette).toHaveAttribute('data-open'));
    await vi.waitFor(() => expect(requests.liveWatchers()).toBe(1));
    releaseExit();
    await requests.sendBackGesture();
    await paletteClosed();
  });

  test('an ordinary button still gets focus back', async () => {
    renderWithI18n(<PaletteBesideShadowRow />);
    const search = screen.getByRole('button', { name: 'Search' });
    search.focus();

    await openPalette();
    await userEvent.keyboard('{Escape}');
    await paletteClosed();

    await vi.waitFor(() => expect(document.activeElement).toBe(search));
  });
});

describe('the highlighted command row', () => {
  withAppStylesheet();

  for (const theme of THEME_CASES) {
    test(`keeps its label readable and above its secondary text in ${theme.id} ${theme.kind}`, async () => {
      applyTheme(theme);
      renderWithI18n(
        <Command>
          <CommandList>
            <CommandItem value="open-plan">
              <span>
                Open <span className="font-semibold text-foreground">plan</span>
              </span>
              <span className="text-muted-foreground">notes/plan.md</span>
              <CommandShortcut>Ctrl O</CommandShortcut>
            </CommandItem>
          </CommandList>
        </Command>,
      );
      await vi.waitFor(() =>
        expect(
          screen.getByText('Ctrl O').closest<HTMLElement>('[data-slot="command-item"]')?.dataset
            .selected,
        ).toBe('true'),
      );
      const ratios = (texts: string[]) =>
        texts.map((text) => {
          const { ratio } = textMeasurement(screen.getByText(text));
          expect(ratio, `${theme.id} ${theme.kind} ${text}`).toBeGreaterThanOrEqual(4.5);
          return ratio;
        });
      const label = ratios(['Open', 'plan']);
      const secondary = ratios(['notes/plan.md', 'Ctrl O']);
      expect(
        Math.min(...label),
        `${theme.id} ${theme.kind} label against its secondary text`,
      ).toBeGreaterThanOrEqual(Math.max(...secondary));
    });
  }
});

describe('CommandDialog runtime contracts', () => {
  withAppStylesheet();

  test('exports the full Command API surface', async () => {
    const mod = await import('./command');
    for (const name of [
      'Command',
      'CommandDialog',
      'CommandEmpty',
      'CommandGroup',
      'CommandInput',
      'CommandItem',
      'CommandList',
      'CommandSeparator',
      'CommandShortcut',
    ] as const) {
      expect(typeof mod[name]).toBe('function');
    }
  });

  test('top-anchors the dialog content at runtime', async () => {
    const content = renderLauncherDialog();
    await Promise.allSettled(content.getAnimations().map((animation) => animation.finished));
    expect(content.getBoundingClientRect().top).toBeCloseTo(innerHeight * 0.12, 0);
    const style = getComputedStyle(content);
    expect(style.overflow).toBe('hidden');
    expect(style.padding).toBe('0px');
  });

  test('the dialog and command avoid a second scale transition and placement state', () => {
    const content = renderLauncherDialog();
    const command = content.querySelector('[data-slot="command"]');
    if (!command) throw new Error('missing command');
    for (const surface of [content, command]) {
      expect(getComputedStyle(surface).transitionProperty).not.toContain('scale');
      expect(surface.hasAttribute('data-placement')).toBe(false);
    }
  });

  function renderTwoItemCommand(vimBindings?: boolean) {
    renderWithI18n(
      <Command {...(vimBindings === undefined ? {} : { vimBindings })}>
        <CommandInput placeholder="Search" />
        <CommandList>
          <CommandItem value="alpha">alpha</CommandItem>
          <CommandItem value="beta">beta</CommandItem>
        </CommandList>
      </Command>,
    );
    const input = screen.getByRole('combobox');
    input.focus();
    return userEvent.keyboard('{ArrowDown}');
  }

  const selectedValue = () =>
    document.querySelector('[data-slot="command-item"][data-selected="true"]')?.textContent;
  const selectedItemId = () =>
    document.querySelector('[data-slot="command-item"][data-selected="true"]')?.id;

  test('cmdk moves the selection on Ctrl+P when vim bindings are left at their default', async () => {
    await renderTwoItemCommand();
    expect(selectedValue()).toBe('beta');

    await userEvent.keyboard('{Control>}p{/Control}');

    expect(selectedValue()).toBe('alpha');
  });

  test('opting out of vim bindings leaves the selection untouched on Ctrl+P', async () => {
    await renderTwoItemCommand(false);
    expect(selectedValue()).toBe('beta');

    await userEvent.keyboard('{Control>}p{/Control}');

    expect(selectedValue()).toBe('beta');
  });

  function renderDeferredFilterCommand(rows: readonly string[], onRun: (row: string) => void) {
    function DeferredFilterCommand() {
      const [query, setQuery] = useState('');
      const deferredQuery = useDeferredValue(query).toLowerCase();
      return (
        <Command shouldFilter={false}>
          <CommandInput value={query} onValueChange={setQuery} placeholder="Search" />
          <CommandList>
            <CommandGroup heading="Commands">
              {rows
                .filter((row) => row.toLowerCase().includes(deferredQuery))
                .map((row) => (
                  <CommandItem key={row} value={row} onSelect={() => onRun(row)}>
                    {row}
                  </CommandItem>
                ))}
            </CommandGroup>
          </CommandList>
        </Command>
      );
    }
    renderWithI18n(<DeferredFilterCommand />);
    return screen.getByRole('combobox');
  }

  test('a query that hides the selected row and its neighbours selects the first remaining row, and Enter runs it', async () => {
    const onRun = vi.fn();
    const input = renderDeferredFilterCommand(
      ['New file', 'New folder', 'Report a bug', 'Settings', 'Report history'],
      onRun,
    );
    expect(selectedValue()).toBe('New file');

    await act(async () => {
      fireEvent.change(input, { target: { value: 'report' } });
    });

    expect(selectedValue()).toBe('Report a bug');
    expect(input.getAttribute('aria-activedescendant')).toBe(selectedItemId());
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRun).toHaveBeenCalledExactlyOnceWith('Report a bug');
  });

  test('a query that moves a better row above the surviving selection selects the new top row, and Enter runs it', async () => {
    const onRun = vi.fn();
    const rows = [
      { label: 'Open graph', keywords: 'show' },
      { label: 'Show hidden files', keywords: '' },
    ];
    function RankedCommand() {
      const [query, setQuery] = useState('');
      const deferredQuery = useDeferredValue(query).toLowerCase();
      const ranked = rows
        .filter((row) => `${row.label} ${row.keywords}`.toLowerCase().includes(deferredQuery))
        .map((row) => ({ row, rank: row.label.toLowerCase().includes(deferredQuery) ? 0 : 1 }))
        .sort((a, b) => a.rank - b.rank);
      const listRef = useRef<HTMLDivElement>(null);
      useSelectFirstItemOn(listRef, deferredQuery);
      return (
        <Command shouldFilter={false}>
          <CommandInput value={query} onValueChange={setQuery} placeholder="Search" />
          <CommandList ref={listRef}>
            {ranked.map(({ row }) => (
              <CommandItem key={row.label} value={row.label} onSelect={() => onRun(row.label)}>
                {row.label}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      );
    }
    renderWithI18n(<RankedCommand />);
    const input = screen.getByRole('combobox');
    expect(selectedValue()).toBe('Open graph');

    await act(async () => {
      fireEvent.change(input, { target: { value: 'show' } });
    });

    expect(selectedValue()).toBe('Show hidden files');
    expect(input.getAttribute('aria-activedescendant')).toBe(selectedItemId());
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRun).toHaveBeenCalledExactlyOnceWith('Show hidden files');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedValue()).toBe('Open graph');
  });

  test('removing rows around a selected row that survives leaves the selection where it was', async () => {
    function RowList({ rows }: { rows: readonly string[] }) {
      return (
        <Command shouldFilter={false}>
          <CommandInput placeholder="Search" />
          <CommandList>
            {rows.map((row) => (
              <CommandItem key={row} value={row}>
                {row}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      );
    }
    const { rerender } = renderWithI18n(<RowList rows={['alpha', 'beta', 'gamma', 'delta']} />);
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedValue()).toBe('beta');

    await act(async () => {
      rerender(<RowList rows={['alpha', 'beta']} />);
    });

    expect(selectedValue()).toBe('beta');
    expect(input.getAttribute('aria-activedescendant')).toBe(selectedItemId());
  });
});
