import {
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import type { SignInAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import { hasAccountSessionEnded } from '@/lib/brain-session-ended';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import type { DesktopBridgeStandInAnswers } from '@/lib/desktop-bridge-stand-in.test-helper';
import { resetPageAccountForTests } from '@/lib/page-account';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

const ADA = 'usr_ada';
const GRACE = 'usr_grace';
const MEMBER_ANSWER = workspaceCapabilities(
  workspaceCapabilityInputs({
    permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
  }),
).capabilities;
const WORKSPACE = {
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
} as const;

afterEach(() => {
  cleanup();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
  resetPageAccountForTests();
});

interface ThisComputer {
  signedIn: string | null;
}

function answerThisComputer(endpoint: LocalEndpointStandIn, computer: ThisComputer): void {
  const whileSignedIn =
    <T,>(answer: (accountId: string) => T) =>
    () =>
      computer.signedIn === null ? endpoint.stateAnswer('signed_out') : answer(computer.signedIn);
  endpoint.answerLocal('account.get', () =>
    computer.signedIn === null
      ? { kind: 'signed_out', cloudOrigin: DESKTOP_CLOUD_SERVER }
      : {
          kind: 'signed_in',
          cloudOrigin: DESKTOP_CLOUD_SERVER,
          accountId: computer.signedIn,
          email: null,
          saved: true,
        },
  );
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud(
    'me.get',
    whileSignedIn((accountId) => ({
      userId: accountId,
      email: `${accountId}@example.com`,
      name: accountId,
      image: null,
      imageSource: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      companyDomain: null,
      deactivatedAt: null,
    })),
  );
  endpoint.answerCloud(
    'workspaces.list',
    whileSignedIn(() => ({ items: [WORKSPACE], nextCursor: null })),
  );
  endpoint.answerCloud(
    'workspaces.get',
    whileSignedIn(() => WORKSPACE),
  );
  endpoint.answerCloud(
    'workspaces.members.list',
    whileSignedIn(() => ({ items: [], nextCursor: null })),
  );
  endpoint.answerCloud(
    'brains.list',
    whileSignedIn(() => ({ items: [], nextCursor: null })),
  );
  for (const operation of [
    'me.sharedDocuments.list',
    'me.invitations.list',
    'me.joinableWorkspaces.list',
    'me.notifications.list',
    'me.settings.themes.list',
    'plans.list',
    'trialOffers.list',
  ] as const)
    endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
}

async function signedOutElsewhere(
  place: string,
  answers: DesktopBridgeStandInAnswers = {},
): Promise<{ readonly computer: ThisComputer; readonly endpoint: LocalEndpointStandIn }> {
  const computer: ThisComputer = { signedIn: ADA };
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: place,
    answers,
    prepare: (endpoint) => answerThisComputer(endpoint, computer),
  });
  await opened.shownAt(place);
  (await screen.findByRole('heading', { level: 1 })).focus();
  await act(async () => {
    computer.signedIn = null;
    opened.endpoint.sendEvent('account');
  });
  await expect.poll(hasAccountSessionEnded).toBe(true);
  return { computer, endpoint: opened.endpoint };
}

test.each(['/acme/', '/this-device/'])(
  'a window left signed out at %s loads again at its own address, with nothing clicked, when the same account signs in from elsewhere',
  async (place) => {
    const { computer, endpoint } = await signedOutElsewhere(place);
    const navigations = catchPageNavigations();

    computer.signedIn = ADA;
    endpoint.sendEvent('account');

    await expect
      .poll(() => navigations)
      .toEqual([{ navigationType: 'reload', url: new URL(place, window.location.origin).href }]);
  },
);

test.each(['/acme/', '/acme/~/settings/members'])(
  'a window whose session ends elsewhere at %s offers sign-in there, and signing in loads it again at its own address, even with no brains on this computer',
  async (place) => {
    await signedOutElsewhere(place, {
      signIn: async () => ({ kind: 'signed-in', replacedOtherTerminalAccount: false }),
    });
    const navigations = catchPageNavigations();

    expect(await screen.findByRole('heading', { name: "You're signed out" })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await expect
      .poll(() => navigations)
      .toEqual([{ navigationType: 'reload', url: new URL(place, window.location.origin).href }]);
  },
);

test('when the session ends with focus on a workspace page, focus moves to the page that says so', async () => {
  await signedOutElsewhere('/acme/~/settings/members');

  const heading = await screen.findByRole('heading', { name: "You're signed out" });
  await expect.poll(() => document.activeElement).toBe(heading);
});

test('a window waiting for its own sign-in lands where its sign-in takes it, even when the account signal is read first', async () => {
  const answer = Promise.withResolvers<SignInAnswer>();
  const { computer, endpoint } = await signedOutElsewhere('/this-device/', {
    signIn: () => answer.promise,
  });
  const navigations = catchPageNavigations();
  await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));

  computer.signedIn = ADA;
  endpoint.sendEvent('account');
  await expect
    .poll(() => queryClient.getQueryState(SIGNED_IN_SESSION_KEY))
    .toMatchObject({
      status: 'success',
      fetchStatus: 'idle',
      data: { status: 'signed-in', account: { accountId: ADA } },
    });
  await act(async () => {});
  answer.resolve({ kind: 'signed-in', replacedOtherTerminalAccount: false });

  await expect
    .poll(() => navigations)
    .toEqual([{ navigationType: 'push', url: new URL('/', window.location.origin).href }]);
});

test('a window left signed out says the account changed, and does not load again on its own, when another account signs in from elsewhere', async () => {
  const { computer, endpoint } = await signedOutElsewhere('/acme/');
  const navigations = catchPageNavigations();

  computer.signedIn = GRACE;
  endpoint.sendEvent('account');
  await screen.findByRole('dialog', { name: 'Your account changed' });
  endpoint.sendEvent('account');

  await expect
    .poll(() => queryClient.getQueryState(SIGNED_IN_SESSION_KEY))
    .toMatchObject({
      status: 'success',
      fetchStatus: 'idle',
      data: { status: 'signed-in', account: { accountId: GRACE } },
    });
  await act(async () => {});
  expect(navigations).toEqual([]);
  expect(screen.getByRole('dialog', { name: 'Your account changed' })).toBeVisible();
});
