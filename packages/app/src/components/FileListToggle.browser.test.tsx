import { cleanup, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { SidebarProvider } from '@/components/ui/base-sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { FileListToggle } from './FileListToggle';

withAppStylesheet();

function ToggleHarness({ initiallyOpen }: { initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <SidebarProvider open={open} onOpenChange={setOpen}>
      <TooltipProvider>
        <FileListToggle />
      </TooltipProvider>
    </SidebarProvider>
  );
}

function toggleButton() {
  return screen.getByRole('button', { name: /^(Hide|Show) Files/ });
}

function dragRegion(element: Element) {
  return getComputedStyle(element).getPropertyValue('-webkit-app-region');
}

describe('FileListToggle', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test('its tooltip says what the next press does and shows the shortcut as a keycap', async () => {
    const shortcut = formatShortcutLabel('toggle-files-sidebar');

    for (const [initiallyOpen, action] of [
      [true, 'Hide'],
      [false, 'Show'],
    ] as const) {
      await commands.parkPointerOutsideViewport();
      const view = renderWithI18n(<ToggleHarness initiallyOpen={initiallyOpen} />);

      await userEvent.hover(toggleButton());
      const tooltip = await screen.findByRole('tooltip', { name: `${action} Files ${shortcut}` });
      expect(tooltip.querySelector('[data-slot="kbd"]')?.textContent).toBe(
        formatShortcut('toggle-files-sidebar'),
      );
      view.unmount();
    }
  });

  test('its tooltip opens below the toggle, clear of the window buttons above it', async () => {
    renderWithI18n(
      <div style={{ paddingTop: 160 }}>
        <ToggleHarness initiallyOpen />
      </div>,
    );

    const button = toggleButton();
    await userEvent.hover(button);
    const tooltip = await screen.findByRole('tooltip');
    await expect
      .poll(() => tooltip.getBoundingClientRect().top)
      .toBeGreaterThanOrEqual(button.getBoundingClientRect().bottom);
  });

  test('pressing it closes the file list and pressing it again reopens it', async () => {
    renderWithI18n(<ToggleHarness initiallyOpen />);

    const button = toggleButton();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    await userEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
  });

  test('on Electron the space around the toggle drags the window while the toggle itself opts out', () => {
    vi.stubGlobal('okDesktop', {});
    renderWithI18n(<ToggleHarness initiallyOpen />);

    const button = toggleButton();
    const zone = button.closest('[data-file-list-toggle]');
    if (zone === null) throw new Error('The toggle sits outside the toolbar region');
    expect(zone.getAttribute('data-electron-drag')).toBe('');
    expect(dragRegion(zone)).toBe('drag');
    expect(dragRegion(button)).toBe('no-drag');
  });

  test('on the web the toggle carries no window-drag treatment', () => {
    renderWithI18n(<ToggleHarness initiallyOpen />);

    const button = toggleButton();
    const zone = button.closest('[data-file-list-toggle]');
    if (zone === null) throw new Error('The toggle sits outside the toolbar region');
    expect(zone.hasAttribute('data-electron-drag')).toBe(false);
    expect(dragRegion(zone)).toBe('none');
    expect(dragRegion(button)).toBe('none');
  });

  test('a divider separates the toggle from whatever follows it', () => {
    const { container } = renderWithI18n(<ToggleHarness initiallyOpen />);

    const divider = container.querySelector('[data-slot="separator"]');
    if (divider === null) throw new Error('No divider rendered beside the file toggle');
    expect(divider.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(divider.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      toggleButton().getBoundingClientRect().right,
    );
  });
});
