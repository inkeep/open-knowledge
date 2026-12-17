import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { TimelineContent } from '@/components/TimelinePanel';
import {
  createRollbackHarness,
  type RollbackHarness,
  restoreRefusal,
} from '@/components/timeline-fixtures.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import { resetHistoryRestoresForTests } from '@/lib/history-restore';
import { closeTimelineDiff } from '@/lib/timeline-diff-store';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

let rollback: RollbackHarness;

function renderTimeline() {
  renderWithI18n(
    <TooltipProvider>
      <div className="h-[32rem]">
        <TimelineContent documentPath="notes.md" onScreen />
      </div>
    </TooltipProvider>,
  );
}

async function restoreButtons() {
  return waitFor(() => {
    const buttons = screen.getAllByTestId('timeline-entry-restore');
    expect(buttons).toHaveLength(2);
    return buttons;
  });
}

beforeEach(() => {
  rollback = createRollbackHarness();
  vi.stubGlobal('fetch', rollback.answer);
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  resetHistoryRestoresForTests();
  cleanup();
  queryClient.clear();
  closeTimelineDiff();
  rollback.resolve(new Response(null, { status: 499 }));
  vi.unstubAllGlobals();
});

describe('page Timeline restore keyboard focus', () => {
  test('a pending confirmation retains focus, ignores repeated activation, and permits retry after refusal', async () => {
    renderTimeline();
    const [, restore] = await restoreButtons();
    await userEvent.click(restore);
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByTestId('timeline-entry-restore-confirm');
    confirm.focus();

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(1));
    expect(document.activeElement).toBe(confirm);
    await userEvent.keyboard('{Enter} ');
    expect(rollback.requests()).toBe(1);

    rollback.resolve(restoreRefusal('document-not-open'));
    await waitFor(() => expect(confirm.querySelector('[role="status"]')).toBeNull());
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(document.activeElement).toBe(confirm);

    rollback.rearm();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(2));
    rollback.resolve(Response.json({ success: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(restore));
  });

  test('a pending latest-version restore retains focus and cannot be submitted twice', async () => {
    renderTimeline();
    const [restore] = await restoreButtons();
    restore.focus();

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(restore);
    await userEvent.keyboard('{Enter} ');
    expect(rollback.requests()).toBe(1);

    rollback.resolve(Response.json({ success: true }));
    await waitFor(() => expect(restore.querySelector('[role="status"]')).toBeNull());
    expect(document.activeElement).toBe(restore);
  });

  test('a restore from one row keeps focus there when it closes a diff open on another row', async () => {
    renderTimeline();
    const [restore] = await restoreButtons();
    const otherRow = screen.getAllByTestId('timeline-entry-open')[1];
    await userEvent.click(otherRow);
    expect(otherRow.getAttribute('aria-pressed')).toBe('true');
    restore.focus();

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(rollback.requests()).toBe(1));
    rollback.resolve(Response.json({ success: true }));

    await waitFor(() => expect(otherRow.getAttribute('aria-pressed')).toBe('false'));
    await waitFor(() => expect(restore.querySelector('[role="status"]')).toBeNull());
    expect(document.activeElement).toBe(restore);
  });

  test('clicking the pending row Restore again cannot open its diff or submit another restore', async () => {
    renderTimeline();
    const [restore] = await restoreButtons();
    const row = page.getByTestId('timeline-entry-open').first();
    expect(row.element().getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(restore);
    await waitFor(() => expect(rollback.requests()).toBe(1));
    await page.getByTestId('timeline-entry-restore').first().click({ force: true });

    expect(rollback.requests()).toBe(1);
    expect(row.element().getAttribute('aria-pressed')).toBe('false');
    expect(document.activeElement).toBe(restore);
    rollback.resolve(Response.json({ success: true }));
    await waitFor(() => expect(restore.querySelector('[role="status"]')).toBeNull());
    await row.click();
    expect(row.element().getAttribute('aria-pressed')).toBe('true');
  });

  for (const theme of ['light', 'dark']) {
    test(`the pending row Restore has no hover or press response in ${theme} mode`, async () => {
      const originalClasses = document.documentElement.className;
      onTestFinished(() => {
        document.documentElement.className = originalClasses;
      });
      document.documentElement.classList.toggle('dark', theme === 'dark');
      renderTimeline();
      const [restore, enabled] = await restoreButtons();
      const presentation = async (control: HTMLElement) => {
        await Promise.all(control.getAnimations().map((animation) => animation.finished));
        const style = getComputedStyle(control);
        const rect = control.getBoundingClientRect();
        return { background: style.backgroundColor, color: style.color, x: rect.x, y: rect.y };
      };
      const pressPresentation = async (control: HTMLElement) => {
        const rect = control.getBoundingClientRect();
        const frame = window.frameElement?.getBoundingClientRect();
        const point = {
          x: rect.x + rect.width / 2 + (frame?.x ?? 0),
          y: rect.y + rect.height / 2 + (frame?.y ?? 0),
          button: 'left' as const,
          clickCount: 1,
        };
        await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
        try {
          expect(control.matches(':active')).toBe(true);
          return await presentation(control);
        } finally {
          await cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
        }
      };
      await page.getByTestId('timeline-entry-open').first().hover();
      document.documentElement.classList.toggle('dark', theme !== 'dark');
      const oppositeTheme = await presentation(enabled);
      document.documentElement.classList.toggle('dark', theme === 'dark');
      const enabledIdle = await presentation(enabled);
      expect(enabledIdle.color).not.toBe(oppositeTheme.color);

      await page.getByTestId('timeline-entry-restore').nth(1).hover();
      expect(enabled.matches(':hover')).toBe(true);
      const enabledHovered = await presentation(enabled);
      expect(enabledHovered.background).not.toBe(enabledIdle.background);
      expect(enabledHovered.color).not.toBe(enabledIdle.color);
      const enabledPressed = await pressPresentation(enabled);
      expect({ x: enabledPressed.x, y: enabledPressed.y }).not.toEqual({
        x: enabledHovered.x,
        y: enabledHovered.y,
      });
      await screen.findByRole('dialog');
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      restore.focus();
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(rollback.requests()).toBe(1));
      await page.getByTestId('timeline-entry-open').nth(1).hover();
      const idle = await presentation(restore);

      await page.getByTestId('timeline-entry-restore').first().hover();
      expect(restore.matches(':hover')).toBe(true);
      const hovered = await presentation(restore);
      const pressed = await pressPresentation(restore);

      expect({ hovered, pressed }).toEqual({ hovered: idle, pressed: idle });
      expect(rollback.requests()).toBe(1);
      expect(
        page.getByTestId('timeline-entry-open').first().element().getAttribute('aria-pressed'),
      ).toBe('false');
    });
  }

  test('an unreadable-version refusal closes the dialog and focuses the surviving row', async () => {
    renderTimeline();
    const [, restore] = await restoreButtons();
    const row = screen.getByRole('button', { name: /Bea/ });
    await userEvent.click(restore);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByTestId('timeline-entry-restore-confirm'));
    await waitFor(() => expect(rollback.requests()).toBe(1));

    rollback.resolve(restoreRefusal('version-unreadable'));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(restore.isConnected).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(row));
  });
});
