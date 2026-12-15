import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import {
  type PublicApiOutputs,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  readLastWorkspace,
  rememberLastWorkspace,
  rememberThisComputerAsLastPlace,
  THIS_COMPUTER_LAST_PLACE,
} from '@/lib/last-open-brain';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { landAfterLeaving } from '../land-after-leaving';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  localStorage.clear();
});

const ACCOUNT_ID = 'usr_ada';

const OPENED_LAST: LocalListedBrain = {
  id: '9a7d3b12-5e64-4c8f-b0a2-71f3d6e8c405',
  name: 'Field notes',
  description: '',
  lastOpenedAt: '2026-11-09T09:00:00.000Z',
  createdAt: null,
  folder: '/Users/ada/Documents/Field notes',
  availability: { kind: 'available' },
};

const MEMBER_ANSWER = workspaceCapabilities(
  workspaceCapabilityInputs({
    permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
  }),
).capabilities;

const ACME: PublicApiOutputs['workspaces']['list']['items'][number] = {
  id: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  description: '',
  role: 'member',
  kind: 'team',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  plan: TEAMS_PRO_PLAN,
  trial: null,
  billing: null,
  basePlanId: null,
  capabilities: { ...MEMBER_ANSWER, leave: { allowed: true, reasons: [] } },
};

const FRAME_READS_LEFT_UNREACHABLE = [
  'me.sharedDocuments.list',
  'me.settings.get',
  'me.settings.themes.list',
  'me.invitations.list',
  'me.joinableWorkspaces.list',
  'me.notifications.list',
] as const;

function signedInThisComputer(
  endpoint: LocalEndpointStandIn,
  workspaces: readonly PublicApiOutputs['workspaces']['list']['items'][number][],
  brains: readonly LocalListedBrain[],
): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_in',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
    accountId: ACCOUNT_ID,
    email: null,
    saved: true,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [...brains], nextCursor: null }));
  endpoint.answerCloud('me.get', () =>
    Response.json({
      userId: ACCOUNT_ID,
      email: 'ada@example.com',
      name: 'Ada',
      image: null,
      imageSource: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      companyDomain: null,
      deactivatedAt: null,
    }),
  );
  endpoint.answerCloud('workspaces.list', () =>
    Response.json({ items: workspaces, nextCursor: null }),
  );
  for (const operation of FRAME_READS_LEFT_UNREACHABLE)
    endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
  endpoint.answerCloud('workspaces.get', () => endpoint.stateAnswer('cloud_unreachable'));
}

test.each([
  ['a ready local brain', [OPENED_LAST], `/this-device/${OPENED_LAST.id}/`],
  ['no local brain', [], '/this-device/'],
] as const)(
  'a signed-in main window whose account has no workspace, on a computer with %s, lands where a signed-out window would',
  async (_brains, brains, landing) => {
    const window = await openDesktopWindow({
      windowKind: 'main',
      answers: { open: () => new Promise(() => {}) },
      prepare: (endpoint) => signedInThisComputer(endpoint, [], brains),
    });

    await window.shownAt(landing);
  },
);

test("a signed-in window that showed This Mac last sends the next main window to the local brain this computer opened most recently, not to the account's workspace", async () => {
  const first = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'home', place: { host: 'device' } },
    prepare: (endpoint) => signedInThisComputer(endpoint, [ACME], [OPENED_LAST]),
  });
  await first.shownAt('/this-device');
  await waitFor(() => expect(readLastWorkspace(ACCOUNT_ID)).toBe(THIS_COMPUTER_LAST_PLACE));
  cleanup();
  queryClient.clear();

  const next = await openDesktopWindow({
    windowKind: 'main',
    answers: { open: () => new Promise(() => {}) },
    prepare: (endpoint) => signedInThisComputer(endpoint, [ACME], [OPENED_LAST]),
  });

  await next.shownAt(`/this-device/${OPENED_LAST.id}/`);
});

test("leaving a workspace for This Mac, on a computer with no local brain, moves focus to the heading of This Mac's Home", async () => {
  rememberLastWorkspace(ACCOUNT_ID, ACME.id);
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: { open: () => new Promise(() => {}) },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint, [ACME], []);
      endpoint.answerCloud('brains.list', () => Response.json({ items: [], nextCursor: null }));
      endpoint.answerCloud('plans.list', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerCloud('trialOffers.list', () => endpoint.stateAnswer('cloud_unreachable'));
    },
  });
  await window.shownAt('/acme');
  rememberThisComputerAsLastPlace(ACCOUNT_ID);

  landAfterLeaving(window.router, ACCOUNT_ID, []);

  await window.shownAt('/this-device/');
  await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
});

test('leaving a workspace for This Mac, on a computer with a ready local brain it opened, lands on that brain', async () => {
  rememberLastWorkspace(ACCOUNT_ID, ACME.id);
  const window = await openDesktopWindow({
    windowKind: 'main',
    answers: { open: () => new Promise(() => {}) },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint, [ACME], [OPENED_LAST]);
      endpoint.answerCloud('brains.list', () => Response.json({ items: [], nextCursor: null }));
      endpoint.answerCloud('plans.list', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerCloud('trialOffers.list', () => endpoint.stateAnswer('cloud_unreachable'));
    },
  });
  await window.shownAt('/acme');
  rememberThisComputerAsLastPlace(ACCOUNT_ID);

  landAfterLeaving(window.router, ACCOUNT_ID, []);

  await window.shownAt(`/this-device/${OPENED_LAST.id}/`);
  await waitFor(() =>
    expect(window.bridge.requests.open.map((request) => request.brainId)).toEqual([OPENED_LAST.id]),
  );
});

test("on a page of a workspace the person is not listed in, after This Mac was the last place, the sidebar's Home goes to This Mac's Home", async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'home', place: { host: 'device' } },
    prepare: (endpoint) => signedInThisComputer(endpoint, [ACME], []),
  });
  await window.shownAt('/this-device');
  await waitFor(() => expect(readLastWorkspace(ACCOUNT_ID)).toBe(THIS_COMPUTER_LAST_PLACE));

  await window.router.navigate({ to: '/$workspace', params: { workspace: 'zeta' } });
  const sidebar = await screen.findByRole('navigation', { name: 'Workspace' });
  await waitFor(() =>
    expect(within(sidebar).getByRole('link', { name: 'Home' }).getAttribute('href')).toBe(
      '/this-device/',
    ),
  );

  await userEvent.click(within(sidebar).getByRole('link', { name: 'Home' }));

  await window.shownAt('/this-device/');
});

test("a main window reads this computer's list once to choose where to land, so This Mac's empty Home shows its Sign in line on arrival with only that answer given", async () => {
  const held: PromiseWithResolvers<void>[] = [];
  onTestFinished(() => {
    for (const answer of held) answer.resolve();
  });
  const window = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', async () => {
        const answer = Promise.withResolvers<void>();
        held.push(answer);
        await answer.promise;
        return { items: [], nextCursor: null };
      });
    },
  });
  await waitFor(() => expect(held).toHaveLength(1));

  held[0]?.resolve();
  await window.shownAt('/this-device/');

  expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeNull();
  expect(
    window.endpoint.requests.filter(({ url }) => url.pathname === '/v1/local/brains'),
  ).toHaveLength(1);
});
