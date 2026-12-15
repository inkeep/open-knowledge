import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, waitFor } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { createShellRouter } from '@/cloud-web/router';
import { LeaveRequestDialog } from '@/components/LeaveRequestDialog';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import { toast } from '@/lib/toast';
import {
  installNotificationsApi,
  type NotificationSpec,
  notification,
  threadIdFor,
} from '@/notifications/notifications-api.test-helper';
import type { NotificationItem } from '@/notifications/notifications-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { readSignedInAccount, shellQueries } from './shell-data';

export const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
export const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
export const ROADMAP = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c61',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};
export const LAUNCH = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c62',
  workspaceId: ACME.workspaceId,
  name: 'Launch',
  alias: 'launch',
};
const HANDBOOK = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c63',
  workspaceId: DOCS.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};

let installed: SettingsApiFake | undefined;

export async function closeShell(): Promise<void> {
  act(() => {
    toast.clearAll();
  });
  cleanup();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
  vi.unstubAllGlobals();
}

export function mention(
  id: string,
  overrides: Partial<Omit<NotificationSpec, 'id'>> = {},
): NotificationItem {
  return notification({
    id,
    workspaceId: ACME.workspaceId,
    brainId: ROADMAP.brainId,
    eventName: 'comment_mention',
    subject: { kind: 'comment_thread', id: threadIdFor(`thread-${id}`) },
    title: 'Q3 plan',
    ...overrides,
  });
}

export async function openShellAt(
  path: string,
  moreBrains: readonly SettingsApiBrainSeed[] = [],
  sharedFilePages: SettingsApiOptions['sharedFilePages'] = [],
  readyWhen: 'mounted' | 'notifications-loaded' = 'notifications-loaded',
) {
  const notifications = installNotificationsApi();
  const settings = installSettingsApi({
    workspaces: [ACME, DOCS],
    brains: [ROADMAP, LAUNCH, HANDBOOK, ...moreBrains],
    sharedFilePages,
  });
  installed = settings;
  const { userId: accountId } = await readSignedInAccount();
  const feed = shellQueries(accountId).newNotifications();
  const router = createShellRouter({
    clients: clients(),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
        <BaseToaster />
        <LeaveRequestDialog />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  if (readyWhen === 'notifications-loaded') {
    await waitFor(() => expect(queryClient.getQueryState(feed.queryKey)?.status).toBe('success'));
  }
  const poll = async (...items: readonly NotificationItem[]) => {
    notifications.items.push(...items);
    const before = queryClient.getQueryState(feed.queryKey);
    const readAt = before?.dataUpdatedAt ?? 0;
    await vi.waitUntil(() => Date.now() > readAt);
    await act(() => queryClient.refetchQueries({ queryKey: feed.queryKey }));
    const after = queryClient.getQueryState(feed.queryKey);
    expect(after?.dataUpdateCount).toBe((before?.dataUpdateCount ?? 0) + 1);
    expect(after?.dataUpdatedAt).toBeGreaterThan(readAt);
  };
  return { notifications, settings, router, poll };
}
