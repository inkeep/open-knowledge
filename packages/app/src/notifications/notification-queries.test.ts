import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import { createQueryClient } from '@/lib/data/query-client';
import {
  initialWorkspaceUnreadCount,
  markNotificationsRead,
  unreadCountOptions,
  unreadCountsOptions,
} from './notification-queries';
import {
  installNotificationsApi,
  unreadNotifications,
  WORKSPACE_ID,
} from './notifications-api.test-helper';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function switcher() {
  const location = new URL('https://cloud.example');
  vi.stubGlobal('window', { location });
  vi.stubGlobal('location', location);
  const notifications = installNotificationsApi();
  const api = createPublicApiClient({
    connection: { connectionType: 'browser' },
    origin: location.origin,
    validation: 'full',
  });
  const source = { accountId: 'user_ada', connect: async () => api.me.notifications };
  const client = createQueryClient();
  const summary = unreadCountsOptions(source, WORKSPACE_ID);
  const count = (workspaceId: string) =>
    client.query({
      ...unreadCountOptions(source, workspaceId),
      ...initialWorkspaceUnreadCount(client, source.accountId, WORKSPACE_ID),
    });
  return { client, notifications, source, summary, count };
}

test('the switcher needs no other workspace counts after a fresh empty inbox', async () => {
  const { client, notifications, summary, count } = switcher();
  await expect(client.query(summary)).resolves.toEqual({ total: 0, workspace: 0 });
  const requests = notifications.countRequests.length;
  await expect(Promise.all([count('ws_docs'), count('ws_team')])).resolves.toEqual([0, 0]);
  expect(notifications.countRequests).toHaveLength(requests);
});

test.each(['invalidated', 'stale'])(
  'the switcher rechecks a workspace when the empty inbox is %s',
  async (reason) => {
    const { client, notifications, summary, count } = switcher();
    const empty = await client.query(summary);
    if (reason === 'invalidated') await client.invalidateQueries({ queryKey: summary.queryKey });
    else client.setQueryData(summary.queryKey, empty, { updatedAt: 0 });
    notifications.items = unreadNotifications(2, { workspaceId: 'ws_docs' });
    await expect(count('ws_docs')).resolves.toBe(2);
  },
);

test('marking the last notification read cannot hide a new arrival in another workspace', async () => {
  const { client, notifications, source, summary, count } = switcher();
  notifications.items = unreadNotifications(1);
  await expect(client.query(summary)).resolves.toEqual({ total: 1, workspace: 1 });
  let projectedTotal: number | undefined;
  let otherCount: number | undefined;
  notifications.holdMarkRead = async () => {
    projectedTotal = client.getQueryData(summary.queryKey)?.total;
    notifications.items.push(...unreadNotifications(1, { workspaceId: 'ws_docs' }));
    otherCount = await count('ws_docs');
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await markNotificationsRead(client, source, { workspaceId: WORKSPACE_ID });
  await vi.advanceTimersByTimeAsync(0);
  expect(projectedTotal).toBe(0);
  expect(otherCount).toBe(1);
});
