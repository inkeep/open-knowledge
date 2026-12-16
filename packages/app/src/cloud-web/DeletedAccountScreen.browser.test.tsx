import { bugReportConsent } from '@inkeep/openknowledge-core/bug-report-consent';
import { refusalData } from '@inkeep/openknowledge-core/public-api';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { installCloudBugReportSendToasts } from '@/components/CloudBugReportSendToast';
import { BaseToaster } from '@/components/ui/base-toast';
import { dynamicActivate } from '@/lib/activate-locale';
import { CLOUD_BUG_REPORT_PATH } from '@/lib/cloud-bug-report';
import { cloudBugReportSendManager } from '@/lib/cloud-bug-report-send';
import { queryClient } from '@/lib/data/query-client';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import { resetPageAccountForTests } from '@/lib/page-account';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { toast, toastId } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { showBackgroundProcessMessage } from './desktop-window/background-process-message';
import {
  answerDesktopAccount,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { showSignedInAccount } from './shell-data';

const JANE = {
  userId: 'user_jane_doe_000000000000000000000',
  name: 'Jane Doe',
  email: 'jane@example.com',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
} as const;
const DEACTIVATED_AT = new Date(2026, 10, 13, 12).toISOString();
const DELETED_JANE = { ...JANE, deactivatedAt: DEACTIVATED_AT };

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const BETA = { workspaceId: 'ws_beta', name: 'Beta', alias: 'beta' };
const WITH_WORKSPACES: SettingsApiOptions = {
  workspaces: [ACME, BETA],
  brains: [
    {
      brainId: 'b0000019-0000-4000-8000-000000000000',
      workspaceId: ACME.workspaceId,
      name: 'Handbook',
      alias: 'handbook',
    },
    {
      brainId: 'b0000024-0000-4000-8000-000000000000',
      workspaceId: BETA.workspaceId,
      name: 'Wiki',
      alias: 'wiki',
    },
  ],
};

const DELETED_HEADING = 'This account was deleted on November 13, 2026';

afterEach(cleanupCloudWeb);

function deletedHeading() {
  return screen.findByRole('heading', { level: 1, name: DELETED_HEADING });
}

function reactivateButton() {
  return screen.getByRole('button', { name: 'Reactivate account' });
}

function operations(fake: SettingsApiFake) {
  return fake.requests.map((request) => request.operation);
}

async function inTheApp() {
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: /New brain/ }).length).toBeGreaterThan(0),
  );
  expect(screen.queryByRole('heading', { name: DELETED_HEADING })).toBeNull();
}

describe('a signed-in browser of a deleted account', () => {
  test('shows when the account was deleted, and only Reactivate and Sign out', async () => {
    renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });

    expect(await deletedHeading()).toBeTruthy();
    expect(screen.getByRole('main').textContent).toContain('Signed in as jane@example.com');
    expect(reactivateButton()).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /New brain/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Account menu/ })).toBeNull();
  });

  test('Reactivate account reactivates it and continues into the app', async () => {
    const { fake, shownAt } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();

    await userEvent.click(reactivateButton());

    await shownAt('/acme');
    await inTheApp();
    expect(
      operations(fake).filter((operation) => operation === 'me.deletion.reactivate'),
    ).toHaveLength(1);
    expect(fake.account?.deactivatedAt).toBeNull();
  });

  test('reads no account settings while the account is deleted, and reads them once it is reactivated', async () => {
    const { fake } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    const answer = fake.hold('me.deletion.reactivate');

    await userEvent.click(reactivateButton());
    await answer.reached;

    expect(operations(fake)).not.toContain('me.settings.get');
    expect(operations(fake)).not.toContain('me.settings.themes.list');
    answer.release();
    await inTheApp();
    await waitFor(() => expect(operations(fake)).toContain('me.settings.get'));
  });

  test('Reactivate account stays focused and ignores presses while it is pending', async () => {
    const { fake } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    const answer = fake.hold('me.deletion.reactivate');
    const reactivate = reactivateButton();

    await userEvent.click(reactivate);
    await answer.reached;

    expect(reactivate.getAttribute('aria-disabled')).toBe('true');
    expect(reactivate.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(reactivate);
    await userEvent.keyboard('{Enter}');
    answer.release();
    await inTheApp();
    expect(
      operations(fake).filter((operation) => operation === 'me.deletion.reactivate'),
    ).toHaveLength(1);
  });

  test('Reactivate account takes someone with no workspace to workspace setup', async () => {
    const { shownAt } = renderCloudWebAt('/', {
      workspaces: [],
      brains: [],
      account: DELETED_JANE,
    });
    await deletedHeading();

    await userEvent.click(reactivateButton());

    await shownAt('/setup');
  });

  test('a browser that signed in before the deletion is told to sign in again', async () => {
    const { fake } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    fake.failNext('me.deletion.reactivate', {
      status: 409,
      data: refusalData({ reason: 'session_before_deactivation' }),
    });

    await userEvent.click(reactivateButton());

    expect(
      await screen.findByText(
        'This browser signed in before the account was deleted. Sign out, then sign in again to reactivate it.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: DELETED_HEADING })).toBeTruthy();
  });

  test('an account reactivated elsewhere says it is already active and continues', async () => {
    renderWithI18n(<BaseToaster />);
    const { fake, shownAt } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    fake.account = JANE;

    await userEvent.click(reactivateButton());

    expect(await screen.findByText('Your account is already active.')).toBeTruthy();
    await shownAt('/acme');
    expect(screen.queryByRole('heading', { name: DELETED_HEADING })).toBeNull();
  });

  test('an account reactivated elsewhere leaves this screen even when it cannot be read again', async () => {
    renderWithI18n(<BaseToaster />);
    const { fake } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    fake.account = JANE;
    fake.failEvery('me.get', { status: 500 });

    await userEvent.click(reactivateButton());

    expect(await screen.findByText('Your account is already active.')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: DELETED_HEADING })).toBeNull(),
    );
  });

  test('a reactivation Cloud did not confirm says trying again is safe, and trying again continues', async () => {
    const { fake } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    fake.failNext('me.deletion.reactivate', { status: 500 });

    await userEvent.click(reactivateButton());

    expect(
      await screen.findByText(
        'OpenKnowledge did not confirm whether your account was reactivated. Trying again is safe.',
      ),
    ).toBeTruthy();
    expect(reactivateButton().getAttribute('aria-disabled')).toBeNull();
    await userEvent.click(reactivateButton());
    await inTheApp();
  });

  test('a reactivation answered 503 under a code this build does not know is unconfirmed', async () => {
    const { fake } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    fake.failNext('me.deletion.reactivate', {
      status: 503,
      code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW',
      uncheckedData: undefined,
    });

    await userEvent.click(reactivateButton());

    expect(
      await screen.findByText(
        'OpenKnowledge did not confirm whether your account was reactivated. Trying again is safe.',
      ),
    ).toBeTruthy();
  });

  test('a refused reactivation says to try again, without blaming the connection', async () => {
    const { fake } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    fake.failNext('me.deletion.reactivate', { status: 403 });

    await userEvent.click(reactivateButton());

    expect(
      await screen.findByText("Your account couldn't be reactivated. Try again."),
    ).toBeTruthy();
    expect(screen.getByRole('main').textContent).not.toContain('connection');
  });

  test('a reactivation tried while offline says to check the connection', async () => {
    const { fake } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    onTestFinished(() => onLine.mockRestore());
    fake.failNext('me.deletion.reactivate', { answer: 'none', applied: false });

    await userEvent.click(reactivateButton());

    expect(
      await screen.findByText('You appear to be offline. Check your connection and try again.'),
    ).toBeTruthy();
  });

  test('Reactivate account says which workspaces were left, and that they invite you again', async () => {
    renderWithI18n(<BaseToaster />);
    const { shownAt } = renderCloudWebAt('/', {
      ...WITH_WORKSPACES,
      account: DELETED_JANE,
      leftWorkspaces: [
        { workspaceId: 'ws_ledger', name: 'Ledger' },
        { workspaceId: 'ws_studio', name: 'Studio' },
      ],
    });
    await deletedHeading();

    await userEvent.click(reactivateButton());

    expect(await screen.findByText('Your account is active again.')).toBeTruthy();
    const notice = screen.getByRole('dialog', { name: 'Your account is active again.' });
    expect(notice).toHaveAccessibleDescription(
      'You left Ledger and Studio when you deleted it. To come back to one, its members invite you again.',
    );
    await shownAt('/acme');

    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('es'));
    const translated = await screen.findByRole('dialog', {
      name: 'Tu cuenta vuelve a estar activa.',
    });
    expect(translated).toBe(notice);
    expect(translated).toHaveAccessibleDescription(
      'Saliste de Ledger y Studio al eliminarla. Para volver a uno, sus miembros tienen que invitarte de nuevo.',
    );
  });

  test('a left workspace whose name carries direction controls shows them as text, inside its own isolate', async () => {
    renderWithI18n(<BaseToaster />);
    renderCloudWebAt('/', {
      ...WITH_WORKSPACES,
      account: DELETED_JANE,
      leftWorkspaces: [
        { workspaceId: 'ws_ledger', name: 'Led\u2069\u202eger' },
        { workspaceId: 'ws_studio', name: 'Studio' },
      ],
    });
    await deletedHeading();

    await userEvent.click(reactivateButton());

    const notice = await screen.findByRole('dialog', { name: 'Your account is active again.' });
    expect(notice).toHaveAccessibleDescription(
      'You left Led\\u2069\\u202eger and Studio when you deleted it. To come back to one, its members invite you again.',
    );
    expect(getComputedStyle(within(notice).getByText('Led\\u2069\\u202eger')).unicodeBidi).toBe(
      'isolate',
    );
  });

  test('Reactivate account shows no notice when no workspace was left', async () => {
    renderWithI18n(<BaseToaster />);
    const { shownAt } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();

    await userEvent.click(reactivateButton());

    await shownAt('/acme');
    await inTheApp();
    expect(screen.queryByText('Your account is active again.')).toBeNull();
  });

  test('Sign out ignores presses while a reactivation is pending', async () => {
    const signOuts: string[] = [];
    const { fake } = renderCloudWebAt(
      '/',
      { ...WITH_WORKSPACES, account: DELETED_JANE },
      (url, init) => {
        if (url.pathname !== '/auth/sign-out') return undefined;
        signOuts.push(init.method ?? 'GET');
        return Promise.resolve(Response.json({ success: true }));
      },
    );
    await deletedHeading();
    const navigations = catchPageNavigations();
    const answer = fake.hold('me.deletion.reactivate');

    await userEvent.click(reactivateButton());
    await answer.reached;
    const signOut = screen.getByRole('button', { name: 'Sign out' });
    expect(signOut.getAttribute('aria-disabled')).toBe('true');
    signOut.focus();
    await userEvent.keyboard('{Enter}');
    answer.release();

    await inTheApp();
    expect(signOuts).toEqual([]);
    expect(navigations).toEqual([]);
  });

  test('Reactivate account ignores presses while signing out is pending', async () => {
    const signOut = Promise.withResolvers<Response>();
    const { fake } = renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE }, (url) =>
      url.pathname === '/auth/sign-out' ? signOut.promise : undefined,
    );
    await deletedHeading();
    const navigations = catchPageNavigations();

    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    const reactivate = reactivateButton();
    await waitFor(() => expect(reactivate.getAttribute('aria-disabled')).toBe('true'));
    reactivate.focus();
    await userEvent.keyboard('{Enter}');
    signOut.resolve(Response.json({ success: true }));

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(operations(fake)).not.toContain('me.deletion.reactivate');
  });

  test.each([
    {
      outcome: 'reactivated here',
      options: { leftWorkspaces: [{ workspaceId: 'ws_ledger', name: 'Ledger' }] },
      reactivatedElsewhere: false,
      notice: 'Your account is active again.',
    },
    {
      outcome: 'reactivated elsewhere',
      options: {},
      reactivatedElsewhere: true,
      notice: 'Your account is already active.',
    },
  ])(
    'a refused sign-out offers Try again on this screen, and is gone once the account is $outcome',
    async ({ options, reactivatedElsewhere, notice }) => {
      renderWithI18n(<BaseToaster />);
      const signOuts: string[] = [];
      const { fake, shownAt } = renderCloudWebAt(
        '/',
        { ...WITH_WORKSPACES, ...options, account: DELETED_JANE },
        (url, init) => {
          if (url.pathname !== '/auth/sign-out') return undefined;
          signOuts.push(init.method ?? 'GET');
          return Promise.resolve(new Response(null, { status: 500 }));
        },
      );
      await deletedHeading();
      const navigations = catchPageNavigations();
      const refusal = "You couldn't be signed out. Try again.";

      await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
      expect(await screen.findByText(refusal)).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(signOuts).toHaveLength(2));
      expect(await screen.findByText(refusal)).toBeVisible();
      if (reactivatedElsewhere) fake.account = JANE;

      await userEvent.click(reactivateButton());

      await shownAt('/acme');
      await inTheApp();
      await waitFor(() => expect(screen.queryByText(refusal)).toBeNull());
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      expect(screen.getByText(notice)).toBeVisible();
      expect(signOuts).toHaveLength(2);
      expect(navigations).toEqual([]);
    },
  );

  test('a refused sign-out is gone once the account reads as active again, without Reactivate', async () => {
    renderWithI18n(<BaseToaster />);
    const signOuts: string[] = [];
    const { fake } = renderCloudWebAt(
      '/',
      { ...WITH_WORKSPACES, account: DELETED_JANE },
      (url, init) => {
        if (url.pathname !== '/auth/sign-out') return undefined;
        signOuts.push(init.method ?? 'GET');
        return Promise.resolve(new Response(null, { status: 500 }));
      },
    );
    await deletedHeading();
    const navigations = catchPageNavigations();
    const refusal = "You couldn't be signed out. Try again.";
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    const refusalText = await screen.findByText(refusal);
    expect(refusalText).toBeVisible();
    const refusalToast = refusalText.closest<HTMLElement>('[data-slot="notice-card"]');
    assert(refusalToast, 'Expected the sign-out refusal to appear in a toast');
    const retrySignOut = within(refusalToast).getByRole('button', { name: 'Try again' });
    fake.account = JANE;

    await act(() => queryClient.invalidateQueries());

    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: DELETED_HEADING })).toBeNull(),
    );
    await waitFor(() => {
      expect(retrySignOut).not.toBeInTheDocument();
      expect(screen.queryByText(refusal)).toBeNull();
    });
    expect(operations(fake)).not.toContain('me.deletion.reactivate');
    expect(signOuts).toHaveLength(1);
    expect(navigations).toEqual([]);
  });

  test('Reactivate account keeps a notice the screen does not own', async () => {
    renderWithI18n(<BaseToaster />);
    renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    const message = "OpenKnowledge can't open a brain on this computer right now.";
    act(() => showBackgroundProcessMessage());
    expect(await screen.findByText(message)).toBeVisible();

    await userEvent.click(reactivateButton());

    const id = toastId('background-process-needs-you');
    onTestFinished(() => toast.clear(id));
    await inTheApp();
    expect(screen.getByRole('dialog', { name: message })).toBeVisible();
    expect(screen.getByText(message)).toBeVisible();
  });

  test('Sign out signs this browser out', async () => {
    const signOuts: string[] = [];
    renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE }, (url, init) => {
      if (url.pathname !== '/auth/sign-out') return undefined;
      signOuts.push(init.method ?? 'GET');
      return Promise.resolve(Response.json({ success: true }));
    });
    await deletedHeading();
    const navigations = catchPageNavigations();

    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(signOuts).toEqual(['POST']);
    expect(new URL(navigations[0]?.url ?? '').pathname).toBe('/');
  });
});

test('Sign out on the deleted-account screen signs out through the desktop bridge', async () => {
  onTestFinished(resetPageAccountForTests);
  const { bridge } = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('me.get', () => ({
        ...SETTINGS_API_ACCOUNT,
        deactivatedAt: DEACTIVATED_AT,
      }));
    },
    answers: {
      signOutPending: () => ({ pending: 0, uploading: 0, online: true }),
      signOut: () => ({ kind: 'signed-out', serverConfirmed: true, uploadsKept: false }),
    },
  });
  await deletedHeading();
  const navigations = catchPageNavigations();
  const fetch = globalThis.fetch;
  const browserSignOutRequests: string[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.pathname !== '/auth/sign-out') return fetch(input, init);
    browserSignOutRequests.push(url.pathname);
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  onTestFinished(() => fetchSpy.mockRestore());

  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));

  await waitFor(() => {
    expect(browserSignOutRequests).toEqual([]);
    expect(navigations.map(({ url }) => new URL(url).pathname)).toEqual(['/']);
  });
  expect(bridge.requests.signOut).toEqual([{ pending: 'keep' }]);
});

test('a window warning already showing survives account deactivation until the background process recovers', async () => {
  onTestFinished(resetPageAccountForTests);
  const { endpoint } = await openDesktopWindow({
    windowKind: 'main',
    prepare: (standIn) => {
      answerDesktopAccount(standIn, () => true);
      standIn.setBackgroundHostStatus('running');
    },
  });
  act(() => endpoint.setBackgroundHostStatus('could-not-start'));
  const message = "OpenKnowledge can't open a brain on this computer right now.";
  expect(await screen.findByRole('dialog', { name: message })).toBeVisible();
  act(() => showSignedInAccount({ ...SETTINGS_API_ACCOUNT, deactivatedAt: DEACTIVATED_AT }));
  await deletedHeading();
  expect(screen.getByRole('dialog', { name: message })).toBeVisible();
  act(() => showSignedInAccount(SETTINGS_API_ACCOUNT));
  await waitFor(() => expect(screen.queryByRole('heading', { name: DELETED_HEADING })).toBeNull());
  expect(screen.getByRole('dialog', { name: message })).toBeVisible();
  act(() => endpoint.setBackgroundHostStatus('running'));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: message })).toBeNull());
});

test("the deleted-account screen at This Mac's Home says when the background process is down, and stops once it runs", async () => {
  onTestFinished(resetPageAccountForTests);
  const message = "OpenKnowledge can't open a brain on this computer right now.";
  const { endpoint } = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'home', place: { host: 'device' } },
    prepare: (standIn) => {
      answerDesktopAccount(standIn, () => true);
      standIn.answerCloud('me.get', () => ({
        ...SETTINGS_API_ACCOUNT,
        deactivatedAt: DEACTIVATED_AT,
      }));
      standIn.setBackgroundHostStatus('running');
    },
  });
  await deletedHeading();

  act(() => endpoint.setBackgroundHostStatus('could-not-start'));
  expect(await screen.findByText(message)).toBeVisible();

  act(() => endpoint.setBackgroundHostStatus('running'));
  await waitFor(() => expect(screen.queryByText(message)).toBeNull());
});

test('Stay signed in after the upload warning on the deleted-account screen returns focus to Sign out', async () => {
  onTestFinished(resetPageAccountForTests);
  const { bridge } = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('me.get', () => ({
        ...SETTINGS_API_ACCOUNT,
        deactivatedAt: DEACTIVATED_AT,
      }));
    },
    answers: { signOutPending: () => ({ pending: 2, uploading: 1, online: true }) },
  });
  await deletedHeading();
  const navigations = catchPageNavigations();
  const signOut = screen.getByRole('button', { name: 'Sign out' });

  await userEvent.click(signOut);
  const dialog = await screen.findByRole('alertdialog', {
    name: "Some files haven't finished uploading",
  });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Stay signed in' }));

  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  await expect.poll(() => document.activeElement).toBe(signOut);
  expect(bridge.requests.signOut).toEqual([]);
  expect(navigations).toEqual([]);
});

describe('an account deleted while the app is open', () => {
  test('switches to the deleted-account screen when a request is refused', async () => {
    const { fake, router, shownAt } = renderCloudWebAt('/acme', {
      ...WITH_WORKSPACES,
      account: JANE,
    });
    await shownAt('/acme');
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: /New brain/ }).length).toBeGreaterThan(0),
    );
    const answeredBefore = fake.requests.length;
    fake.account = DELETED_JANE;

    act(() => router.history.push('/beta'));

    expect(await deletedHeading()).toBeTruthy();
    const afterDeletion = fake.requests.slice(answeredBefore).map((request) => request.operation);
    const refused = afterDeletion.findIndex((operation) => operation !== 'me.get');
    expect(refused).toBeGreaterThanOrEqual(0);
    expect(afterDeletion.indexOf('me.get', refused)).toBeGreaterThan(refused);
  });

  test('switches to the deleted-account screen when opening a brain is refused because the account was deleted', async () => {
    const { fake, router, shownAt } = renderCloudWebAt('/acme', {
      ...WITH_WORKSPACES,
      account: JANE,
    });
    await shownAt('/acme');
    await inTheApp();
    const answeredBefore = fake.requests.length;
    const brainRead = fake.hold('brains.get', { phase: 'request' });

    act(() => router.history.push('/acme/handbook/?settings=general'));
    await brainRead.reached;
    fake.account = DELETED_JANE;
    brainRead.release();

    expect(await deletedHeading()).toBeTruthy();
    const afterDeletion = operations(fake).slice(answeredBefore);
    const refused = afterDeletion.indexOf('brains.get');
    expect(refused).toBeGreaterThanOrEqual(0);
    expect(afterDeletion.indexOf('me.get', refused)).toBeGreaterThan(refused);
  });

  test('keeps a brain someone cannot open as unavailable, without reading the account again', async () => {
    const { fake, router, shownAt } = renderCloudWebAt('/acme', {
      ...WITH_WORKSPACES,
      account: JANE,
    });
    await shownAt('/acme');
    await inTheApp();
    const answeredBefore = fake.requests.length;
    fake.failNext('brains.get', { status: 403 });

    act(() => router.history.push('/acme/handbook/?settings=general'));

    expect(await screen.findByText("This brain isn't available")).toBeTruthy();
    expect(screen.queryByRole('heading', { name: DELETED_HEADING })).toBeNull();
    const afterRefusal = operations(fake).slice(answeredBefore);
    const refused = afterRefusal.indexOf('brains.get');
    expect(refused).toBeGreaterThanOrEqual(0);
    expect(afterRefusal.indexOf('me.get', refused)).toBe(-1);
  });

  test('returning to the same active account restores its retained failed report', async () => {
    renderWithI18n(<BaseToaster />);
    const { fake, shownAt } = renderCloudWebAt(
      '/acme',
      { ...WITH_WORKSPACES, account: JANE },
      (url) =>
        url.pathname === CLOUD_BUG_REPORT_PATH
          ? Promise.resolve(Response.json({}, { status: 503 }))
          : undefined,
    );
    await shownAt('/acme');
    await inTheApp();
    onTestFinished(installCloudBugReportSendToasts());
    const { operationId } = cloudBugReportSendManager.start({
      note: 'Synthetic report',
      consent: bugReportConsent([], {}),
      screenshot: null,
      images: [],
      recording: null,
      email: null,
      document: null,
      detailedDiagnostics: null,
    });
    onTestFinished(() => cloudBugReportSendManager.discard(operationId));
    const failure = { name: "Couldn't send the report" };
    expect(await screen.findByRole('dialog', failure)).toBeVisible();
    const file = await cloudBugReportSendManager.file(operationId)?.text();
    expect(file).toContain('Synthetic report');
    fake.account = DELETED_JANE;
    await act(() => queryClient.invalidateQueries());
    await deletedHeading();
    await waitFor(() => expect(screen.queryByRole('dialog', failure)).toBeNull());

    await userEvent.click(reactivateButton());
    await inTheApp();
    const restored = await screen.findByRole('dialog', failure);
    expect(within(restored).getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(
      within(restored).getByRole('button', { name: 'Download the report to send it another way' }),
    ).toBeVisible();
    expect(await cloudBugReportSendManager.file(operationId)?.text()).toBe(file);
    await userEvent.click(within(restored).getByRole('button', { name: 'Close toast' }));
    expect(cloudBugReportSendManager.file(operationId)).toBeUndefined();
  });

  test('clears the notices the app was showing', async () => {
    renderWithI18n(<BaseToaster />);
    const { fake, router, shownAt } = renderCloudWebAt('/acme', {
      ...WITH_WORKSPACES,
      account: JANE,
    });
    await shownAt('/acme');
    toast.show({
      title: 'Your changes to Acme were not saved.',
      tone: 'error',
      lifetime: { kind: 'until-closed' },
    });
    expect(await screen.findByText('Your changes to Acme were not saved.')).toBeTruthy();
    const dismissed = vi.fn();
    toast.show({
      title: 'Unsaved settings',
      lifetime: { kind: 'until-closed' },
      onDismiss: dismissed,
    });
    expect(await screen.findByRole('dialog', { name: 'Unsaved settings' })).toBeVisible();
    fake.account = DELETED_JANE;

    act(() => router.history.push('/beta'));

    await deletedHeading();
    await waitFor(() =>
      expect(screen.queryByText('Your changes to Acme were not saved.')).toBeNull(),
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Unsaved settings' })).toBeNull(),
    );
    expect(dismissed).not.toHaveBeenCalled();
  });

  test('retiring the window notices also drops ones queued before the toast host mounts', async () => {
    const dismissed = vi.fn();
    const id = toast.show({
      title: 'Unsaved settings waiting for the window',
      lifetime: { kind: 'until-closed' },
      onDismiss: dismissed,
    });
    onTestFinished(() => toast.clear(id));
    renderCloudWebAt('/', { ...WITH_WORKSPACES, account: DELETED_JANE });
    await deletedHeading();
    await act(async () => renderWithI18n(<BaseToaster />));
    act(() => toast.show({ title: 'A new window notice', tone: 'info' }));
    const notifications = screen.getByRole('region', { name: 'Notifications' });
    expect(
      await within(notifications).findByRole('dialog', { name: 'A new window notice' }),
    ).toBeVisible();
    expect(
      within(notifications).queryByRole('dialog', {
        name: 'Unsaved settings waiting for the window',
      }),
    ).toBeNull();
    expect(dismissed).not.toHaveBeenCalled();
  });
});
