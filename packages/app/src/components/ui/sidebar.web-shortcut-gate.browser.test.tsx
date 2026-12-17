import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { localItem } from '@/lib/browser-storage/web-storage';
import { SIDEBAR_PINS_KEY } from '@/lib/sidebar-pin-store';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FileSidebarProvider } from '../FileSidebarProvider';
import { useSidebar } from './base-sidebar';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './dialog';

function StateProbe() {
  const { state } = useSidebar();
  return <span data-testid="sidebar-state">{state}</span>;
}

function pressSidebarShortcut() {
  return userEvent.keyboard('{Alt>}{Meta>}s{/Meta}{/Alt}');
}

const pins = localItem(SIDEBAR_PINS_KEY, { per: 'app', because: 'Sidebar layout preferences' });

describe('FileSidebarProvider web-mode ⌥⌘S shortcut — Electron gate', () => {
  beforeEach(async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    onTestFinished(() => page.viewport(viewport.width, viewport.height));
    onTestFinished(() => {
      pins.remove();
      vi.unstubAllGlobals();
    });
    pins.remove();
    vi.stubGlobal('okDesktop', undefined);
    await page.viewport(1400, 800);
  });

  test('web host (no window.okDesktop): ⌥⌘S toggles the sidebar', async () => {
    render(
      <FileSidebarProvider>
        <StateProbe />
      </FileSidebarProvider>,
    );
    expect(screen.getByTestId('sidebar-state').textContent).toBe('expanded');

    await pressSidebarShortcut();

    await expect.element(page.getByTestId('sidebar-state')).toHaveTextContent('collapsed');
  });

  test('Electron host (window.okDesktop set): ⌥⌘S does NOT toggle (native menu owns it)', async () => {
    vi.stubGlobal('okDesktop', {});
    render(
      <FileSidebarProvider>
        <StateProbe />
      </FileSidebarProvider>,
    );
    expect(screen.getByTestId('sidebar-state').textContent).toBe('expanded');

    await pressSidebarShortcut();

    expect(screen.getByTestId('sidebar-state').textContent).toBe('expanded');
  });

  test('web host: ⌥⌘S does NOT toggle while an overlay owns the keyboard', async () => {
    render(
      <FileSidebarProvider>
        <StateProbe />
        <Dialog open>
          <DialogContent>
            <DialogTitle>Command palette</DialogTitle>
            <DialogDescription>Search files and commands</DialogDescription>
            <input aria-label="Search" />
          </DialogContent>
        </Dialog>
      </FileSidebarProvider>,
    );
    await page.getByRole('textbox', { name: 'Search' }).click();
    await expect.element(page.getByRole('textbox', { name: 'Search' })).toHaveFocus();
    expect(screen.getByTestId('sidebar-state').textContent).toBe('expanded');

    await pressSidebarShortcut();

    expect(screen.getByTestId('sidebar-state').textContent).toBe('expanded');
  });

  test('web host (Win/Linux modifier): Ctrl+Alt+S also toggles the sidebar', async () => {
    render(
      <FileSidebarProvider>
        <StateProbe />
      </FileSidebarProvider>,
    );
    expect(screen.getByTestId('sidebar-state').textContent).toBe('expanded');

    await userEvent.keyboard('{Control>}{Alt>}s{/Alt}{/Control}');

    await expect.element(page.getByTestId('sidebar-state')).toHaveTextContent('collapsed');
  });
});
