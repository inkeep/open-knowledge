import { cleanup, screen } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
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
import {
  Command,
  CommandDialog,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from './command';

type Visibility = { content: string; overlay: string };

function overlayOf(content: HTMLElement): HTMLElement {
  const overlay = content.parentElement?.querySelector<HTMLElement>('[data-slot="dialog-overlay"]');
  if (overlay == null) throw new Error('the dialog content has no sibling overlay');
  return overlay;
}

function recordVisibilityAtCapture(content: HTMLElement): { seen: Visibility | null } {
  const record: { seen: Visibility | null } = { seen: null };
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    bugReport: {
      captureScreenshot: async () => {
        record.seen = {
          content: getComputedStyle(content).visibility,
          overlay: getComputedStyle(overlayOf(content)).visibility,
        };
        return null;
      },
    },
  };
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
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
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
