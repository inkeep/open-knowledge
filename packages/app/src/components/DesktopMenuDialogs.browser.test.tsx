import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { OkMenuAction } from '@/lib/desktop-bridge-types';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';

vi.doMock('./ReportBugDialog', async () => {
  const actual = await vi.importActual<typeof import('./ReportBugDialog')>('./ReportBugDialog');
  return {
    ...actual,
    ReportBugDialog: ({ capture }: { capture: unknown }) => {
      if (capture !== null) throw new Error('report dialog failed to render');
      return null;
    },
  };
});
vi.doMock('./FeedbackFormDialog', async () => {
  const actual =
    await vi.importActual<typeof import('./FeedbackFormDialog')>('./FeedbackFormDialog');
  return {
    ...actual,
    FeedbackFormDialog: ({ open }: { open: boolean }) =>
      open ? <div role="dialog" aria-label="Send feedback" /> : null,
  };
});

const { DesktopMenuDialogs } = await import('./DesktopMenuDialogs');

function dispatch(action: OkMenuAction): void {
  act(() => emitLocalMenuAction(action));
}

afterEach(() => {
  cleanup();
  __resetLocalMenuActionBusForTests();
  vi.restoreAllMocks();
});

test('a menu dialog that fails to render leaves the other menu dialogs working', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<DesktopMenuDialogs />);

  dispatch('report-bug');
  dispatch('send-feedback');

  expect(await screen.findByRole('dialog', { name: 'Send feedback' })).not.toBeNull();
  expect(screen.queryByRole('dialog', { name: 'Report a bug' })).toBeNull();
});
