import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import {
  confirmCommentDraftNavigation,
  registerCommentDraftFlush,
} from '@/comments/comment-draft-lifecycle';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { askToLeave, currentLeaveRequests, resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { LeaveRequestDialog } from './LeaveRequestDialog';
import { SyncStatusIndicator } from './SyncStatusDot';

afterEach(resetLeaveRequestsForTests);

afterEach(() => {
  cleanup();
});

function commentThatFailsToSave(failures: number) {
  const flush = vi.fn(async () => {
    if (flush.mock.calls.length <= failures) throw new Error('quota');
  });
  onTestFinished(registerCommentDraftFlush(flush));
  return flush;
}

function renderWindow({
  withDot,
  issues = [],
}: {
  withDot: boolean;
  issues?: ComponentProps<typeof SyncStatusIndicator>['issues'];
}) {
  renderWithI18n(
    <>
      {withDot ? <SyncStatusIndicator issues={issues} brain="cloud" /> : null}
      <LeaveRequestDialog />
    </>,
  );
}

test("an unfinished comment that cannot be saved asks in the sync dot's popover with focus on Stay, and Try again saves it and goes on", async () => {
  const flush = commentThatFailsToSave(1);
  renderWindow({ withDot: true });
  const navigate = vi.fn();

  renderWithI18n(<BaseToaster />);
  await act(async () => toast.show({ title: 'Work saved', lifetime: { kind: 'until-closed' } }));
  expect(shownNotices().map(({ title }) => title)).toEqual(['Work saved']);
  const leaving = confirmCommentDraftNavigation(navigate);
  const card = await screen.findByTestId('sync-status-leave-request');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(within(card).getByRole('heading').textContent).toBe(
    "Couldn't save your unfinished comment",
  );
  expect(
    within(card)
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label') ?? button.textContent),
  ).toEqual(['Stay', 'Try again', 'Leave without it']);
  await waitFor(() =>
    expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Stay' })),
  );
  expect(
    within(screen.getByTestId('sync-status-popover')).getByRole('button', { name: 'Close' }),
  ).toBeInTheDocument();
  expect(shownNotices().map(({ title }) => title)).toEqual(['Work saved']);
  expect(navigate).not.toHaveBeenCalled();

  await userEvent.click(within(card).getByRole('button', { name: 'Try again' }));

  expect(await leaving).toBe(true);
  expect(navigate).toHaveBeenCalledOnce();
  expect(flush).toHaveBeenCalledTimes(2);
});

test("Try again on an unfinished comment that still cannot be saved asks again that it still couldn't, with focus on Stay", async () => {
  const flush = commentThatFailsToSave(Number.POSITIVE_INFINITY);
  renderWindow({ withDot: true });
  const navigate = vi.fn();

  const leaving = confirmCommentDraftNavigation(navigate);
  const card = await screen.findByTestId('sync-status-leave-request');
  await userEvent.click(within(card).getByRole('button', { name: 'Try again' }));

  const again = await screen.findByRole('dialog', {
    name: "Still couldn't save your unfinished comment",
  });
  const stillCard = within(again).getByTestId('sync-status-leave-request');
  expect(
    within(stillCard)
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label') ?? button.textContent),
  ).toEqual(['Stay', 'Try again', 'Leave without it']);
  await waitFor(() =>
    expect(document.activeElement).toBe(within(stillCard).getByRole('button', { name: 'Stay' })),
  );
  expect(flush).toHaveBeenCalledTimes(2);
  expect(navigate).not.toHaveBeenCalled();

  await userEvent.click(within(stillCard).getByRole('button', { name: 'Stay' }));

  expect(await leaving).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  expect(flush).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(screen.queryByTestId('sync-status-leave-request')).toBeNull());
});

test.each([
  ['Stay', () => userEvent.click(screen.getByRole('button', { name: 'Stay' }))],
  ['Escape', () => userEvent.keyboard('{Escape}')],
  ['a click outside the popover', () => userEvent.click(screen.getByText('Elsewhere'))],
  ['a click on the dot', () => userEvent.click(screen.getByTestId('sync-status-dot'))],
] as const)(
  "%s on the unfinished comment in the sync dot's popover stays on the page without saving again",
  async (_how, dismiss) => {
    const flush = commentThatFailsToSave(Number.POSITIVE_INFINITY);
    renderWindow({ withDot: true });
    appendButtonOutsideThePopover();
    const navigate = vi.fn();

    const leaving = confirmCommentDraftNavigation(navigate);
    const card = await screen.findByTestId('sync-status-leave-request');
    await waitFor(() =>
      expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Stay' })),
    );
    await dismiss();

    expect(await leaving).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(flush).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByTestId('sync-status-leave-request')).toBeNull());
  },
);

test.each([
  ['Stay', () => userEvent.click(screen.getByRole('button', { name: 'Stay' }))],
  ['Escape', () => userEvent.keyboard('{Escape}')],
] as const)(
  'in a window with no sync dot, %s on the unfinished comment dialog stays on the page',
  async (_how, dismiss) => {
    const flush = commentThatFailsToSave(Number.POSITIVE_INFINITY);
    renderWindow({ withDot: false });
    const navigate = vi.fn();

    const leaving = confirmCommentDraftNavigation(navigate);
    const dialog = await screen.findByRole('alertdialog', {
      name: "Couldn't save your unfinished comment",
    });
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Stay' })),
    );
    await dismiss();

    expect(await leaving).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(flush).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  },
);

test('in a window with no sync dot, an unfinished comment that cannot be saved asks in a dialog', async () => {
  commentThatFailsToSave(Number.POSITIVE_INFINITY);
  renderWindow({ withDot: false });
  const navigate = vi.fn();

  const leaving = confirmCommentDraftNavigation(navigate);
  const dialog = await screen.findByRole('alertdialog', {
    name: "Couldn't save your unfinished comment",
  });
  expect(screen.queryByTestId('sync-status-dot')).toBeNull();
  expect(
    within(dialog)
      .getAllByRole('button')
      .map((button) => button.textContent),
  ).toEqual(['Stay', 'Try again', 'Leave without it']);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Leave without it' }));

  expect(await leaving).toBe(true);
  expect(navigate).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
});

test('a second navigation while the unfinished comment asks, whose own save fails too, adds no second question and does not go on, and Leave goes on only with the first', async () => {
  commentThatFailsToSave(Number.POSITIVE_INFINITY);
  renderWindow({ withDot: true });
  const first = vi.fn();
  const second = vi.fn();

  const leavingFirst = confirmCommentDraftNavigation(first);
  const card = await screen.findByTestId('sync-status-leave-request');
  const secondSettled = vi.fn();
  void confirmCommentDraftNavigation(second).then(secondSettled);

  await waitFor(() => expect(secondSettled).toHaveBeenCalledWith(false));
  expect(screen.getAllByTestId('sync-status-leave-request')).toEqual([card]);
  await userEvent.click(within(card).getByRole('button', { name: 'Leave without it' }));

  expect(await leavingFirst).toBe(true);
  expect(first).toHaveBeenCalledOnce();
  expect(second).not.toHaveBeenCalled();
});

test('a second navigation while the unfinished comment asks, whose own save works, takes the question away as Stay and goes on instead of the first', async () => {
  commentThatFailsToSave(1);
  renderWindow({ withDot: true });
  const first = vi.fn();
  const second = vi.fn();

  const leavingFirst = confirmCommentDraftNavigation(first);
  await screen.findByTestId('sync-status-leave-request');
  const leavingSecond = confirmCommentDraftNavigation(second);

  expect(await leavingSecond).toBe(true);
  expect(second).toHaveBeenCalledOnce();
  expect(currentLeaveRequests()).toEqual([]);
  expect(await leavingFirst).toBe(false);
  expect(first).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByTestId('sync-status-leave-request')).toBeNull());
});

test('a save that fails after the brain changed asks nothing and does not navigate', async () => {
  const { promise, reject } = Promise.withResolvers<void>();
  onTestFinished(registerCommentDraftFlush(() => promise));
  renderWindow({ withDot: true });
  const navigate = vi.fn();
  const scope = getBrainScope();
  onTestFinished(() => act(() => switchBrainScope(scope)));

  const leaving = confirmCommentDraftNavigation(navigate);
  act(() => switchBrainScope({ brainPath: '/acme/another-brain' }));
  reject(new Error('quota'));

  expect(await leaving).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  expect(currentLeaveRequests()).toEqual([]);
});

function askWithSpies(title = 'Leave this page?') {
  const stay = vi.fn();
  const leave = vi.fn();
  onTestFinished(
    askToLeave({
      title,
      description: 'Something here is not finished.',
      stay: { label: 'Stay', run: stay },
      leave: { label: 'Leave anyway', destructive: true, run: leave },
    }),
  );
  return { stay, leave };
}

test.each([
  [
    'Escape after F6',
    async () => {
      renderWithI18n(<BaseToaster />);
      act(() => {
        toast.show({ title: 'Work saved', lifetime: { kind: 'until-closed' } });
      });
      const notice = await screen.findByRole('dialog', { name: 'Work saved' });
      const stay = screen.getByRole('button', { name: 'Stay' });
      expect(stay).toHaveFocus();
      await userEvent.keyboard('{F6}');
      expect(stay).toHaveFocus();
      await userEvent.keyboard('{Escape}');
      expect(notice).toBeInTheDocument();
    },
  ],
  ['a click outside the popover', () => userEvent.click(screen.getByText('Elsewhere'))],
] as const)("%s in the sync dot's popover answers Stay", async (_how, dismiss) => {
  renderWindow({ withDot: true });
  appendButtonOutsideThePopover();
  const { stay, leave } = askWithSpies();
  const card = await screen.findByTestId('sync-status-leave-request');
  await waitFor(() =>
    expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Stay' })),
  );

  await dismiss();

  await waitFor(() => expect(stay).toHaveBeenCalledOnce());
  expect(leave).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByTestId('sync-status-popover')).toBeNull());
});

function focusOnATabStop() {
  return waitFor(() => {
    const focused = document.activeElement;
    expect(focused?.matches('button, [role="group"]')).toBe(true);
    return focused;
  });
}

function appendButtonOutsideThePopover() {
  const elsewhere = document.createElement('button');
  elsewhere.textContent = 'Elsewhere';
  elsewhere.style.cssText = 'position: fixed; bottom: 0; left: 0';
  document.body.append(elsewhere);
  onTestFinished(() => elsewhere.remove());
  return elsewhere;
}

async function tabStopsOutside(popover: HTMLElement) {
  const escaped: string[] = [];
  for (const key of [
    '{Tab}',
    '{Tab}',
    '{Tab}',
    '{Shift>}{Tab}{/Shift}',
    '{Shift>}{Tab}{/Shift}',
    '{Shift>}{Tab}{/Shift}',
    '{Shift>}{Tab}{/Shift}',
  ]) {
    await userEvent.keyboard(key);
    const focused = await focusOnATabStop();
    if (!popover.contains(focused)) escaped.push(`${key} ${focused?.outerHTML.slice(0, 80)}`);
  }
  return escaped;
}

test("Tab and Shift+Tab keep the focus in the sync dot's popover while it asks", async () => {
  renderWindow({ withDot: true });
  appendButtonOutsideThePopover();
  const { stay } = askWithSpies();
  const card = await screen.findByTestId('sync-status-leave-request');
  const popover = screen.getByTestId('sync-status-popover');
  await waitFor(() =>
    expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Stay' })),
  );

  expect(await tabStopsOutside(popover)).toEqual([]);
  expect(stay).not.toHaveBeenCalled();
});

test("Tab and Shift+Tab keep the focus in the sync dot's popover when a hover opened it before the question arrived", async () => {
  renderWindow({
    withDot: true,
    issues: [{ kind: 'stuck', pages: ['roadmap'], unreadable: false }],
  });
  appendButtonOutsideThePopover();
  await userEvent.hover(screen.getByTestId('sync-status-dot'));
  const popover = await screen.findByTestId('sync-status-popover');
  const { stay } = askWithSpies();
  const card = await within(popover).findByTestId('sync-status-leave-request');
  await waitFor(() =>
    expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Stay' })),
  );

  expect(await tabStopsOutside(popover)).toEqual([]);
  expect(stay).not.toHaveBeenCalled();
});

test("Tab and Shift+Tab keep the focus in the sync dot's popover after the pointer passes over the dot while it asks", async () => {
  renderWindow({ withDot: true });
  const elsewhere = appendButtonOutsideThePopover();
  const { stay } = askWithSpies();
  const card = await screen.findByTestId('sync-status-leave-request');
  const popover = screen.getByTestId('sync-status-popover');
  await waitFor(() =>
    expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Stay' })),
  );

  await userEvent.hover(screen.getByTestId('sync-status-dot'));
  await userEvent.hover(elsewhere);
  expect(elsewhere.matches(':hover')).toBe(true);
  expect(within(popover).getByTestId('sync-status-leave-request')).toBe(card);

  expect(await tabStopsOutside(popover)).toEqual([]);
  expect(stay).not.toHaveBeenCalled();
});

test.each([
  ["the sync dot's popover", true],
  ['the dialog in a window with no sync dot', false],
] as const)('Escape in %s answers Stay to every question waiting', async (_host, withDot) => {
  renderWindow({ withDot });
  const first = askWithSpies('Leave before your writing reaches Field notes?');
  const second = askWithSpies('Stop uploads in Launch?');
  const asking = await screen.findByRole(withDot ? 'dialog' : 'alertdialog', {
    name: 'Stop uploads in Launch?',
  });
  await waitFor(() =>
    expect(document.activeElement).toBe(within(asking).getAllByRole('button', { name: 'Stay' })[0]),
  );

  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(currentLeaveRequests()).toEqual([]));
  expect([first.stay, second.stay].map((stay) => stay.mock.calls.length)).toEqual([1, 1]);
  expect(first.leave).not.toHaveBeenCalled();
  expect(second.leave).not.toHaveBeenCalled();
});

test('in a window with no sync dot, Stay answers only the newest question, and the one before it then asks', async () => {
  renderWindow({ withDot: false });
  const first = askWithSpies('Leave before your writing reaches Field notes?');
  const second = askWithSpies('Stop uploads in Launch?');
  const dialog = await screen.findByRole('alertdialog', { name: 'Stop uploads in Launch?' });

  await userEvent.click(within(dialog).getByRole('button', { name: 'Stay' }));

  expect(second.stay).toHaveBeenCalledOnce();
  expect(
    await screen.findByRole('alertdialog', {
      name: 'Leave before your writing reaches Field notes?',
    }),
  ).toBeTruthy();
  expect(first.stay).not.toHaveBeenCalled();
  expect(first.leave).not.toHaveBeenCalled();
});

test('a question waiting beside a sync issue leads the popover and names it, with the issue still listed after it', async () => {
  renderWindow({
    withDot: true,
    issues: [{ kind: 'stuck', pages: ['roadmap'], unreadable: false }],
  });
  askWithSpies();

  const popover = await screen.findByRole('dialog', { name: 'Leave this page?' });

  expect(
    within(popover)
      .getAllByRole('heading')
      .map((heading) => heading.textContent),
  ).toEqual(['Leave this page?', 'Edits not saved yet']);
});

test('a brain change while an unfinished comment asks answers it as staying, and the navigation does not happen', async () => {
  commentThatFailsToSave(Number.POSITIVE_INFINITY);
  renderWindow({ withDot: true });
  const navigate = vi.fn();
  const scope = getBrainScope();
  onTestFinished(() => act(() => switchBrainScope(scope)));

  const leaving = confirmCommentDraftNavigation(navigate);
  await screen.findByTestId('sync-status-leave-request');
  act(() => switchBrainScope({ brainPath: '/acme/another-brain' }));

  expect(await leaving).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  expect(screen.queryByTestId('sync-status-leave-request')).toBeNull();
});

test("a destructive answer in the sync dot's popover keeps the card's type style and reads as destructive", async () => {
  const stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
  onTestFinished(() => stylesheet.remove());
  renderWindow({ withDot: true });
  askWithSpies();
  const card = await screen.findByTestId('sync-status-leave-request');
  const stay = getComputedStyle(within(card).getByRole('button', { name: 'Stay' }));
  const leave = getComputedStyle(within(card).getByRole('button', { name: 'Leave anyway' }));

  expect({
    transform: leave.textTransform,
    font: leave.fontFamily,
    size: leave.fontSize,
    height: leave.height,
  }).toEqual({
    transform: stay.textTransform,
    font: stay.fontFamily,
    size: stay.fontSize,
    height: stay.height,
  });
  expect(leave.color).not.toBe(stay.color);
});

test('with two questions pending, the popover is named by the newest, focus is on its Stay, and answering it moves focus to the other', async () => {
  renderWindow({ withDot: true });
  const first = askWithSpies('Leave before your writing reaches Field notes?');
  const second = askWithSpies('Stop uploads in Launch?');
  const popover = await screen.findByRole('dialog', { name: 'Stop uploads in Launch?' });
  const cards = () => within(popover).getAllByTestId('sync-status-leave-request');
  expect(cards().map((card) => within(card).getByRole('heading').textContent)).toEqual([
    'Stop uploads in Launch?',
    'Leave before your writing reaches Field notes?',
  ]);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(cards()[0] as HTMLElement).getByRole('button', { name: 'Stay' }),
    ),
  );

  await userEvent.click(
    within(cards()[0] as HTMLElement).getByRole('button', { name: 'Leave anyway' }),
  );

  expect(second.leave).toHaveBeenCalledOnce();
  await waitFor(() => expect(cards()).toHaveLength(1));
  expect(
    screen.getByRole('dialog', { name: 'Leave before your writing reaches Field notes?' }),
  ).toBe(popover);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(cards()[0] as HTMLElement).getByRole('button', { name: 'Stay' }),
    ),
  );
  expect(first.stay).not.toHaveBeenCalled();
  expect(first.leave).not.toHaveBeenCalled();
});

test('moving the pointer onto the dot and off it leaves a pending question open and unanswered', async () => {
  renderWindow({ withDot: true });
  const { stay, leave } = askWithSpies();
  const card = await screen.findByTestId('sync-status-leave-request');
  await waitFor(() =>
    expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Stay' })),
  );

  await userEvent.hover(screen.getByTestId('sync-status-dot'));
  await userEvent.unhover(screen.getByTestId('sync-status-dot'));
  await userEvent.hover(appendButtonOutsideThePopover());
  await new Promise((resolve) => setTimeout(resolve, 500));

  expect(stay).not.toHaveBeenCalled();
  expect(leave).not.toHaveBeenCalled();
  expect(screen.getByTestId('sync-status-leave-request')).toBe(card);
});
