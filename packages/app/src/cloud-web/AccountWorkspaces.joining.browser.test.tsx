import { onlineManager } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  cleanUpJoinTestPage,
  holdAccept,
  joinNorthwindFromTheInbox,
  openAcmeWithAnInvitation,
  sizeJoinTestPage,
} from './workspace-join.test-helper';

beforeEach(sizeJoinTestPage);

afterEach(cleanUpJoinTestPage);

type Shell = Awaited<ReturnType<typeof openAcmeWithAnInvitation>>;

async function showYourWorkspaces({ router, shownAt }: Shell): Promise<HTMLElement> {
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByTestId('inbox-popover')).toBeNull());
  await router.navigate({ to: '/~/account/workspaces' });
  await shownAt('/~/account/workspaces');
  return await waitFor(() => {
    const list = document.querySelector<HTMLElement>('fieldset[aria-label="Your workspaces"]');
    if (list === null) throw new Error('Your workspaces is not shown');
    within(list).getByRole('group', { name: 'Acme' });
    return list;
  });
}

function northwindRows(list: HTMLElement) {
  const rows = [...list.querySelectorAll<HTMLElement>('fieldset[aria-labelledby]')].filter(
    (row) =>
      document.getElementById(row.getAttribute('aria-labelledby') ?? '')?.textContent ===
      'Northwind',
  );
  return {
    joining: rows.filter((row) => row.dataset.testid === 'joining-workspace-row'),
    listed: rows.filter((row) => row.dataset.testid !== 'joining-workspace-row'),
    all: rows,
  };
}

function expectJoiningRow(list: HTMLElement) {
  const { joining, listed } = northwindRows(list);
  expect(listed).toEqual([]);
  expect(joining).toHaveLength(1);
  const [row] = joining;
  if (row === undefined) throw new Error('No joining row');
  expect(row.textContent).toContain('Joining');
  expect(within(row).queryAllByRole('button')).toEqual([]);
  expect(within(row).queryAllByRole('link')).toEqual([]);
  expect(row.closest('a')).toBeNull();
  expect(row.querySelectorAll('[tabindex]:not([tabindex="-1"])')).toHaveLength(0);
}

function recordNorthwindRowCounts(list: HTMLElement) {
  const counts: number[] = [];
  const read = () => {
    if (list.isConnected) counts.push(northwindRows(list).all.length);
  };
  read();
  const observer = new MutationObserver(read);
  observer.observe(document.body, { subtree: true, childList: true, attributes: true });
  onTestFinished(() => observer.disconnect());
  return {
    counts,
    stop: () => {
      read();
      observer.disconnect();
    },
  };
}

test('Your workspaces in account settings shows a workspace being joined as a row with no actions, then the listed workspace in its place with no gap once the list is read again', async () => {
  const shell = await openAcmeWithAnInvitation();
  const accept = holdAccept(shell.fake);
  await joinNorthwindFromTheInbox();
  await accept.reached;

  const list = await showYourWorkspaces(shell);

  await waitFor(() => expectJoiningRow(list));
  const reread = shell.fake.hold('workspaces.list', { phase: 'request' });
  onTestFinished(() => reread.release());
  const recorded = recordNorthwindRowCounts(list);
  accept.release();
  await reread.reached;
  expectJoiningRow(list);
  reread.release();
  await waitFor(() => expect(northwindRows(list).listed).toHaveLength(1));
  recorded.stop();

  expect(northwindRows(list).joining).toEqual([]);
  expect(recorded.counts.filter((count) => count !== 1)).toEqual([]);
});

test('a refused Join takes the joining row away from Your workspaces', async () => {
  const shell = await openAcmeWithAnInvitation();
  const accept = holdAccept(shell.fake);
  shell.fake.failNext('me.invitations.accept', {
    status: 409,
    data: { reason: 'seat_payment_failed', retryable: false },
  });
  await joinNorthwindFromTheInbox();
  await accept.reached;
  const list = await showYourWorkspaces(shell);
  await waitFor(() => expectJoiningRow(list));

  accept.release();

  await waitFor(() => expect(northwindRows(list).all).toEqual([]));
  within(list).getByRole('group', { name: 'Acme' });
});

test('a Join whose answer never arrives keeps its row in Your workspaces until the workspace list is read again', async () => {
  const shell = await openAcmeWithAnInvitation();
  const accept = holdAccept(shell.fake);
  shell.fake.failNext('me.invitations.accept', { answer: 'none', applied: true });
  await joinNorthwindFromTheInbox();
  await accept.reached;
  const list = await showYourWorkspaces(shell);
  await waitFor(() => expectJoiningRow(list));
  const reread = shell.fake.hold('workspaces.list', { phase: 'request' });
  onTestFinished(() => reread.release());

  accept.release();

  await reread.reached;
  expectJoiningRow(list);
  reread.release();
  await waitFor(() => expect(northwindRows(list).listed).toHaveLength(1));
  expect(northwindRows(list).joining).toEqual([]);
});

test('a Join sent while offline adds no row to Your workspaces', async () => {
  const shell = await openAcmeWithAnInvitation();
  onTestFinished(() => onlineManager.setOnline(true));
  const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => connection.mockRestore());
  onlineManager.setOnline(false);
  const accept = holdAccept(shell.fake, 'request');
  shell.fake.failNext('me.invitations.accept', { answer: 'none', applied: false });
  await joinNorthwindFromTheInbox();
  await accept.reached;
  const list = await showYourWorkspaces(shell);
  const recorded = recordNorthwindRowCounts(list);

  accept.release();

  await screen.findByText('You appear to be offline. Check your connection and try again.');
  recorded.stop();
  expect(recorded.counts.filter((count) => count !== 0)).toEqual([]);
});

test('a workspace that already shares a file with you shows only its joining row while the Join is out, with no Leave', async () => {
  const shell = await openAcmeWithAnInvitation({ sharesAFile: true });
  const list = await showYourWorkspaces(shell);
  await waitFor(() => expect(northwindRows(list).all).toHaveLength(1));
  expect(within(list).getByRole('button', { name: 'Leave Northwind' })).toBeTruthy();
  await shell.router.navigate({ to: '/acme' });
  await shell.shownAt('/acme');
  const accept = holdAccept(shell.fake);
  await joinNorthwindFromTheInbox();
  await accept.reached;

  const joiningList = await showYourWorkspaces(shell);

  await waitFor(() => expectJoiningRow(joiningList));
  expect(northwindRows(joiningList).all).toHaveLength(1);
  expect(within(joiningList).queryByRole('button', { name: 'Leave Northwind' })).toBeNull();
});
