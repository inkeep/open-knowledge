import type {
  CloudCloseBlocked,
  CloudCloseDecision,
  CloudCloseDecisionResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { LeaveRequestDialog } from '../LeaveRequestDialog';
import { SyncStatusIndicator } from '../SyncStatusDot';
import { CloudCloseBlockedDialog } from './CloudCloseBlockedDialog';

afterEach(resetLeaveRequestsForTests);

function heldWindow({ withDot = false }: { withDot?: boolean } = {}) {
  const listeners = new Set<(event: CloudCloseBlocked) => void>();
  const log: string[] = [];
  let lastDecision: Promise<unknown> = Promise.resolve();
  let nextDecision: (() => Promise<CloudCloseDecisionResult>) | null = null;
  const cloud = {
    onCloseBlocked: (listener: (event: CloudCloseBlocked) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    decideClose: (input: { decision: CloudCloseDecision }) => {
      log.push(`decide ${input.decision}`);
      const decided = nextDecision?.() ?? Promise.resolve<CloudCloseDecisionResult>({ ok: true });
      nextDecision = null;
      lastDecision = decided;
      return decided;
    },
  };
  const view = renderWithI18n(
    <>
      {withDot ? <SyncStatusIndicator issues={[]} brain="cloud" /> : null}
      <CloudCloseBlockedDialog cloud={cloud} />
      <LeaveRequestDialog />
    </>,
  );

  const keepPage = (event: NavigateEvent) => {
    log.push(`navigate ${event.navigationType} ${event.destination.url}`);
    event.preventDefault();
  };
  window.navigation.addEventListener('navigate', keepPage);
  onTestFinished(() => window.navigation.removeEventListener('navigate', keepPage));

  return {
    log,
    view,
    listening: () => listeners.size,
    decisionSettled: () =>
      lastDecision.then(
        () => undefined,
        () => undefined,
      ),
    mainAnswersNextWith: (decision: () => Promise<CloudCloseDecisionResult>) => {
      nextDecision = decision;
    },
    pageHoldsUnload: () => {
      window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    },
    mainAsks: (blocked: CloudCloseBlocked) => {
      act(() => {
        for (const listener of listeners) listener(blocked);
      });
    },
  };
}

const elsewhere = new URL('?elsewhere', window.location.href).href;

function afterCurrentTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function leaveAnyway(held: ReturnType<typeof heldWindow>): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: 'Leave anyway' }));
  await waitFor(() => expect(held.log.some((entry) => entry.startsWith('decide '))).toBe(true));
  await held.decisionSettled();
}

test('nothing is shown until main reports a blocked unload', () => {
  const held = heldWindow();

  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(held.listening()).toBe(1);
});

test('a blocked window close asks before closing, and leaving anyway tells main to leave', async () => {
  const held = heldWindow();
  held.mainAsks({ trigger: 'close' });

  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).toContain('Close this window?');
  expect(dialog.textContent).toContain(
    "Uploads, comments, new pages or a bug report in this window aren't finished.",
  );

  await userEvent.click(screen.getByRole('button', { name: 'Leave anyway' }));

  await waitFor(() => expect(held.log).toEqual(['decide leave']));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
});

test('a blocked quit names the quit, and staying tells main to stay', async () => {
  const held = heldWindow();
  held.mainAsks({ trigger: 'quit' });
  expect(screen.getByRole('alertdialog').textContent).toContain('Quit OpenKnowledge?');

  await userEvent.click(screen.getByRole('button', { name: 'Stay' }));

  await waitFor(() => expect(held.log).toEqual(['decide stay']));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
});

test('dismissing the question with Escape stays', async () => {
  const held = heldWindow();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });
  expect(screen.getByRole('alertdialog')).toBeTruthy();

  await userEvent.keyboard('{Escape}');

  await waitFor(() => expect(held.log).toEqual(['decide stay']));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
});

test('a quit arriving while another unload is being asked about updates the question', () => {
  const held = heldWindow();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });
  held.mainAsks({ trigger: 'quit' });

  expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
  expect(screen.getByRole('alertdialog').textContent).toContain('Quit OpenKnowledge?');
  expect(held.log).toEqual([]);
});

test('unmounting stops listening for blocked unloads', () => {
  const held = heldWindow();

  held.view.unmount();

  expect(held.listening()).toBe(0);
});

test('a held link asks to leave the page, and leaving anyway follows the link once main lets it through', async () => {
  const held = heldWindow();
  window.location.assign(elsewhere);
  held.pageHoldsUnload();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });

  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).toContain('Leave this page?');
  expect(dialog.textContent).toContain(
    "Uploads, comments, new pages or a bug report in this window aren't finished.",
  );

  await userEvent.click(screen.getByRole('button', { name: 'Leave anyway' }));

  await waitFor(() =>
    expect(held.log).toEqual([
      `navigate push ${elsewhere}`,
      'decide leave',
      `navigate push ${elsewhere}`,
    ]),
  );
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
});

test('a held reload the page announced is retried as a reload', async () => {
  const held = heldWindow();
  window.location.reload();
  held.pageHoldsUnload();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });

  await userEvent.click(screen.getByRole('button', { name: 'Leave anyway' }));

  await waitFor(() =>
    expect(held.log).toEqual([
      `navigate reload ${window.location.href}`,
      'decide leave',
      `navigate reload ${window.location.href}`,
    ]),
  );
});

test('a held unload the page never announced, such as View > Reload or Back, is not retried by the page', async () => {
  const held = heldWindow();
  window.location.assign(elsewhere);
  held.pageHoldsUnload();
  window.history.replaceState(window.history.state, '', window.location.href);
  held.pageHoldsUnload();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });

  await leaveAnyway(held);

  expect(held.log).toEqual([
    `navigate push ${elsewhere}`,
    `navigate replace ${window.location.href}`,
    'decide stay',
  ]);
});

test('staying keeps the page and retries nothing', async () => {
  const held = heldWindow();
  window.location.assign(elsewhere);
  held.pageHoldsUnload();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });

  await userEvent.click(screen.getByRole('button', { name: 'Stay' }));

  await waitFor(() => expect(held.log).toEqual([`navigate push ${elsewhere}`, 'decide stay']));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
});

test('a navigation no unload followed is not replayed for a later unannounced hold', async () => {
  const held = heldWindow();
  window.location.assign(elsewhere);
  await afterCurrentTask();
  held.pageHoldsUnload();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });
  await leaveAnyway(held);

  expect(held.log).toEqual([`navigate push ${elsewhere}`, 'decide stay']);
});

test('a held form post is not replayed, and leaving it lets no later navigation through', async () => {
  const held = heldWindow();
  const form = document.createElement('form');
  form.method = 'post';
  form.action = elsewhere;
  document.body.append(form);
  onTestFinished(() => form.remove());
  const holdDuringSubmit = (event: NavigateEvent) => {
    if (event.formData !== null) held.pageHoldsUnload();
  };
  window.navigation.addEventListener('navigate', holdDuringSubmit);
  onTestFinished(() => window.navigation.removeEventListener('navigate', holdDuringSubmit));

  form.requestSubmit();
  await waitFor(() => expect(held.log).toEqual([`navigate push ${elsewhere}`]));
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });
  await leaveAnyway(held);

  expect(held.log).toEqual([`navigate push ${elsewhere}`, 'decide stay']);
});

test('the held navigation is retried only once main has answered', async () => {
  const held = heldWindow();
  const answer = Promise.withResolvers<CloudCloseDecisionResult>();
  held.mainAnswersNextWith(() => answer.promise);
  window.location.assign(elsewhere);
  held.pageHoldsUnload();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });

  await userEvent.click(screen.getByRole('button', { name: 'Leave anyway' }));
  await waitFor(() => expect(held.log).toContain('decide leave'));
  await afterCurrentTask();
  expect(held.log).toEqual([`navigate push ${elsewhere}`, 'decide leave']);

  answer.resolve({ ok: true });
  await held.decisionSettled();
  expect(held.log).toEqual([
    `navigate push ${elsewhere}`,
    'decide leave',
    `navigate push ${elsewhere}`,
  ]);
});

test('leaving anyway retries nothing when main reports nothing was blocked', async () => {
  const held = heldWindow();
  held.mainAnswersNextWith(() => Promise.resolve({ ok: false, reason: 'not-blocked' }));
  window.location.assign(elsewhere);
  held.pageHoldsUnload();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });

  await leaveAnyway(held);

  expect(held.log).toEqual([`navigate push ${elsewhere}`, 'decide leave']);
});

test('leaving anyway retries nothing, and leaves nothing unhandled, when the decision cannot reach main', async () => {
  const held = heldWindow();
  held.mainAnswersNextWith(() =>
    Promise.reject(new Error('ok:cloud:dispatch: expected close-decision')),
  );
  window.location.assign(elsewhere);
  held.pageHoldsUnload();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });

  await leaveAnyway(held);
  await afterCurrentTask();

  expect(held.log).toEqual([`navigate push ${elsewhere}`, 'decide leave']);
});

test('the question keeps its wording while it closes', async () => {
  const held = heldWindow();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });
  const dialog = screen.getByRole('alertdialog');

  await userEvent.click(screen.getByRole('button', { name: 'Stay' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

  expect(held.log).toEqual(['decide stay']);
  expect(dialog.textContent).toContain('Leave this page?');
});

test('a held navigation main replays is never retried by the page, even when the page announced one', async () => {
  const held = heldWindow();
  window.location.assign(elsewhere);
  held.pageHoldsUnload();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'main' });
  expect(screen.getByRole('alertdialog').textContent).toContain('Leave this page?');

  await leaveAnyway(held);

  expect(held.log).toEqual([`navigate push ${elsewhere}`, 'decide leave']);
});

test("in a window with the sync dot, a held link asks in the dot's popover with focus on Stay, and Leave anyway follows the link once main lets it through", async () => {
  const held = heldWindow({ withDot: true });
  window.location.assign(elsewhere);
  held.pageHoldsUnload();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });

  const card = await screen.findByTestId('sync-status-leave-request');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(within(card).getByRole('heading').textContent).toBe('Leave this page?');
  expect(card.textContent).toContain(
    "Uploads, comments, new pages or a bug report in this window aren't finished.",
  );
  await waitFor(() =>
    expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Stay' })),
  );

  await userEvent.click(within(card).getByRole('button', { name: 'Leave anyway' }));

  await waitFor(() =>
    expect(held.log).toEqual([
      `navigate push ${elsewhere}`,
      'decide leave',
      `navigate push ${elsewhere}`,
    ]),
  );
  await waitFor(() => expect(screen.queryByTestId('sync-status-leave-request')).toBeNull());
});

test("in a window with the sync dot, Stay in the dot's popover tells main to stay", async () => {
  const held = heldWindow({ withDot: true });
  held.mainAsks({ trigger: 'navigate', replayedBy: 'main' });

  const card = await screen.findByTestId('sync-status-leave-request');
  await userEvent.click(within(card).getByRole('button', { name: 'Stay' }));

  await waitFor(() => expect(held.log).toEqual(['decide stay']));
});

test('in a window with the sync dot, a blocked window close still asks in a dialog', () => {
  const held = heldWindow({ withDot: true });
  held.mainAsks({ trigger: 'close' });

  expect(screen.getByRole('alertdialog').textContent).toContain('Close this window?');
  expect(screen.queryByTestId('sync-status-leave-request')).toBeNull();
});

test('in a window without the sync dot, a held link asks through the leave question, not the close dialog', async () => {
  const held = heldWindow();
  held.mainAsks({ trigger: 'navigate', replayedBy: 'page' });

  const dialog = await screen.findByRole('alertdialog', { name: 'Leave this page?' });
  expect(screen.getByTestId('leave-request-dialog')).toBe(dialog);
  expect(screen.queryByTestId('cloud-close-blocked')).toBeNull();
  await userEvent.click(within(dialog).getByRole('button', { name: 'Stay' }));
  await waitFor(() => expect(held.log).toEqual(['decide stay']));
});
