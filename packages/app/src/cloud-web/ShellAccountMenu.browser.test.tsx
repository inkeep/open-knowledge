import type { SignOutAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { I18nProvider } from '@lingui/react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as browserUser, commands, page } from 'vitest/browser';
import {
  listCommentDrafts,
  openCommentDraftSession,
  saveCommentDraft,
} from '@/comments/comment-draft-repository';
import { BaseToaster } from '@/components/ui/base-toast';
import { waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { switchBrainScope } from '@/lib/brain-scope';
import { createQueryClient, queryClient } from '@/lib/data/query-client';
import { installSettingsApi, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { i18n } from '@/lib/i18n';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { toast } from '@/lib/toast';
import {
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import type { ShellRouterContext, ShellWindowKind } from './router-context';
import { ShellAccountMenu } from './ShellAccountMenu';

let installed: SettingsApiFake | undefined;
let client: QueryClient | undefined;

afterEach(async () => {
  try {
    await waitForToastRemovals();
  } finally {
    cleanup();
    toast.clearAll();
    switchBrainScope({ brainPath: null });
    vi.unstubAllGlobals();
    client?.clear();
    client = undefined;
    installed?.uninstall();
    installed = undefined;
  }
});

async function openMenu(
  accountId = 'account-ada',
  windowKind?: ShellWindowKind,
  name = 'Ada Lovelace',
  placement: 'inline' | 'drawer-foot' = 'inline',
) {
  installed = installSettingsApi();
  client = createQueryClient();
  const menu = (
    <ShellAccountMenu
      accountId={accountId}
      account={{ name, email: 'ada@example.com', image: null }}
      brainSignOut={null}
    />
  );
  const root = createRootRouteWithContext<Pick<ShellRouterContext, 'windowKind'>>()({
    component: () => (
      <ShellSidebarProvider>
        {placement === 'drawer-foot' ? (
          <div className="fixed start-2 bottom-2 w-56">{menu}</div>
        ) : (
          menu
        )}
      </ShellSidebarProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    context: windowKind === undefined ? {} : { windowKind },
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
        <BaseToaster />
      </QueryClientProvider>
    </I18nProvider>,
  );
  const trigger = await screen.findByRole('button', { name: /^Account menu for / });
  await userEvent.click(trigger);
  await screen.findByRole('menuitem', { name: 'Sign out' });
  return trigger;
}

describe('the account menu', () => {
  test('opens the first offered account page from Settings in a desktop window', async () => {
    await openMenu('account-ada', 'main');

    expect(screen.getByRole('menuitem', { name: 'Settings' }).getAttribute('href')).toBe(
      '/~/account/profile',
    );
  });

  test('has no Billing item, since Billing lives in the workspace settings', async () => {
    await openMenu();

    expect(screen.queryByRole('menuitem', { name: 'Billing' })).toBeNull();
  });

  test('has no Credits item, since the third-party notices live in the help menu', async () => {
    await openMenu();

    expect(screen.queryByRole('menuitem', { name: 'Credits' })).toBeNull();
  });

  test('opens next to its button and inside the screen from the foot of the sidebar drawer on a phone', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(393, 852);
    await expect.poll(() => window.matchMedia('(width < 48rem)').matches).toBe(true);
    const stylesheet = document.createElement('style');
    document.head.append(stylesheet);
    onTestFinished(() => stylesheet.remove());
    stylesheet.textContent = await commands.buildAppStylesheet();

    const trigger = await openMenu('account-ada', undefined, 'Ada Lovelace', 'drawer-foot');
    const menu = screen.getByRole('menu');
    await Promise.all(menu.getAnimations({ subtree: true }).map((animation) => animation.finished));
    let lastPlacement = '';
    await expect
      .poll(() => {
        const { left, top, width, height } = menu.getBoundingClientRect();
        const placement = `${left},${top},${width},${height}`;
        const settled = placement === lastPlacement;
        lastPlacement = placement;
        return settled;
      })
      .toBe(true);

    const box = menu.getBoundingClientRect();
    const anchor = trigger.getBoundingClientRect();
    const separation = Math.max(
      anchor.top - box.bottom,
      box.top - anchor.bottom,
      anchor.left - box.right,
      box.left - anchor.right,
    );
    expect(separation).toBeGreaterThanOrEqual(0);
    expect(separation).toBeLessThanOrEqual(12);
    expect({
      left: box.left >= 0,
      right: box.right <= window.innerWidth,
      top: box.top >= 0,
      bottom: box.bottom <= window.innerHeight,
    }).toEqual({ left: true, right: true, top: true, bottom: true });
  });
});

describe('signing out from the account menu', () => {
  test('stays on the page and offers Try again when the sign-out request cannot be sent', async () => {
    await openMenu();
    const navigations = catchPageNavigations();
    const routed = globalThis.fetch;
    const signOutRequests = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith('/auth/sign-out') ? signOutRequests() : routed(input, init),
      ),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    expect(await screen.findByText("You couldn't be signed out. Try again.")).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(signOutRequests).toHaveBeenCalledTimes(2));
    await waitForToastRemovals();
    expect(screen.getByText("You couldn't be signed out. Try again.")).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(signOutRequests).toHaveBeenCalledTimes(3));
    expect(navigations).toEqual([]);
  });

  test('a Try again kept from an earlier failure sends nothing while a newer sign-out is pending, and works once it settles', async () => {
    await openMenu();
    const navigations = catchPageNavigations();
    const routed = globalThis.fetch;
    const heldAnswer = Promise.withResolvers<Response>();
    let signOutRequests = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).endsWith('/auth/sign-out')) return routed(input, init);
        signOutRequests += 1;
        if (signOutRequests === 2) return heldAnswer.promise;
        throw new TypeError('Failed to fetch');
      }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    const earlierTryAgain = await screen.findByRole('button', { name: 'Try again' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Account menu for Ada Lovelace' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(signOutRequests).toBe(2);

    expect(screen.getByRole('button', { name: 'Try again' })).toBe(earlierTryAgain);
    await userEvent.click(earlierTryAgain);
    expect(signOutRequests).toBe(2);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull());

    heldAnswer.reject(new TypeError('Failed to fetch'));
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(signOutRequests).toBe(3));
    expect(navigations).toEqual([]);
  });

  test("ends this account's unfinished comments on this device, and keeps other accounts'", async () => {
    const scopeFor = (principalId: string) => ({
      backendId: window.location.origin,
      brainKey: 'wsp_acme',
      principalId,
      branch: 'main',
    });
    const draft = {
      id: crypto.randomUUID(),
      kind: 'reply' as const,
      docId: 'doc-id',
      threadId: 'thread',
      value: { body: 'Half a thought', mentions: [] },
    };
    await saveCommentDraft(await openCommentDraftSession(scopeFor('account-ada')), draft, null);
    await saveCommentDraft(await openCommentDraftSession(scopeFor('account-grace')), draft, null);
    const navigations = catchPageNavigations();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ success: true })),
    );

    await openMenu('account-ada');
    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await waitFor(() =>
      expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['push']),
    );

    expect(await listCommentDrafts(await openCommentDraftSession(scopeFor('account-ada')))).toEqual(
      [],
    );
    expect(
      await listCommentDrafts(await openCommentDraftSession(scopeFor('account-grace'))),
    ).toMatchObject([{ value: { body: 'Half a thought' } }]);
  });
});

describe('signing out from a desktop window', () => {
  test("with files still uploading, today's choice is offered on main's count, and the person's choice reaches main before the window leaves", async () => {
    const standIn = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: {
        signOutPending: () => ({ pending: 2, uploading: 1, online: true }),
        signOut: () => ({ kind: 'signed-out', serverConfirmed: true, uploadsKept: false }),
      },
    });
    await openMenu('account-ada', 'main');
    const navigations = catchPageNavigations();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Discard files' }));

    await waitFor(() => expect(navigations.map(({ url }) => new URL(url).pathname)).toEqual(['/']));
    expect(standIn.requests.signOut).toEqual([{ pending: 'discard' }]);
  });

  test('a Discard that main answers with the files kept after all is told on the page the window lands on', async () => {
    installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: {
        signOutPending: () => ({ pending: 2, uploading: 1, online: true }),
        signOut: () => ({ kind: 'signed-out', serverConfirmed: true, uploadsKept: true }),
      },
    });
    await openMenu('account-ada', 'main');
    const navigations = catchPageNavigations();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Discard files' }));
    await waitFor(() => expect(navigations.map(({ url }) => new URL(url).pathname)).toEqual(['/']));
    cleanup();
    onTestFinished(() => queryClient.clear());

    await openDesktopWindow({
      windowKind: 'main',
      prepare: (endpoint) => {
        endpoint.answerLocal('account.get', () => ({
          kind: 'signed_out',
          cloudOrigin: DESKTOP_CLOUD_SERVER,
        }));
        endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      },
    });

    expect(
      await screen.findByText(
        "Some files couldn't be discarded. They stay on this device and upload the next time you sign in with this account.",
      ),
    ).toBeVisible();
  });

  test("clears this account's comment drafts only once main confirms the sign-out, then leaves", async () => {
    const scope = {
      backendId: window.location.origin,
      brainKey: 'wsp_acme',
      principalId: 'account-ada',
      branch: 'main',
    };
    const draft = {
      id: crypto.randomUUID(),
      kind: 'reply' as const,
      docId: 'doc-id',
      threadId: 'thread',
      value: { body: 'Half a thought', mentions: [] },
    };
    await saveCommentDraft(await openCommentDraftSession(scope), draft, null);
    const confirmed = Promise.withResolvers<SignOutAnswer>();
    const standIn = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: {
        signOutPending: () => ({ pending: 0, uploading: 0, online: true }),
        signOut: () => confirmed.promise,
      },
    });
    await openMenu('account-ada', 'main');
    const navigations = catchPageNavigations();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await waitFor(() => expect(standIn.requests.signOut).toHaveLength(1));
    expect(await listCommentDrafts(await openCommentDraftSession(scope))).toMatchObject([
      { value: { body: 'Half a thought' } },
    ]);
    expect(navigations).toEqual([]);

    confirmed.resolve({ kind: 'signed-out', serverConfirmed: true, uploadsKept: false });

    await waitFor(() => expect(navigations.map(({ url }) => new URL(url).pathname)).toEqual(['/']));
    expect(await listCommentDrafts(await openCommentDraftSession(scope))).toEqual([]);
  });

  test('Stay signed in after the upload warning returns focus to the account menu', async () => {
    const standIn = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: { signOutPending: () => ({ pending: 1, uploading: 1, online: false }) },
    });
    const trigger = await openMenu('account-ada', 'main');

    await browserUser.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: "Some files haven't finished uploading",
    });
    await browserUser.click(within(dialog).getByRole('button', { name: 'Stay signed in' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await expect.poll(() => document.activeElement).toBe(trigger);
    expect(standIn.requests.signOut).toEqual([]);
  });
});

test.each(['ada@example.com', '  ADA@EXAMPLE.COM  ', 'Ada Lovelace'])(
  'shows the shell account email once inside the menu for name %s',
  async (name) => {
    await openMenu('account-ada', undefined, name);
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByText(/ada@example\.com/i)).toHaveLength(1);
    if (name === 'Ada Lovelace') {
      expect(within(menu).getByText(name)).toBeVisible();
    }
  },
);
