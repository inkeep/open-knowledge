import { I18nProvider } from '@lingui/react';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { i18n } from '@/lib/i18n';
import type { WorkspaceAccess } from '@/settings/sections/billing-view';
import {
  AFTER_EMPTY_FRAME,
  arrivalOf,
  EMPTY_FRAMES_PAST_LIVE_REGION_HOLD,
  emptyFramesOf,
  type LiveRegionEvent,
  recordLiveRegions,
  textOf,
} from '@/test-utils/live-region-frames.test-helper';
import type { ShellWorkspace } from './shell-lists';
import { WorkspaceAccessNotice } from './WorkspaceAccessNotice';

const DATES = { readOnlyAt: '2027-01-31T12:00:00.000Z' };
const READ_ONLY: WorkspaceAccess = { state: 'read_only', ...DATES };
const FULL: WorkspaceAccess = { state: 'full', readOnlyAt: null };

const OWNER: ShellWorkspace = {
  workspaceId: 'wsp_acme',
  name: 'Acme',
  alias: 'acme',
  kind: 'team',
  createdAt: '2026-01-01T00:00:00.000Z',
  sharesName: false,
  canManageBilling: true,
  canUpdate: true,
};
const MEMBER: ShellWorkspace = { ...OWNER, canManageBilling: false, canUpdate: false };

afterEach(cleanup);

async function mount(initial: ShellWorkspace) {
  let workspace = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  function Shown() {
    return <WorkspaceAccessNotice workspace={useSyncExternalStore(subscribe, () => workspace)} />;
  }
  const router = createRouter({
    routeTree: createRootRoute({ component: Shown }),
    history: createMemoryHistory({ initialEntries: ['/acme'] }),
  });
  render(
    <I18nProvider i18n={i18n}>
      <RouterProvider router={router} />
    </I18nProvider>,
  );
  await router.load();
  return (next: ShellWorkspace) =>
    act(() => {
      workspace = next;
      for (const listener of listeners) listener();
    });
}

async function regionLeftEmpty(events: () => readonly LiveRegionEvent[]) {
  const region = await screen.findByRole('status');
  await waitFor(() =>
    expect(emptyFramesOf(events(), region)).toBeGreaterThanOrEqual(
      EMPTY_FRAMES_PAST_LIVE_REGION_HOLD,
    ),
  );
  return region;
}

const OWNER_NOTICE =
  'This workspace is read-only until it has a subscription. Add a card in Billing to edit.';

describe('the read-only notice on workspace Home', () => {
  test('tells an owner a read-only workspace needs a subscription and links to Billing', async () => {
    await mount({ ...OWNER, access: READ_ONLY });

    const notice = await screen.findByRole('status');
    await waitFor(() => expect(notice.textContent).toContain(OWNER_NOTICE));
    expect(screen.getByRole('link', { name: 'Open Billing' }).getAttribute('href')).toBe(
      '/acme/~/settings/billing',
    );
  });

  test('tells a member a read-only workspace waits on an owner', async () => {
    await mount({ ...MEMBER, access: READ_ONLY });

    const notice = await screen.findByRole('status');
    await waitFor(() =>
      expect(notice.textContent).toContain(
        'This workspace is read-only until a workspace owner subscribes.',
      ),
    );
    expect(screen.queryByRole('link', { name: 'Open Billing' })).toBeNull();
  });

  test('keeps an empty status region for a workspace with full access', async () => {
    const events = recordLiveRegions();
    await mount({ ...OWNER, access: FULL });
    expect((await regionLeftEmpty(events)).textContent).toBe('');
  });

  test('keeps the status region empty while a team is on its trial, though the workspace already says when it would become read-only', async () => {
    const events = recordLiveRegions();
    await mount({
      ...OWNER,
      access: { state: 'full', readOnlyAt: DATES.readOnlyAt },
    });
    expect((await regionLeftEmpty(events)).textContent).toBe('');
  });

  test('shows no status region while the workspace access is not known yet', async () => {
    await mount(OWNER);
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('puts the notice into the status region that was already on the page when the workspace turns read-only', async () => {
    const events = recordLiveRegions();
    const show = await mount({ ...OWNER, access: { state: 'full', readOnlyAt: DATES.readOnlyAt } });
    const region = await regionLeftEmpty(events);

    await show({ ...OWNER, access: READ_ONLY });

    await waitFor(() => expect(region.textContent).toContain(OWNER_NOTICE));
    expect(screen.getByRole('status')).toBe(region);
    expect(arrivalOf(events(), region, textOf(region))).toBe(AFTER_EMPTY_FRAME);
  });

  test('holds the status region empty for a frame before the notice when the workspace is read-only from the start', async () => {
    const events = recordLiveRegions();
    await mount({ ...OWNER, access: READ_ONLY });
    const region = await screen.findByRole('status');

    await waitFor(() => expect(region.textContent).toContain(OWNER_NOTICE));
    expect(arrivalOf(events(), region, textOf(region))).toBe(AFTER_EMPTY_FRAME);
  });
});
