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

async function openSwitcherOverTheInbox(): Promise<HTMLElement> {
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByTestId('inbox-popover')).toBeNull());
  await userEvent.click(
    await screen.findByRole('button', { name: /^Workspace: Acme\. .*Switch workspace$/ }),
  );
  return await waitFor(() => {
    const switcher = document.querySelector<HTMLElement>('[aria-label="Switch workspace"]');
    if (switcher === null) throw new Error('The switcher is not open');
    within(switcher).getByRole('menuitem', { name: /Acme/ });
    return switcher;
  });
}

function northwindEntries(switcher: HTMLElement) {
  const entries = within(switcher)
    .queryAllByRole('menuitem')
    .filter((option) => option.textContent?.includes('Northwind'));
  return {
    joining: entries.filter((entry) => entry.dataset.testid === 'switcher-joining-workspace'),
    listed: entries.filter((entry) => entry.tagName === 'A'),
    all: entries,
  };
}

function expectJoiningEntry(switcher: HTMLElement) {
  const { joining, listed, all } = northwindEntries(switcher);
  expect(listed).toEqual([]);
  expect(all).toHaveLength(1);
  const [entry] = joining;
  expect(entry?.textContent).toContain('Joining');
  expect(entry?.getAttribute('aria-disabled')).toBe('true');
  expect(entry?.closest('a')).toBeNull();
  expect(entry?.querySelector('a')).toBeNull();
}

function recordNorthwindEntryCounts(switcher: HTMLElement) {
  const counts: number[] = [];
  const read = () => {
    if (switcher.isConnected) counts.push(northwindEntries(switcher).all.length);
  };
  read();
  const observer = new MutationObserver(read);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  onTestFinished(() => observer.disconnect());
  return {
    counts,
    stop: () => {
      read();
      observer.disconnect();
    },
  };
}

test('Join shows the workspace in the switcher at once, as a joining entry that is not a link, while the answer is out', async () => {
  const { fake, shownAt } = await openAcmeWithAnInvitation();
  const accept = holdAccept(fake);

  await joinNorthwindFromTheInbox();
  await accept.reached;
  const switcher = await openSwitcherOverTheInbox();

  expectJoiningEntry(switcher);
  accept.release();
  await screen.findByRole('dialog', { name: 'You accepted the invitation to Northwind.' });
  await shownAt('/northwind');
});

test('an Inbox opened again while a Join is out shows that invitation as joining until the join reports, not as one to join again', async () => {
  const { fake, shownAt } = await openAcmeWithAnInvitation();
  const accept = holdAccept(fake);
  await joinNorthwindFromTheInbox();
  await accept.reached;
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByTestId('inbox-popover')).toBeNull());

  await userEvent.click(await screen.findByTestId('notification-bell'));
  const joining = await within(await screen.findByTestId('inbox-popover')).findByRole('button', {
    name: 'Joining Northwind',
  });
  expect(joining.getAttribute('aria-disabled')).toBe('true');
  const offeredAgain: boolean[] = [];
  const recordOffer = () => {
    const inbox = screen.queryByTestId('inbox-popover');
    if (inbox !== null)
      offeredAgain.push(within(inbox).queryByRole('button', { name: 'Join Northwind' }) !== null);
  };
  recordOffer();
  const observer = new MutationObserver(recordOffer);
  observer.observe(document.body, { subtree: true, childList: true, attributes: true });
  onTestFinished(() => observer.disconnect());
  const reread = fake.hold('workspaces.list', { phase: 'request' });
  onTestFinished(() => reread.release());

  accept.release();
  await reread.reached;
  reread.release();
  await screen.findByRole('dialog', { name: 'You accepted the invitation to Northwind.' });
  recordOffer();
  observer.disconnect();

  expect(offeredAgain[0]).toBe(false);
  expect(offeredAgain.filter(Boolean)).toEqual([]);
  await shownAt('/northwind');
});

test('a confirmed Join keeps the joining entry until the workspace list is read again, then shows the listed workspace in its place with no gap', async () => {
  const { fake, shownAt } = await openAcmeWithAnInvitation();
  const accept = holdAccept(fake);
  await joinNorthwindFromTheInbox();
  await accept.reached;
  const switcher = await openSwitcherOverTheInbox();
  expectJoiningEntry(switcher);
  const reread = fake.hold('workspaces.list', { phase: 'request' });
  onTestFinished(() => reread.release());
  const recorded = recordNorthwindEntryCounts(switcher);

  accept.release();
  await reread.reached;
  expectJoiningEntry(switcher);

  reread.release();
  await waitFor(() => expect(northwindEntries(switcher).listed).toHaveLength(1));
  recorded.stop();

  expect(northwindEntries(switcher).joining).toEqual([]);
  expect(recorded.counts.length).toBeGreaterThan(1);
  expect(recorded.counts.filter((count) => count !== 1)).toEqual([]);
  await shownAt('/northwind');
});

test('a refused Join takes the joining entry away, names why, and keeps the invitation offered', async () => {
  const { fake } = await openAcmeWithAnInvitation();
  const accept = holdAccept(fake);
  fake.failNext('me.invitations.accept', {
    status: 409,
    data: { reason: 'seat_payment_failed', retryable: false },
  });
  await joinNorthwindFromTheInbox();
  await accept.reached;
  const switcher = await openSwitcherOverTheInbox();
  expectJoiningEntry(switcher);

  accept.release();

  await screen.findByText(
    (_, element) =>
      element?.textContent ===
      "The payment for your seat in Northwind didn't go through. We've let the owners know. Try again later.",
    { selector: '[data-slot="notice-title"]' },
  );
  await waitFor(() => {
    within(switcher).getByRole('menuitem', { name: /Acme/ });
    expect(northwindEntries(switcher).all).toEqual([]);
  });
  await userEvent.keyboard('{Escape}');
  await userEvent.click(await screen.findByTestId('notification-bell'));
  const inbox = await screen.findByTestId('inbox-popover');
  expect(await within(inbox).findByRole('button', { name: 'Join Northwind' })).toBeTruthy();
});

test('a Join whose answer never arrives stays joining until the workspace list is read again, which decides it', async () => {
  const { fake } = await openAcmeWithAnInvitation();
  const accept = holdAccept(fake);
  fake.failNext('me.invitations.accept', { answer: 'none', applied: true });
  await joinNorthwindFromTheInbox();
  await accept.reached;
  const switcher = await openSwitcherOverTheInbox();
  expectJoiningEntry(switcher);
  const reread = fake.hold('workspaces.list', { phase: 'request' });
  onTestFinished(() => reread.release());

  accept.release();

  await screen.findByText(
    (_, element) =>
      element?.textContent ===
      'OpenKnowledge did not confirm whether you joined Northwind. Joining again is safe.',
    { selector: '[data-slot="notice-title"]' },
  );
  await reread.reached;
  expectJoiningEntry(switcher);
  reread.release();
  await waitFor(() => expect(northwindEntries(switcher).listed).toHaveLength(1));
  expect(northwindEntries(switcher).joining).toEqual([]);
});

test('a Join sent while offline shows no joining entry', async () => {
  const { fake } = await openAcmeWithAnInvitation();
  onTestFinished(() => onlineManager.setOnline(true));
  const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => connection.mockRestore());
  onlineManager.setOnline(false);
  const accept = holdAccept(fake, 'request');
  fake.failNext('me.invitations.accept', { answer: 'none', applied: false });
  await joinNorthwindFromTheInbox();
  await accept.reached;
  const switcher = await openSwitcherOverTheInbox();
  within(switcher).getByRole('menuitem', { name: /Acme/ });
  const recorded = recordNorthwindEntryCounts(switcher);

  accept.release();

  await screen.findByText('You appear to be offline. Check your connection and try again.');
  recorded.stop();
  expect(recorded.counts.filter((count) => count !== 0)).toEqual([]);
});

function joinOrCreateText(switcher: HTMLElement): string {
  const [entry] = within(switcher)
    .queryAllByRole('menuitem')
    .filter((option) => /create workspace/i.test(option.textContent ?? ''));
  if (entry === undefined) throw new Error('The switcher has no Join or create entry');
  return entry.textContent ?? '';
}

function recordJoinOrCreateTexts(switcher: HTMLElement) {
  const texts: string[] = [];
  const read = () => {
    if (switcher.isConnected) texts.push(joinOrCreateText(switcher));
  };
  read();
  const observer = new MutationObserver(read);
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return {
    texts,
    stop: () => {
      read();
      observer.disconnect();
    },
  };
}

test('the Join or create entry leaves out an invitation whose Join is out, and offers it again when the Join is refused', async () => {
  const { fake } = await openAcmeWithAnInvitation();
  await userEvent.click(
    await screen.findByRole('button', {
      name: 'Workspace: Acme. Workspaces are available to join. Switch workspace',
    }),
  );
  const before = await waitFor(() => {
    const switcher = document.querySelector<HTMLElement>('[aria-label="Switch workspace"]');
    if (switcher === null) throw new Error('The switcher is not open');
    expect(joinOrCreateText(switcher)).toContain('1 available');
    return switcher;
  });
  expect(joinOrCreateText(before)).toContain('Join or create workspace');
  await userEvent.keyboard('{Escape}');
  const accept = holdAccept(fake);
  fake.failNext('me.invitations.accept', {
    status: 409,
    data: { reason: 'seat_payment_failed', retryable: false },
  });

  await joinNorthwindFromTheInbox();
  await accept.reached;
  const switcher = await openSwitcherOverTheInbox();

  await waitFor(() => expect(joinOrCreateText(switcher)).not.toContain('available'));
  expect(joinOrCreateText(switcher)).toContain('Join or create workspace');
  accept.release();
  await waitFor(() => expect(joinOrCreateText(switcher)).toContain('1 available'));
  expect(joinOrCreateText(switcher)).toContain('Join or create workspace');
});

test('a confirmed Join never counts the invitation again in the Join or create entry, through the reads that follow it', async () => {
  const { fake, shownAt } = await openAcmeWithAnInvitation();
  const accept = holdAccept(fake);
  await joinNorthwindFromTheInbox();
  await accept.reached;
  const switcher = await openSwitcherOverTheInbox();
  await waitFor(() => expect(joinOrCreateText(switcher)).not.toContain('available'));
  const reread = fake.hold('workspaces.list', { phase: 'request' });
  onTestFinished(() => reread.release());
  const recorded = recordJoinOrCreateTexts(switcher);

  accept.release();
  await reread.reached;
  reread.release();
  await waitFor(() => expect(northwindEntries(switcher).listed).toHaveLength(1));
  recorded.stop();

  expect(recorded.texts.length).toBeGreaterThan(1);
  expect(recorded.texts.filter((text) => text.includes('available'))).toEqual([]);
  await shownAt('/northwind');
});

test('a Join whose answer never arrives keeps its invitation out of the Join or create count until the workspace list decides it', async () => {
  const { fake } = await openAcmeWithAnInvitation();
  const accept = holdAccept(fake);
  fake.failNext('me.invitations.accept', { answer: 'none', applied: false });
  await joinNorthwindFromTheInbox();
  await accept.reached;
  const switcher = await openSwitcherOverTheInbox();
  const reread = fake.hold('workspaces.list', { phase: 'request' });
  onTestFinished(() => reread.release());

  accept.release();

  await screen.findByText(
    (_, element) =>
      element?.textContent ===
      'OpenKnowledge did not confirm whether you joined Northwind. Joining again is safe.',
    { selector: '[data-slot="notice-title"]' },
  );
  await reread.reached;
  expect(joinOrCreateText(switcher)).not.toContain('available');
  reread.release();
  await waitFor(() => expect(joinOrCreateText(switcher)).toContain('1 available'));
  expect(northwindEntries(switcher).all).toEqual([]);
});
