import { screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocPanelToggle } from './DocPanelToggle';

const shortcutLabel = formatShortcutLabel('toggle-document-panel');

function renderToggle(isPanelCollapsed = false) {
  return renderWithI18n(
    <TooltipProvider>
      <DocPanelToggle isPanelCollapsed={isPanelCollapsed} onTogglePanel={() => {}} />
    </TooltipProvider>,
  );
}

describe('DocPanelToggle', () => {
  test('renders the document-panel shortcut as a Kbd keycap', async ({ onTestFinished }) => {
    onTestFinished(() => commands.parkPointerOutsideViewport());
    renderToggle();

    await page.getByRole('button', { name: `Hide panel (${shortcutLabel})` }).hover();
    await expect
      .element(
        page
          .getByRole('tooltip', { name: `Hide panel ${shortcutLabel}` })
          .getByLabelText(shortcutLabel),
      )
      .toHaveTextContent(formatShortcut('toggle-document-panel'));
  });

  test('exposes the panel state and target for assistive tech and the focus rescue', () => {
    renderToggle(true);
    const toggle = screen.getByRole('button', { name: `Show panel (${shortcutLabel})` });

    expect(toggle.hasAttribute('data-doc-panel-toggle')).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe('doc-panel');
  });

  test('opts out of the window drag band on desktop', async ({ onTestFinished }) => {
    const stylesheet = document.createElement('style');
    stylesheet.textContent = await commands.buildAppStylesheet();
    document.head.append(stylesheet);
    onTestFinished(() => stylesheet.remove());
    vi.stubGlobal('okDesktop', { config: { mode: 'editor' } });
    onTestFinished(() => vi.unstubAllGlobals());

    renderToggle();

    const toggle = screen.getByRole('button', { name: `Hide panel (${shortcutLabel})` });
    expect(getComputedStyle(toggle).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  });
});
