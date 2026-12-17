import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT, type SettingsApiOptions } from '@/lib/data/settings-api.test-helper';
import { notificationKeys } from '@/notifications/notification-queries';
import { unreadNotifications } from '@/notifications/notifications-api.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };

afterEach(() => {
  try {
    cleanupCloudWeb();
  } finally {
    localStorage.clear();
    sessionStorage.clear();
  }
});

function openWorkspaceHome(options: SettingsApiOptions = {}) {
  return renderCloudWebAt('/acme', { workspaces: [ACME, DOCS], ...options });
}

async function openSwitcher() {
  await userEvent.click(
    await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' }),
  );
  await screen.findByRole('menuitem', { name: /Docs/ });
}

test('keeps personal and team workspaces usable beside an unfamiliar workspace', async () => {
  const { shownAt } = renderCloudWebAt(
    '/acme',
    { workspaces: [ACME, { ...DOCS, kind: 'personal' }] },
    undefined,
    (fake) => {
      fake.replaceEveryAnswer('workspaces.list', {
        items: [
          ...fake.workspaces,
          { id: 'ws_lab', kind: 'enterprise', name: 'Design lab', alias: 'lab' },
        ],
        nextCursor: null,
      });
    },
  );

  await openSwitcher();
  const lab = screen.getByRole('menuitem', { name: /Design lab/ });
  expect(lab).toHaveAttribute('aria-disabled', 'true');
  expect(within(lab).getByText('Reload the page to open this workspace.')).toBeVisible();
  expect(screen.getByRole('menuitem', { name: /Acme/ })).toBeVisible();
  await userEvent.click(screen.getByRole('menuitem', { name: /Docs/ }));
  await shownAt('/docs');
});

test('marks other workspaces unread on the closed switcher from the unread total less this workspace, and the open list asks each other workspace for its count', async () => {
  const { notifications } = openWorkspaceHome();
  notifications.items = [
    ...unreadNotifications(1, { workspaceId: ACME.workspaceId }),
    ...unreadNotifications(2, { workspaceId: DOCS.workspaceId }),
  ];

  const closed = await screen.findByRole('button', {
    name: 'Workspace: Acme. Other workspaces have unread notifications. Switch workspace',
  });
  expect(new Set(notifications.countRequests.map((request) => request.workspaceId))).toEqual(
    new Set([null, ACME.workspaceId]),
  );

  await userEvent.click(closed);
  const docs = await screen.findByRole('menuitem', { name: /Docs/ });
  await waitFor(() => expect(docs.textContent).toContain('Unread notifications'));
  expect(notifications.countRequests.map((request) => request.workspaceId)).toContain(
    DOCS.workspaceId,
  );
  expect(screen.getByRole('menuitem', { name: /Acme/ }).textContent).not.toContain(
    'Unread notifications',
  );
});

test('opening the switcher with a fresh empty inbox makes no additional count requests', async () => {
  const { notifications } = openWorkspaceHome();
  const keys = notificationKeys(SETTINGS_API_ACCOUNT.id);
  await waitFor(() =>
    expect(queryClient.getQueryData(keys.unreadCounts(ACME.workspaceId))).toEqual({
      total: 0,
      workspace: 0,
    }),
  );
  const requestsBeforeOpen = notifications.countRequests.length;

  await openSwitcher();

  await waitFor(() =>
    expect(queryClient.getQueryState(keys.unreadCount(DOCS.workspaceId))).toMatchObject({
      data: 0,
      fetchStatus: 'idle',
    }),
  );
  expect(notifications.countRequests).toHaveLength(requestsBeforeOpen);
});

test('an arrival in this workspace never marks other workspaces unread, even when the unread total answers before this workspace count', async () => {
  const { notifications } = openWorkspaceHome();
  const unmarked = 'Workspace: Acme. Switch workspace';
  const trigger = await screen.findByRole('button', { name: unmarked });
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const shown: (string | null)[] = [];
  const watcher = new MutationObserver(() => shown.push(trigger.getAttribute('aria-label')));
  watcher.observe(trigger, { attributes: true, attributeFilter: ['aria-label'] });
  onTestFinished(() => watcher.disconnect());
  const acmeCount = Promise.withResolvers<void>();
  onTestFinished(() => acmeCount.resolve());
  notifications.holdCount = () =>
    notifications.countRequests.at(-1)?.workspaceId === ACME.workspaceId
      ? acmeCount.promise
      : Promise.resolve();
  notifications.items = unreadNotifications(1, { workspaceId: ACME.workspaceId });
  const askedBefore = notifications.countRequests.length;
  const answeredBefore = notifications.countAnswers.length;
  const refreshed = (requests: readonly { readonly workspaceId: string | null }[]) =>
    requests.map((request) => request.workspaceId);

  act(() => {
    void queryClient.invalidateQueries({
      queryKey: notificationKeys(SETTINGS_API_ACCOUNT.id).all,
    });
  });
  await waitFor(() =>
    expect(refreshed(notifications.countAnswers.slice(answeredBefore))).toContain(null),
  );
  expect(refreshed(notifications.countRequests.slice(askedBefore))).toContain(ACME.workspaceId);
  expect(refreshed(notifications.countAnswers.slice(answeredBefore))).not.toContain(
    ACME.workspaceId,
  );
  await act(() => new Promise<void>((observersNotified) => setTimeout(observersNotified, 0)));
  acmeCount.resolve();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));

  expect(refreshed(notifications.countAnswers.slice(answeredBefore))).toContain(ACME.workspaceId);
  expect(shown.filter((name) => name?.includes('Other workspaces have unread'))).toEqual([]);
  expect(trigger.getAttribute('aria-label')).toBe(unmarked);
});

test("marking this workspace read keeps other workspaces' unread on the closed switcher while the read is on its way, even when a count the switcher list cached for this workspace is older", async () => {
  const { notifications } = openWorkspaceHome();
  const keys = notificationKeys(SETTINGS_API_ACCOUNT.id);
  notifications.items = unreadNotifications(5, { workspaceId: ACME.workspaceId });
  const unmarked = 'Workspace: Acme. Switch workspace';
  const marked = 'Workspace: Acme. Other workspaces have unread notifications. Switch workspace';
  const trigger = await screen.findByRole('button', { name: unmarked });
  const bell = await screen.findByTestId('notification-bell');
  await waitFor(() => expect(bell.getAttribute('aria-label')).toBe('Inbox (5 unread)'));
  await userEvent.click(bell);
  const markAll = await screen.findByRole('button', { name: 'Mark all as read' });
  act(() => {
    queryClient.setQueryData(keys.unreadCount(ACME.workspaceId), 5);
  });

  notifications.items = [
    ...unreadNotifications(1, { workspaceId: ACME.workspaceId }),
    ...unreadNotifications(4, { workspaceId: DOCS.workspaceId }),
  ];
  await act(() =>
    queryClient.refetchQueries({ queryKey: keys.unreadCounts(ACME.workspaceId), exact: true }),
  );
  await waitFor(() => expect(trigger.getAttribute('aria-label')).toBe(marked));
  expect(bell.getAttribute('aria-label')).toBe('Inbox (1 unread)');
  const markReadHeld = Promise.withResolvers<void>();
  onTestFinished(() => markReadHeld.resolve());
  notifications.holdMarkRead = () => markReadHeld.promise;

  await userEvent.click(markAll);

  await waitFor(() => expect(bell.getAttribute('aria-label')).toBe('Inbox'));
  await waitFor(() =>
    expect(notifications.markReadBodies).toEqual([
      { kind: 'workspace', workspaceId: ACME.workspaceId },
    ]),
  );
  expect(trigger.getAttribute('aria-label')).toBe(marked);
});

test('on the address of a workspace you are not in, marks the closed switcher when you have unread notifications anywhere', async () => {
  const { notifications } = renderCloudWebAt('/elsewhere', { workspaces: [ACME, DOCS] });
  notifications.items = unreadNotifications(2, { workspaceId: DOCS.workspaceId });

  await screen.findByRole('button', {
    name: 'Choose a workspace. Other workspaces have unread notifications',
  });
  expect(notifications.countRequests.map((request) => request.workspaceId)).toEqual([null]);
});

test('leaves the closed switcher unmarked when every unread notification is in this workspace', async () => {
  const { notifications } = openWorkspaceHome();
  notifications.items = unreadNotifications(3, { workspaceId: ACME.workspaceId });
  const keys = notificationKeys(SETTINGS_API_ACCOUNT.id);

  await waitFor(() =>
    expect(queryClient.getQueryData(keys.unreadCounts(ACME.workspaceId))).toEqual({
      total: 3,
      workspace: 3,
    }),
  );

  expect(
    screen.getByRole('button', { name: 'Workspace: Acme. Switch workspace' }).textContent,
  ).toContain('Acme');
  await openSwitcher();
  const docs = screen.getByRole('menuitem', { name: /Docs/ });
  await waitFor(() => expect(queryClient.getQueryData(keys.unreadCount(DOCS.workspaceId))).toBe(0));
  expect(docs.textContent).not.toContain('Unread notifications');
});
