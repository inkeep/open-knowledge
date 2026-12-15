import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { TooltipProvider } from '@/components/ui/tooltip';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AddPropertiesButton } from './AddPropertiesButton';

afterEach(() => {
  act(() => setBrainOpenState(BRAIN_OPEN));
  cleanup();
});

describe.each([
  [
    'while the project finishes opening',
    { phase: 'checking', done: 1, total: 10 },
    'Finishing opening. You can edit in a few seconds.',
  ],
  [
    'after the project failed to finish opening',
    {
      phase: 'failed',
      failures: [{ file: 'handbook/notes.md', mismatch: 'stored-copy' }],
      failureCount: 1,
    },
    "This brain couldn't finish opening, so editing is off.",
  ],
] as const satisfies ReadonlyArray<readonly [string, BrainOpenState, string]>)(
  'Add properties %s',
  (_name, state, reason) => {
    test('the toolbar button is held with the reason, then adds at the open', async () => {
      act(() => setBrainOpenState(state));
      const onAddProperty = vi.fn();
      renderWithI18n(
        <TooltipProvider>
          <AddPropertiesButton onAddProperty={onAddProperty} />
        </TooltipProvider>,
      );
      const button = screen.getByRole('button', { name: 'Add properties' });
      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(button).toHaveAccessibleDescription(reason);
      await userEvent.click(button, { force: true });
      expect(onAddProperty).not.toHaveBeenCalled();

      act(() => setBrainOpenState(BRAIN_OPEN));
      await waitFor(() => expect(button.getAttribute('aria-disabled')).toBeNull());
      await userEvent.click(button);
      expect(onAddProperty).toHaveBeenCalledOnce();
    });

    test('the overflow menu item is held with the reason shown in the menu, and the menu stays open', async () => {
      act(() => setBrainOpenState(state));
      const onAddProperty = vi.fn();
      renderWithI18n(
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button>More</Button>} />
          <DropdownMenuContent>
            <AddPropertiesButton menu onAddProperty={onAddProperty} />
          </DropdownMenuContent>
        </DropdownMenu>,
      );
      await userEvent.click(screen.getByRole('button', { name: 'More' }));
      const item = await screen.findByRole('menuitem', { name: 'Add properties' });
      expect(item.getAttribute('aria-disabled')).toBe('true');
      expect(item).toHaveAccessibleDescription(reason);
      expect(item.textContent).toContain(reason);
      await userEvent.click(item, { force: true });
      expect(onAddProperty).not.toHaveBeenCalled();
      expect(screen.getByRole('menuitem', { name: 'Add properties' })).toBe(item);

      act(() => setBrainOpenState(BRAIN_OPEN));
      await waitFor(() => expect(item.getAttribute('aria-disabled')).toBeNull());
      await userEvent.click(item);
      expect(onAddProperty).toHaveBeenCalledOnce();
    });
  },
);
