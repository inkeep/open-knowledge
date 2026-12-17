import { onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import {
  readLastWorkspace,
  rememberLastOpenBrain,
  rememberLastWorkspace,
} from '@/lib/last-open-brain';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { routeTree } from '@/routeTree.gen';
import {
  announceCloudReporter,
  enterCloudWebPage,
  forgetCloudReporter,
} from '@/test-utils/cloud-reporter.test-helper';
import {
  recordDocumentNavigations,
  resolvedHref,
} from '@/test-utils/document-navigations.test-helper';
import { structuredConsoleLines } from '@/test-utils/structured-console.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { findOpenedBrain } from './opened-brain.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const HANDBOOK = {
  brainId: 'b0000012-0000-4000-8000-000000000000',
  workspaceId: DOCS.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};
const GUIDES = {
  brainId: 'b0000011-0000-4000-8000-000000000000',
  workspaceId: DOCS.workspaceId,
  name: 'Guides',
  alias: 'guides',
};
const ROADMAP = {
  brainId: 'b0000025-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};

let installed: SettingsApiFake | undefined;

beforeEach(() => {
  installNotificationsApi();
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  onlineManager.setOnline(true);
  forgetCloudReporter();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

function arriveAtTheBareAddress(path = '/') {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
    defaultHashScrollIntoView: false,
    disableGlobalCatchBoundary: true,
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return router;
}

function rememberOpening(workspaceId: string, brainId: string) {
  rememberLastOpenBrain({ accountId: SETTINGS_API_ACCOUNT.id, workspaceId }, brainId);
}

function shownPage(): HTMLElement {
  const page = document.querySelector<HTMLElement>('[data-slot="shell-page"]');
  if (page === null) throw new Error('no page is shown');
  return page;
}

async function landsAt(router: ReturnType<typeof arriveAtTheBareAddress>, href: string) {
  await waitFor(() => expect(router.state.location.href).toBe(href));
}

describe('the bare address for a signed-in member', () => {
  test("lands on the last workspace's last-open brain, asks for it by its address and opens it", async () => {
    const fake = installSettingsApi({ workspaces: [ACME, DOCS], brains: [GUIDES, HANDBOOK] });
    installed = fake;
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    rememberOpening(DOCS.workspaceId, HANDBOOK.brainId);
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/docs/handbook/');
    expect(await findOpenedBrain(HANDBOOK)).toBeTruthy();
    expect(
      fake.requests.some(
        ({ operation, params }) => operation === 'brains.get' && params.brainId === HANDBOOK.alias,
      ),
    ).toBe(true);
  });

  test('passes over a remembered workspace they are no longer in, to where they last opened a brain, and opens it', async () => {
    installed = installSettingsApi({
      workspaces: [DOCS, ACME],
      brains: [HANDBOOK, { ...ROADMAP, lastOpenedAt: '2026-10-20T09:00:00.000Z' }],
    });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, 'ws_left');
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/acme/roadmap/');
    expect(await findOpenedBrain(ROADMAP)).toBeTruthy();
  });

  test("lands on the workspace's Home when the brain they last opened there is gone", async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS], brains: [GUIDES] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    rememberOpening(DOCS.workspaceId, HANDBOOK.brainId);
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/docs');
  });

  test("lands on the workspace's Home when the brain they last opened there is not ready", async () => {
    installed = installSettingsApi({
      workspaces: [ACME, DOCS],
      brains: [
        { ...HANDBOOK, status: 'pending', lastOpenedAt: '2026-10-20T09:00:00.000Z' },
        GUIDES,
      ],
    });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    rememberOpening(DOCS.workspaceId, HANDBOOK.brainId);
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/docs');
  });

  test("with one workspace whose brain list can't be read, lands on its Home", async () => {
    installed = installSettingsApi({ workspaces: [DOCS], brains: [HANDBOOK] });
    installed.failNext('brains.list', { status: 500 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/docs');
    expect(
      installed.requests.find((request) => request.operation === 'brains.list')?.params.workspaceId,
    ).toBe(DOCS.workspaceId);
  });

  test('ignores anything in the query and lands by the same rule', async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    const router = arriveAtTheBareAddress(`/?workspace=${ACME.workspaceId}`);
    await landsAt(router, '/docs');
  });

  test("with no record, asks each workspace once for its most recently opened brain, reads only the landed workspace's whole list, and opens the brain last opened", async () => {
    installed = installSettingsApi({
      workspaces: [ACME, DOCS],
      brains: [HANDBOOK, { ...ROADMAP, lastOpenedAt: '2026-10-20T09:00:00.000Z' }],
    });
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/acme/roadmap/');
    const listed = installed.requests.filter((request) => request.operation === 'brains.list');
    const ranked = listed.filter((request) => request.params.sortBy === 'lastOpenedAt');
    expect(ranked.map((request) => request.params.workspaceId).sort()).toEqual(
      [ACME.workspaceId, DOCS.workspaceId].sort(),
    );
    expect(
      listed
        .filter((request) => request.params.sortBy === undefined)
        .every((request) => request.params.workspaceId === ACME.workspaceId),
    ).toBe(true);
    expect(await findOpenedBrain(ROADMAP)).toBeTruthy();
  });

  test('shows an outline of the frame, and no page, while it decides', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    const held = installed.hold('workspaces.list');
    const router = arriveAtTheBareAddress();
    await held.reached;
    await waitFor(() =>
      expect(document.querySelector('[data-slot="shell-frame-outline"]')).not.toBeNull(),
    );
    expect(document.querySelector('[data-slot="shell-page"]')).toBeNull();
    expect(screen.getByText('Loading').closest('[aria-hidden="true"]')).toBeNull();
    held.release();
    await landsAt(router, '/acme');
  });
});

describe('the bare address for someone with nowhere in the app yet', () => {
  test('shows the workspace list when every workspace needs a newer app', async () => {
    installed = installSettingsApi({ workspaces: [] });
    installed.replaceEveryAnswer('workspaces.list', {
      items: [{ kind: 'enterprise', id: 'ws_lab', alias: 'lab', name: 'Design lab' }],
      nextCursor: null,
    });
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/~/account/workspaces');
    expect(await screen.findByText('Design lab')).toBeVisible();
    expect(screen.getByText('Reload the page to open this workspace.')).toBeVisible();
  });

  test('sends an account with no workspace to setup', async () => {
    installed = installSettingsApi({ workspaces: [] });
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/setup');
  });
});

describe('the bare address when it cannot decide', () => {
  test('a failed workspaces read shows the failure page, and Try again lands', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    installed.failNext('workspaces.list', { status: 403 });
    onTestFinished(enterCloudWebPage());
    announceCloudReporter();
    const router = arriveAtTheBareAddress();
    await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
    const page = shownPage();
    expect(within(page).queryByRole('button', { name: 'Copy details' })).toBeNull();
    expect(within(page).getByRole('button', { name: 'Report a problem' })).toBeDefined();
    expect(page.textContent).not.toContain(ACME.name);
    await userEvent.click(within(page).getByRole('button', { name: 'Try again' }));
    await landsAt(router, '/acme');
  });

  test('offline, it says it will load on reconnect, then lands by itself when the connection returns', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    installed.failNext('workspaces.list', { answer: 'none', applied: false });
    onlineManager.setOnline(false);
    const router = arriveAtTheBareAddress();
    await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
    const alert = within(shownPage()).getByRole('alert');
    expect(alert.textContent).toContain(
      'Not available offline. This will load when you reconnect.',
    );
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeDefined();
    onlineManager.setOnline(true);
    await landsAt(router, '/acme');
  });

  test('a brain list that cannot be reached shows the failure page, and Try again lands', async () => {
    installed = installSettingsApi({
      workspaces: [ACME, DOCS],
      brains: [HANDBOOK, { ...ROADMAP, lastOpenedAt: '2026-10-20T09:00:00.000Z' }],
    });
    for (let attempt = 0; attempt < 4; attempt += 1)
      installed.failNext('brains.list', { answer: 'none', applied: false });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const router = arriveAtTheBareAddress();
    await screen.findByRole('heading', { name: "Brains couldn't be loaded." }, { timeout: 10_000 });
    await userEvent.click(within(shownPage()).getByRole('button', { name: 'Try again' }));
    await landsAt(router, '/acme/roadmap/');
  });

  test('logs which read failed and why', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    installed.failNext('workspaces.list', { status: 403 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      arriveAtTheBareAddress();
      await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
      await waitFor(() =>
        expect(structuredConsoleLines(warn)).toContainEqual(
          expect.objectContaining({ event: 'shell-read-failed', read: 'workspaces', status: 403 }),
        ),
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('an ended session goes to log-in and back to the bare address, leaving no account data', async () => {
    installed = installSettingsApi({ account: null, workspaces: [ACME] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, ACME.workspaceId);
    const navigations = recordDocumentNavigations();
    arriveAtTheBareAddress();
    await waitFor(() =>
      expect(navigations.urls()).toEqual([resolvedHref('/welcome?mode=login&next=%2F')]),
    );
    expect(readLastWorkspace(SETTINGS_API_ACCOUNT.id)).toBeNull();
  });
});
