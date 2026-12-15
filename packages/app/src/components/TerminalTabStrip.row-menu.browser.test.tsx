import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ContextMenuItem } from '@/components/ui/base-context-menu';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type TerminalTabDescriptor, TerminalTabStrip } from './TerminalTabStrip';
import { TooltipProvider } from './ui/base-tooltip';

afterEach(cleanup);

const SESSIONS: readonly TerminalTabDescriptor[] = [
  { id: 's1', label: 'Terminal 1' },
  { id: 's2', label: 'Terminal 2' },
  { id: 's3', label: 'Terminal 3' },
];

function renderStrip() {
  const onPlacementChange = vi.fn((_placement: 'bottom' | 'right') => {});
  renderWithI18n(
    <TooltipProvider>
      <TerminalTabStrip
        sessions={SESSIONS}
        activeSessionId="s1"
        onSelect={() => {}}
        onClose={() => {}}
        onRename={() => {}}
        sessionKind="terminal"
        edge="bottom"
        onPlacementChange={onPlacementChange}
      />
    </TooltipProvider>,
  );
  return { onPlacementChange };
}

function StripWithMovingControl() {
  const [atStart, setAtStart] = useState(false);
  const controlRef = useRef<HTMLButtonElement>(null);
  const control = (
    <button ref={controlRef} type="button" aria-label="Moving control">
      M
    </button>
  );
  return (
    <TooltipProvider>
      <TerminalTabStrip
        sessions={SESSIONS}
        activeSessionId="s1"
        onSelect={() => {}}
        onClose={() => {}}
        sessionKind="agent"
        leadingControls={atStart ? control : null}
        trailingControls={atStart ? null : control}
        rowMenu={
          <ContextMenuItem onClick={() => setAtStart((current) => !current)}>
            Move the control
          </ContextMenuItem>
        }
        rowMenuFocusFallback={controlRef}
      />
    </TooltipProvider>
  );
}

describe('TerminalTabStrip', () => {
  test('Shift+F10 opens the placement menu from a focused Terminal tab and preserves operable focus', async () => {
    const { onPlacementChange } = renderStrip();
    const focusedTab = screen.getByRole('tab', { name: 'Terminal 1' });
    act(() => focusedTab.focus());

    await userEvent.keyboard('{Shift>}{F10}{/Shift}');

    const placementAction = await screen.findByRole('menuitem', {
      name: 'Move to right panel',
    });
    await waitFor(() => expect(placementAction).toBe(document.activeElement));

    await userEvent.keyboard('{Enter}');

    expect(onPlacementChange).toHaveBeenCalledWith('right');
    await waitFor(() => expect(focusedTab).toBe(document.activeElement));
  });

  test('the platform context-menu key opens placement and Escape restores the focused Terminal tab', async () => {
    const { onPlacementChange } = renderStrip();
    const focusedTab = screen.getByRole('tab', { name: 'Terminal 2' });
    act(() => focusedTab.focus());

    await userEvent.keyboard('{ContextMenu}');

    const placementAction = await screen.findByRole('menuitem', { name: 'Move to right panel' });
    await waitFor(() => expect(placementAction).toBe(document.activeElement));

    await userEvent.keyboard('{Escape}');

    expect(onPlacementChange).not.toHaveBeenCalled();
    await waitFor(() => expect(focusedTab).toBe(document.activeElement));
  });

  test('when a row menu action chosen from the keyboard moves the control that opened the menu, focus lands on that control in its new place', async () => {
    renderWithI18n(<StripWithMovingControl />);
    const control = screen.getByRole('button', { name: 'Moving control' });
    act(() => control.focus());

    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    const moveItem = await screen.findByRole('menuitem', { name: 'Move the control' });
    await waitFor(() => expect(moveItem).toBe(document.activeElement));
    await userEvent.keyboard('{Enter}');

    await waitFor(() => {
      const moved = screen.getByRole('button', { name: 'Moving control' });
      expect(moved).not.toBe(control);
      expect(document.activeElement).toBe(moved);
    });
  });
});
