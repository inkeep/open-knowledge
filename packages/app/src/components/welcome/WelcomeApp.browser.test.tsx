import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { readLastWorkspace, rememberLastWorkspace } from '@/lib/last-open-brain';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { translateTextLikeChrome } from '@/test-utils/browser-translation.test-helper';
import {
  type DocumentNavigations,
  recordDocumentNavigations,
  resolvedHref,
} from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { loadTurnstile, type Turnstile } from './turnstile';
import { WelcomeApp } from './WelcomeApp';
import { readWelcomeQuery, resolveWelcomeArrival } from './welcome';

vi.mock('./turnstile', { spy: true });

const origin = location.origin;

function visit(search: string, hash = '') {
  history.replaceState(history.state, '', `/welcome${search}${hash}`);
}

type SocialStart = { provider: string; [key: string]: unknown };

function server(
  methods: unknown,
  start: (body: SocialStart) => Response = () =>
    Response.json({ url: 'https://idp.example.test/authorize?state=s', redirect: true }),
) {
  const starts: SocialStart[] = [];
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/auth/sign-in-methods')
      return methods instanceof Response ? methods : Response.json(methods);
    if (path === '/auth/sign-in/social') {
      const body = JSON.parse(String(init?.body)) as SocialStart;
      starts.push(body);
      return start(body);
    }
    throw new Error(`unexpected fetch ${path}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { starts, fetchMock };
}

const allMethods = { socialProviders: ['google', 'microsoft', 'github'], emailCode: false };

function renderWelcome() {
  return renderWithI18n(
    <TooltipProvider>
      <WelcomeApp />
    </TooltipProvider>,
  );
}

let accountApi: SettingsApiFake;
let navigations: DocumentNavigations;

beforeEach(() => {
  const runnerUrl = location.href;
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  navigations = recordDocumentNavigations();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  visit('');
  accountApi = installSettingsApi({ account: null });
});

afterEach(async () => {
  await cookieStore.delete({ name: 'better-auth.last_used_login_method', path: '/' });
  cleanup();
  accountApi.uninstall();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

function navigatedTo(href: string) {
  return navigations.urls().includes(resolvedHref(href));
}

type Answer = (init: RequestInit | undefined) => Response | Promise<Response>;

function cloudAuth(answers: Readonly<Record<string, Answer>>) {
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      const answer = answers[path];
      if (answer === undefined) throw new Error(`unexpected fetch ${path}`);
      requests.push(path);
      return answer(init);
    }),
  );
  return requests;
}

const unanswered: Answer = (init) =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });

function holdRequestDeadlines() {
  const deadlines: AbortController[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  return {
    expire() {
      for (const controller of deadlines)
        controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    },
  };
}

describe('WelcomeApp and the account data left in this browser', () => {
  test('a signed-in arrival replaces welcome with home and preserves account data', async () => {
    accountApi.account = SETTINGS_API_ACCOUNT;
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, 'ws_acme');
    server(allMethods);
    renderWelcome();
    await waitFor(() => expect(navigations.all).toEqual([{ type: 'replace', url: `${origin}/` }]));
    expect(accountApi.requests.map((request) => request.operation)).toEqual(['me.get']);
    expect(readLastWorkspace(SETTINGS_API_ACCOUNT.userId)).toBe('ws_acme');
    expect(screen.queryByRole('button', { name: 'Continue with Google' })).toBeNull();
  });

  test.each([
    ['?next=%2Facme%2Fwiki%2F%3Fview%3Dedit', '#/notes/plan', '/acme/wiki/?view=edit#/notes/plan'],
    ['?next=%2Facme%2Fwiki%23notes%2Foriginal', '#/notes/plan', '/acme/wiki#notes/original'],
    ['?invitation=inv%201&next=%2Facme%2Fwiki', '', '/invitations/inv%201'],
    ['?next=https%3A%2F%2Fevil.example%2F', '', '/'],
    ['?next=%2F%2Fevil.example%2F', '', '/'],
    ['?next=%2Fwelcome', '', '/'],
    ['?next=%2Fwelcome%2F%3Fnext%3D%252Fwelcome%23notes', '', '/'],
  ])('a signed-in arrival resumes %s safely', async (search, hash, destination) => {
    accountApi.account = SETTINGS_API_ACCOUNT;
    visit(search, hash);
    server(allMethods);
    renderWelcome();
    await waitFor(() =>
      expect(navigations.all).toEqual([{ type: 'replace', url: `${origin}${destination}` }]),
    );
  });

  test.each([
    '?switchAccount=true',
    '?error=access_denied',
    '?error=',
    '?notice=account-deleted',
    '?client_id=app&prompt=login&max_age=0&state=s',
    '?client_id=app&state=s',
    `?next=${encodeURIComponent('/auth/oauth2/authorize?client_id=app&prompt=login&max_age=0&state=s')}`,
  ])('a signed-in arrival keeps an intentional sign-in page for %s', async (search) => {
    accountApi.account = SETTINGS_API_ACCOUNT;
    visit(search);
    server(allMethods);
    renderWelcome();
    await screen.findByRole('button', { name: 'Continue with Google' });
    expect(navigations.urls()).toEqual([]);
    expect(accountApi.requests.map((request) => request.operation)).toEqual(['me.get']);
  });

  test('an explicit email step stays available to a signed-in visitor', async () => {
    accountApi.account = SETTINGS_API_ACCOUNT;
    visit('?method=email');
    server({ socialProviders: ['google'], emailCode: true });
    renderWelcome();
    await screen.findByRole('heading', { name: "What's your email?" });
    expect(navigations.urls()).toEqual([]);
  });

  test('a slow account decision keeps email and social sign-in from starting before arrival settles', async () => {
    accountApi.account = SETTINGS_API_ACCOUNT;
    const held = accountApi.hold('me.get');
    server({ ...allMethods, emailCode: true });
    renderWelcome();
    await act(async () => {
      await held.reached;
    });
    expect(screen.getByTestId('welcome-loading')).toBeTruthy();
    expect(within(screen.getByTestId('welcome')).queryAllByRole('button')).toEqual([]);
    held.release();
    await waitFor(() => expect(navigatedTo('/')).toBe(true));
    expect(within(screen.getByTestId('welcome')).queryAllByRole('button')).toEqual([]);
  });

  test('a signed-in arrival leaves even when sign-in methods have not answered', async () => {
    accountApi.account = SETTINGS_API_ACCOUNT;
    const requests = cloudAuth({ '/auth/sign-in-methods': unanswered });
    renderWelcome();
    await waitFor(() => expect(navigatedTo('/')).toBe(true));
    expect(requests).toEqual(['/auth/sign-in-methods']);
    expect(within(screen.getByTestId('welcome')).queryAllByRole('button')).toEqual([]);
  });

  test.each([
    ['signed in', SETTINGS_API_ACCOUNT],
    ['signed out', null],
  ] as const)(
    'a timed-out %s account answer cannot interrupt a new sign-in or clear data',
    async (_, account) => {
      resetPageAccountForTests();
      bindPageAccount(SETTINGS_API_ACCOUNT.userId);
      onTestFinished(resetPageAccountForTests);
      rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, 'ws_acme');
      accountApi.account = account;
      const held = accountApi.hold('me.get');
      server(allMethods);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      renderWelcome();
      const request = await held.reached;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      vi.useRealTimers();
      const google = await screen.findByRole('button', { name: 'Continue with Google' });
      expect(request.init.signal?.aborted).toBe(true);
      expect(navigations.urls()).toEqual([]);
      await userEvent.click(google);
      await waitFor(() =>
        expect(navigatedTo('https://idp.example.test/authorize?state=s')).toBe(true),
      );
      await act(async () => held.release());
      expect(navigations.urls()).toEqual(['https://idp.example.test/authorize?state=s']);
      expect(readLastWorkspace(SETTINGS_API_ACCOUNT.userId)).toBe('ws_acme');
    },
  );

  test('leaving welcome cancels a held account answer without navigating or clearing account data', async () => {
    accountApi.account = SETTINGS_API_ACCOUNT;
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, 'ws_acme');
    const held = accountApi.hold('me.get');
    server(allMethods);
    const page = renderWelcome();
    const request = await held.reached;
    await act(async () => {
      page.unmount();
      held.release();
    });
    expect(request.init.signal?.aborted).toBe(true);
    expect(navigations.urls()).toEqual([]);
    expect(readLastWorkspace(SETTINGS_API_ACCOUNT.userId)).toBe('ws_acme');
  });

  test('a signed-out arrival clears stale account data and offers sign-in without navigating', async () => {
    resetPageAccountForTests();
    bindPageAccount(SETTINGS_API_ACCOUNT.userId);
    onTestFinished(resetPageAccountForTests);
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, 'ws_acme');
    expect(readLastWorkspace(SETTINGS_API_ACCOUNT.userId)).toBe('ws_acme');
    server(allMethods);
    renderWelcome();
    await screen.findByRole('button', { name: 'Continue with Google' });
    expect(readLastWorkspace(SETTINGS_API_ACCOUNT.userId)).toBeNull();
    expect(navigations.urls()).toEqual([]);
  });

  test('a visit that finds the account still signed in clears nothing', async () => {
    accountApi.account = SETTINGS_API_ACCOUNT;
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, 'ws_acme');
    await resolveWelcomeArrival(
      window.location,
      readWelcomeQuery(window.location.search),
      new AbortController().signal,
    );
    expect(accountApi.requests.map((request) => request.operation)).toEqual(['me.get']);
    expect(readLastWorkspace(SETTINGS_API_ACCOUNT.userId)).toBe('ws_acme');
  });

  test('a read the server fails clears nothing', async () => {
    accountApi.account = SETTINGS_API_ACCOUNT;
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.userId, 'ws_acme');
    accountApi.failNext('me.get', { status: 503 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    server(allMethods);
    renderWelcome();
    await screen.findByRole('button', { name: 'Continue with Google' });
    expect(accountApi.requests.map((request) => request.operation)).toEqual(['me.get']);
    expect(readLastWorkspace(SETTINGS_API_ACCOUNT.userId)).toBe('ws_acme');
    expect(navigations.urls()).toEqual([]);
    expect(warn).toHaveBeenCalledWith('[welcome] account unavailable', expect.anything());
    warn.mockRestore();
  });
});

describe('WelcomeApp', () => {
  test('a Resources menu in the top end corner opens the Docs and Download app links', async () => {
    server(allMethods);
    renderWelcome();
    await screen.findByRole('button', { name: 'Continue with Google' });

    const trigger = screen.getByRole('button', { name: 'Resources' });
    const page = screen.getByRole('main').getBoundingClientRect();
    const corner = trigger.getBoundingClientRect();
    expect(page.right - corner.right).toBeLessThan(48);
    expect(corner.top - page.top).toBeLessThan(48);

    await userEvent.click(trigger);
    const resources = await screen.findByRole('navigation', { name: 'Resources' });
    expect(within(resources).getByRole('link', { name: 'Docs' })).not.toBeNull();
    expect(within(resources).getByRole('link', { name: 'Download app' })).not.toBeNull();
  });

  test.each([
    ['google', 'Google'],
    ['microsoft', 'Microsoft'],
    ['github', 'GitHub'],
    ['email-otp', 'email'],
  ])('describes the remembered %s method without changing the options', async (method, label) => {
    await cookieStore.set({ name: 'better-auth.last_used_login_method', value: method, path: '/' });
    server({ ...allMethods, emailCode: true });
    renderWelcome();
    const remembered = await screen.findByRole('button', { name: `Continue with ${label}` });
    await expect.element(remembered).toHaveAccessibleDescription('Last used in this browser');
    expect(screen.getAllByText('Last used')).toHaveLength(1);
    const signIn = within(screen.getByTestId('welcome'));
    expect(signIn.getAllByRole('button')).toEqual(
      ['Google', 'Microsoft', 'GitHub', 'email'].map((label) =>
        screen.getByRole('button', { name: `Continue with ${label}` }),
      ),
    );
    for (const button of signIn.getAllByRole('button')) await expect.element(button).toBeEnabled();
  });

  test.each(['', 'unknown', 'email-otp', 'github'])(
    'ignores an absent or unavailable remembered method: %s',
    async (method) => {
      if (method)
        await cookieStore.set({
          name: 'better-auth.last_used_login_method',
          value: method,
          path: '/',
        });
      server({ socialProviders: ['google'], emailCode: false });
      renderWelcome();
      const button = await screen.findByRole('button', { name: 'Continue with Google' });
      await expect.element(button).not.toHaveAccessibleDescription();
      expect(screen.queryByText('Last used')).toBeNull();
    },
  );

  test.each([
    '?invitation=inv-1',
    '?email=ada%40example.test',
    '?email=invalid',
    '?switchAccount=true',
  ])('hides the browser reminder on a visit for a specific account: %s', async (search) => {
    await cookieStore.set({
      name: 'better-auth.last_used_login_method',
      value: 'google',
      path: '/',
    });
    visit(search);
    server(allMethods);
    renderWelcome();
    const button = await screen.findByRole('button', { name: 'Continue with Google' });
    await expect.element(button).not.toHaveAccessibleDescription();
    expect(screen.queryByText('Last used')).toBeNull();
  });

  test('a failed attempt keeps the previous successful method', async () => {
    await cookieStore.set({
      name: 'better-auth.last_used_login_method',
      value: 'google',
      path: '/',
    });
    server(allMethods, () => new Response(null, { status: 503 }));
    renderWelcome();
    await userEvent.click(await screen.findByRole('button', { name: 'Continue with GitHub' }));
    await screen.findByRole('alert');
    await expect
      .element(screen.getByRole('button', { name: 'Continue with Google' }))
      .toHaveAccessibleDescription('Last used in this browser');
    await expect
      .element(screen.getByRole('button', { name: 'Continue with GitHub' }))
      .not.toHaveAccessibleDescription();
  });

  test('rereads the successful method when the browser restores the sign-in page', async () => {
    await cookieStore.set({
      name: 'better-auth.last_used_login_method',
      value: 'google',
      path: '/',
    });
    server(allMethods);
    renderWelcome();
    await screen.findByRole('button', { name: 'Continue with Google' });
    await cookieStore.set({
      name: 'better-auth.last_used_login_method',
      value: 'github',
      path: '/',
    });
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    await expect
      .element(screen.getByRole('button', { name: 'Continue with GitHub' }))
      .toHaveAccessibleDescription('Last used in this browser');
    await expect
      .element(screen.getByRole('button', { name: 'Continue with Google' }))
      .not.toHaveAccessibleDescription();
  });

  test('shows one button per provider the server enables, the heading and the legal links', async () => {
    server({ socialProviders: ['google', 'github', 'okta'], emailCode: false });
    renderWelcome();
    expect(await screen.findByTestId('welcome-google')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Continue to OpenKnowledge' })).toBeTruthy();
    expect(
      within(screen.getByTestId('welcome'))
        .getAllByRole('button')
        .map((button) => button.dataset.testid),
    ).toEqual(['welcome-google', 'welcome-github']);
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeTruthy();
    expect(screen.queryByTestId('welcome-microsoft')).toBeNull();
    expect(screen.queryByTestId('welcome-email-code')).toBeNull();
    expect(screen.getByTestId('welcome-terms').textContent).toBe(
      'By continuing, you agree to our Terms of Service and Privacy Policy.',
    );
    expect(screen.getByRole('link', { name: 'Terms of Service' }).getAttribute('href')).toBe(
      'https://openknowledge.com/legal/self-serve-terms',
    );
    expect(screen.getByRole('link', { name: 'Privacy Policy' }).getAttribute('href')).toBe(
      'https://openknowledge.com/legal/privacy-policy',
    );
  });

  test('shows Microsoft only when enabled, and the email option only when the server offers it', async () => {
    server({ socialProviders: ['microsoft'], emailCode: true });
    visit('?invitation=inv-1');
    renderWelcome();
    expect(await screen.findByTestId('welcome-microsoft')).toBeTruthy();
    expect(screen.queryByTestId('welcome-google')).toBeNull();
    await userEvent.click(screen.getByTestId('welcome-email-code'));
    await screen.findByTestId('welcome-email-address');
    expect(location.href).toBe(resolvedHref('/welcome?invitation=inv-1&method=email'));
    expect(navigations.urls()).toEqual([]);
  });

  test('starts each provider with the prefilled email as its hint and resumes the invitation', async () => {
    const { starts } = server(allMethods);
    visit('?invitation=inv%201&email=Ada%40Example.test');
    renderWelcome();
    expect((await screen.findByTestId('welcome-email')).textContent).toBe(
      'Continue with Ada@Example.test.',
    );
    for (const [index, provider] of ['google', 'microsoft', 'github'].entries()) {
      if (index > 0) {
        cleanup();
        renderWelcome();
      }
      await userEvent.click(await screen.findByTestId(`welcome-${provider}`));
      await waitFor(() => expect(starts).toHaveLength(index + 1));
    }
    expect(starts).toEqual(
      (['google', 'microsoft', 'github'] as const).map((provider) => ({
        provider,
        callbackURL: `${origin}/invitations/inv%201`,
        errorCallbackURL: `${origin}/welcome?invitation=inv+1&email=Ada%40Example.test&provider=${provider}`,
        loginHint: 'Ada@Example.test',
        ...(provider === 'github' ? { additionalParams: { login: 'Ada@Example.test' } } : {}),
      })),
    );
    await waitFor(() =>
      expect(navigatedTo('https://idp.example.test/authorize?state=s')).toBe(true),
    );
  });

  test('starts a sign-in that returns to the page and link it was opened from', async () => {
    const { starts } = server(allMethods);
    visit(`?next=${encodeURIComponent('/acme/wiki')}`, '#/?thread=t-1');
    renderWelcome();
    await userEvent.click(await screen.findByTestId('welcome-google'));
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]?.callbackURL).toBe(`${origin}/acme/wiki#/?thread=t-1`);
  });

  test('returns to the page a link named when the visitor retries after a failed sign-in', async () => {
    const { starts } = server(allMethods);
    visit(`?next=${encodeURIComponent('/acme/wiki/')}`, '#/notes/plan');
    renderWelcome();
    await userEvent.click(await screen.findByTestId('welcome-google'));
    await waitFor(() => expect(starts).toHaveLength(1));
    const failed = new URL(String(starts[0]?.errorCallbackURL));
    failed.searchParams.append('error', 'access_denied');
    cleanup();
    visit(failed.search, failed.hash);
    renderWelcome();
    expect((await screen.findByTestId('welcome-error')).textContent).toContain(
      'Sign-in was cancelled.',
    );
    await userEvent.click(await screen.findByTestId('welcome-google'));
    await waitFor(() => expect(starts).toHaveLength(2));
    expect(starts[1]?.callbackURL).toBe(`${origin}/acme/wiki/#/notes/plan`);
  });

  test('ignores an email parameter that is not an email address', async () => {
    const { starts } = server(allMethods);
    visit(`?email=${encodeURIComponent('<script>')}`);
    renderWelcome();
    await userEvent.click(await screen.findByTestId('welcome-google'));
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]).not.toHaveProperty('loginHint');
    expect(screen.queryByTestId('welcome-email')).toBeNull();
  });

  test.each([
    ['?error=access_denied&provider=google', 'Sign-in was cancelled.'],
    [
      `?error=access_denied&error_description=${encodeURIComponent('AADSTS90094: admin consent required')}&provider=microsoft`,
      "Your organization's administrator must approve OpenKnowledge",
    ],
    [
      '?error=consent_required&provider=microsoft',
      "Your organization's administrator must approve",
    ],
    [
      '?error=EMAIL_NOT_VERIFIED&provider=github',
      'Your GitHub account has no verified primary email',
    ],
    [
      '?error=EMAIL_NOT_VERIFIED&provider=microsoft',
      'Your Microsoft account has no verified email',
    ],
    ['?error=EMAIL_NOT_VERIFIED', 'This account has no verified email address.'],
    [
      '?error=SIGN_UP_CLOSED&provider=github',
      'New accounts are not open yet. If you were invited, sign in with the email address the invitation was sent to. Otherwise, ask a workspace administrator to invite you.',
    ],
    [
      '?error=account_not_linked&provider=github',
      'Your GitHub account has no verified primary email',
    ],
    ['?error=unable_to_get_user_info&provider=github', 'GitHub sign-in is unavailable right now.'],
    ['?error=state_mismatch&provider=google', 'Your sign-in session expired.'],
    ['?error=state_not_found', 'Your sign-in session expired.'],
    ['?error=something_new', 'Sign-in did not finish.'],
    ['?error=consent_required&provider=google', 'Sign-in did not finish.'],
  ])('maps the sign-in failure %s to its message', async (search, message) => {
    server(allMethods);
    visit(search);
    renderWelcome();
    expect((await screen.findByTestId('welcome-error')).textContent).toContain(message);
    expect(document.body.textContent).not.toContain('AADSTS');
  });

  test.each(['', '?mode=login', '?mode=signup', '?mode=login&invitation=inv-1'])(
    'shows one heading and no log-in or sign-up choice for %j',
    async (search) => {
      server(allMethods);
      visit(search);
      renderWelcome();
      expect(
        await screen.findByRole('heading', { name: 'Continue to OpenKnowledge' }),
      ).toBeTruthy();
      expect(screen.getAllByRole('heading')).toHaveLength(1);
      expect(screen.queryByText(/log in|sign up/i)).toBeNull();
    },
  );

  test('starts only once while a start is in flight, and re-enables after a back-forward restore', async () => {
    const { starts } = server(allMethods);
    renderWelcome();
    const google = await screen.findByTestId('welcome-google');
    await userEvent.click(google);
    await userEvent.click(google, { force: true });
    await userEvent.click(screen.getByTestId('welcome-github'), { force: true });
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    expect(starts.map((start) => start.provider)).toEqual(['google']);
    expect(google.getAttribute('aria-disabled')).toBe('true');
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    expect(google.getAttribute('aria-disabled')).toBe('true');
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    await waitFor(() => expect(google.getAttribute('aria-disabled')).not.toBe('true'));
    expect(screen.getByTestId('welcome-github').getAttribute('aria-disabled')).not.toBe('true');
    expect(accountApi.requests.map((request) => request.operation)).toEqual(['me.get']);
  });

  test.each([
    [{ socialProviders: [], emailCode: true }, 'welcome-email-code'],
    [{ socialProviders: [], emailCode: false }, 'welcome-status'],
  ] as const)('after a retry with %j, focus lands on %s', async (methods, focused) => {
    server(new Response(null, { status: 503 }));
    renderWelcome();
    await screen.findByTestId('welcome-unavailable');
    server(methods);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId(focused)));
    expect(accountApi.requests.map((request) => request.operation)).toEqual(['me.get']);
  });

  test('says the account was deleted when deleting it sent the browser here', async () => {
    visit('?notice=account-deleted');
    server(allMethods);
    renderWelcome();
    await screen.findByTestId('welcome-google');
    expect(screen.getAllByRole('status').map((status) => status.textContent)).toContain(
      'Your account was deleted.',
    );
  });

  test('says nothing about a deleted account on an ordinary visit', async () => {
    server(allMethods);
    renderWelcome();
    await screen.findByTestId('welcome-google');
    expect(screen.queryByText('Your account was deleted.')).toBeNull();
  });

  test('says so when the server enables no sign-in method', async () => {
    server({ socialProviders: [], emailCode: false });
    renderWelcome();
    const status = screen.getByTestId('welcome-status');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.textContent).toBe('');
    await waitFor(() =>
      expect(status.textContent).toBe('Sign-in is not available right now. Try again later.'),
    );
    expect(screen.getByTestId('welcome-status')).toBe(status);
    expect(screen.queryByTestId('welcome-google')).toBeNull();
  });

  test('reports a provider that could not start and stays on the page', async () => {
    server(allMethods, () => new Response(null, { status: 404 }));
    renderWelcome();
    await userEvent.click(await screen.findByTestId('welcome-github'));
    expect((await screen.findByTestId('welcome-error')).textContent).toContain(
      'GitHub sign-in is unavailable right now.',
    );
    expect(navigations.urls()).toEqual([]);
    expect(screen.getByTestId('welcome-github').hasAttribute('disabled')).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('welcome-github')));
    screen.getByTestId('welcome-google').focus();
    await userEvent.click(screen.getByTestId('welcome-github'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('welcome-github')));
  });

  test('offers a retry when the sign-in methods request never answers', async () => {
    const deadlines = holdRequestDeadlines();
    const requests = cloudAuth({ '/auth/sign-in-methods': unanswered });
    renderWelcome();
    expect(await screen.findByTestId('welcome-loading')).toBeTruthy();
    await waitFor(() => expect(requests).toEqual(['/auth/sign-in-methods']));
    deadlines.expire();
    expect(await screen.findByTestId('welcome-unavailable')).toBeTruthy();
    expect(screen.getByTestId('welcome-status').textContent).toContain(
      'OpenKnowledge could not be reached.',
    );
  });

  test('gives the providers back when a provider start never answers', async () => {
    const deadlines = holdRequestDeadlines();
    const requests = cloudAuth({
      '/auth/sign-in-methods': () => Response.json(allMethods),
      '/auth/sign-in/social': unanswered,
    });
    renderWelcome();
    await userEvent.click(await screen.findByTestId('welcome-google'));
    await waitFor(() => expect(requests).toContain('/auth/sign-in/social'));
    expect(screen.getByTestId('welcome-github').getAttribute('aria-disabled')).toBe('true');
    deadlines.expire();
    expect((await screen.findByTestId('welcome-error')).textContent).toContain(
      'Google sign-in is unavailable right now.',
    );
    expect(screen.getByTestId('welcome-google').getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.getByTestId('welcome-github').getAttribute('aria-disabled')).not.toBe('true');
    expect(navigations.urls()).toEqual([]);
  });

  test('keeps provider and chooser focus while the browser challenge renews', async () => {
    const renderWidget = vi.fn<Turnstile['render']>((_, options) => {
      options.callback('browser-token');
      return 'widget';
    });
    const reset = vi.fn<Turnstile['reset']>();
    vi.mocked(loadTurnstile).mockResolvedValueOnce({
      render: renderWidget,
      reset,
      remove: vi.fn(),
    });
    const { starts } = server(
      { socialProviders: ['google'], emailCode: true, turnstileSiteKey: 'site-key' },
      () => Response.json({ code: 'TURNSTILE_UNAVAILABLE' }, { status: 503 }),
    );
    renderWelcome();
    const google = await screen.findByTestId('welcome-google');
    await waitFor(() => expect(google.getAttribute('aria-disabled')).not.toBe('true'));
    google.focus();
    await userEvent.keyboard('{Enter}');

    expect((await screen.findByTestId('welcome-error')).textContent).toBe(
      'Sign-in is unavailable right now. Try again in a moment.',
    );
    await waitFor(() => expect(document.activeElement).toBe(google));
    expect(google.getAttribute('aria-disabled')).toBe('true');
    expect(reset).toHaveBeenCalledExactlyOnceWith('widget');
    await userEvent.keyboard('{Enter}');
    expect(starts).toHaveLength(1);

    await userEvent.click(screen.getByTestId('welcome-email-code'));
    await userEvent.click(await screen.findByTestId('welcome-other-options'));
    const restoredGoogle = await screen.findByTestId('welcome-google');
    expect(restoredGoogle.getAttribute('aria-disabled')).toBe('true');
    await waitFor(() => expect(document.activeElement).toBe(restoredGoogle));
  });

  test('keeps the URL error shown after a retry', async () => {
    server(new Response(null, { status: 503 }));
    visit('?error=access_denied&provider=google');
    renderWelcome();
    await screen.findByTestId('welcome-unavailable');
    expect(screen.getByTestId('welcome-error').textContent).toContain('Sign-in was cancelled.');
    server(allMethods);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('welcome-google')).toBeTruthy();
    expect(screen.getByTestId('welcome-error').textContent).toContain('Sign-in was cancelled.');
  });

  test('offers a retry when the sign-in methods cannot be loaded', async () => {
    const { fetchMock } = server(new Response(null, { status: 503 }));
    renderWelcome();
    await screen.findByTestId('welcome-unavailable');
    expect(screen.getByTestId('welcome-status').textContent).toContain(
      'OpenKnowledge could not be reached.',
    );
    expect(screen.queryByTestId('welcome-google')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Try again' })),
    );
    server(allMethods);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('welcome-google')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('welcome-google')));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

type EmailCodeCall = { path: string; body: Record<string, string> };

function emailCodeServer(
  answers: {
    send?: (body: Record<string, string>) => Response | Promise<Response>;
    verify?: (body: Record<string, string>) => Response | Promise<Response>;
    socialProviders?: readonly string[];
  } = {},
) {
  const calls: EmailCodeCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/auth/sign-in-methods')
        return Response.json({
          socialProviders: answers.socialProviders ?? ['google'],
          emailCode: true,
        });
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      calls.push({ path, body });
      if (path === '/auth/email-otp/send-verification-otp')
        return answers.send?.(body) ?? Response.json({ success: true });
      if (path === '/auth/sign-in/email-otp')
        return answers.verify?.(body) ?? Response.json({ token: 't', user: {} });
      throw new Error(`unexpected fetch ${path}`);
    }),
  );
  return calls;
}

async function sendCodeTo(email: string) {
  await userEvent.fill(await screen.findByTestId('welcome-email-address'), email);
  await userEvent.click(screen.getByTestId('welcome-send-code'));
  return screen.findByRole('heading', { name: 'Check your email' });
}

async function pasteCode(code: string) {
  const data = new DataTransfer();
  data.setData('text/plain', code);
  screen
    .getByTestId('welcome-code-0')
    .dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
  await waitFor(() => expect(enteredCode()).toBe(code.replace(/\D/g, '').slice(0, 6)));
}

const RESENT_NOTICE = 'We sent a new code. Codes from earlier emails no longer work.';

function storedText(storage: Storage): string {
  return Array.from({ length: storage.length }, (_, index) => {
    const key = storage.key(index) ?? '';
    return `${key}=${storage.getItem(key) ?? ''}`;
  }).join('\n');
}

function enteredCode() {
  return [0, 1, 2, 3, 4, 5]
    .map((index) => (screen.getByTestId(`welcome-code-${index}`) as HTMLInputElement).value)
    .join('');
}

describe('WelcomeApp email code', () => {
  test('a signed-in arrival preserves the email code this tab already sent', async () => {
    emailCodeServer();
    visit('?method=email&invitation=inv-1');
    const page = renderWelcome();
    await sendCodeTo('ada@example.test');
    page.unmount();
    accountApi.account = SETTINGS_API_ACCOUNT;
    renderWelcome();
    await screen.findByRole('heading', { name: 'Check your email' });
    expect(screen.getByTestId('welcome-code-sent-to').textContent).toBe(
      'Enter the code sent to ada@example.test',
    );
    expect(navigations.urls()).toEqual([]);
  });

  test('opens the email step prefilled from method=email, and goes back to the other options', async () => {
    emailCodeServer();
    visit('?method=email&email=ada%40example.test&invitation=inv-1');
    renderWelcome();
    expect(await screen.findByRole('heading', { name: "What's your email?" })).toBeTruthy();
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('ada@example.test');
    expect(screen.queryByTestId('welcome-google')).toBeNull();
    expect(screen.getByTestId('welcome-terms')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Other ways to continue' }));
    await waitFor(() =>
      expect(navigatedTo('/welcome?email=ada%40example.test&invitation=inv-1')).toBe(true),
    );
  });

  test('keeps focus when retrying a failed Turnstile script load', async () => {
    const scripts: HTMLScriptElement[] = [];
    const append = document.head.append.bind(document.head);
    vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
      for (const node of nodes) {
        if (
          node instanceof HTMLScriptElement &&
          node.src.startsWith('https://challenges.cloudflare.com/turnstile/v0/api.js')
        )
          scripts.push(node);
        else append(node);
      }
    });
    const renderWidget = vi.fn<Turnstile['render']>((_, options) => {
      options.callback('browser-token');
      return 'widget';
    });
    server({ socialProviders: ['google'], emailCode: true, turnstileSiteKey: 'site-key' });
    renderWelcome();
    await waitFor(() => expect(scripts).toHaveLength(1));
    act(() => scripts[0]?.dispatchEvent(new Event('error')));

    const status = await screen.findByText(/allow challenges\.cloudflare\.com/);
    const retry = screen.getByRole('button', { name: 'Try again' });
    retry.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(scripts).toHaveLength(2));
    expect(status.textContent).toBe('Checking your browser');
    expect(document.activeElement).toBe(status);

    vi.stubGlobal('turnstile', { render: renderWidget, reset: vi.fn(), remove: vi.fn() });
    act(() => scripts[1]?.dispatchEvent(new Event('load')));
    await waitFor(() => expect(status.textContent).toBe('Browser verified'));
    expect(renderWidget).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(status);
    const google = await screen.findByTestId('welcome-google');
    expect(google.getAttribute('aria-disabled')).not.toBe('true');
    expect(console.warn).toHaveBeenCalledWith('[welcome] Turnstile script failed', {
      reason: 'script-error',
    });
  });

  test('starts Turnstile during the session check and keeps it when choosing email', async () => {
    const sessionCheck = accountApi.hold('me.get');
    const renderWidget = vi.fn<Turnstile['render']>((_, options) => {
      options.callback('browser-token');
      return 'widget';
    });
    vi.mocked(loadTurnstile).mockResolvedValueOnce({
      render: renderWidget,
      remove: vi.fn(),
      reset: vi.fn(),
    });
    const { fetchMock } = server({
      socialProviders: ['google'],
      emailCode: true,
      turnstileSiteKey: 'site-key',
    });
    const search = `?mode=login&next=${encodeURIComponent('/acme/wiki/')}`;
    const hash = '#/notes/plan';
    visit(search, hash);
    renderWelcome();
    await sessionCheck.reached;
    await waitFor(() => expect(renderWidget).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('welcome-email-code')).toBeNull();
    expect(screen.queryByTestId('welcome-google')).toBeNull();
    sessionCheck.release();

    await userEvent.click(await screen.findByTestId('welcome-email-code'));
    expect((await screen.findByTestId('welcome-send-code')).hasAttribute('disabled')).toBe(false);
    const emailHref = resolvedHref(`/welcome${search}&method=email${hash}`);
    expect(location.href).toBe(emailHref);
    await userEvent.click(screen.getByRole('button', { name: 'Other ways to continue' }));
    expect(await screen.findByTestId('welcome-email-code')).toBeTruthy();
    const chooserHref = resolvedHref(`/welcome${search}${hash}`);
    expect(location.href).toBe(chooserHref);

    history.back();
    expect(await screen.findByTestId('welcome-email-address')).toBeTruthy();
    history.forward();
    expect(await screen.findByTestId('welcome-email-code')).toBeTruthy();
    expect(navigations.all).toEqual([
      { type: 'traverse', url: emailHref },
      { type: 'traverse', url: chooserHref },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(renderWidget).toHaveBeenCalledTimes(1);
  });

  test('keeps the email and code fields in place as browser verification changes', async () => {
    const renderWidget = vi.fn<Turnstile['render']>((host) => {
      const widget = document.createElement('div');
      widget.style.height = '140px';
      host.replaceChildren(widget);
      return 'widget';
    });
    const api: Turnstile = { render: renderWidget, remove: vi.fn(), reset: vi.fn() };
    vi.mocked(loadTurnstile).mockResolvedValueOnce(api).mockResolvedValueOnce(api);
    const requests = cloudAuth({
      '/auth/sign-in-methods': () =>
        Response.json({ socialProviders: [], emailCode: true, turnstileSiteKey: 'site-key' }),
      '/auth/email-otp/send-verification-otp': () => Response.json({ success: true }),
    });
    visit('?method=email');
    renderWelcome();

    const email = await screen.findByTestId('welcome-email-address');
    const send = screen.getByTestId('welcome-send-code');
    await waitFor(() => expect(renderWidget).toHaveBeenCalledTimes(1));
    const widget = renderWidget.mock.calls[0]?.[1];
    if (!widget) throw new Error('The sign-in widget did not render');
    const main = screen.getByRole('main');
    const top = (element: HTMLElement) =>
      element.getBoundingClientRect().top - main.getBoundingClientRect().top;
    const emailTop = top(email);
    const sendTop = top(send);
    expect(send.textContent).toBe('Send code');
    await userEvent.fill(email, 'invalid');
    await userEvent.keyboard('{Enter}');
    expect((await screen.findByTestId('welcome-email-error')).textContent).toBe(
      'Enter a valid email address.',
    );
    expect(requests).toEqual(['/auth/sign-in-methods']);
    await userEvent.fill(email, 'ada@example.test');
    expect(send.textContent).toBe('Checking your browser');
    act(() => widget.callback('send-token'));
    expect(top(email)).toBeCloseTo(emailTop, 0);
    expect(top(send)).toBeCloseTo(sendTop, 0);
    expect(send.hasAttribute('disabled')).toBe(false);

    await userEvent.click(send);
    const digit = await screen.findByTestId('welcome-code-0');
    const verify = screen.getByTestId('welcome-verify');
    const digitTop = top(digit);
    const verifyTop = top(verify);
    const resend = screen.getByRole('button', { name: 'Resend code' });
    expect(resend.getAttribute('aria-busy')).toBe('true');
    const resendStatus = screen.getByText('Checking your browser', {
      selector: 'form [role=status]',
    });
    expect(resendStatus.getBoundingClientRect().height).toBeGreaterThan(1);
    await pasteCode('123456');
    expect(verify.textContent).toBe('Checking your browser');
    act(() => widget['error-callback']('110200'));
    expect(console.warn).toHaveBeenCalledWith('[welcome] Turnstile widget failed', {
      reason: 'widget-error',
      code: '110200',
    });
    expect(top(digit)).toBeCloseTo(digitTop, 0);
    expect(top(verify)).toBeCloseTo(verifyTop, 0);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(renderWidget).toHaveBeenCalledTimes(2));
    expect(top(digit)).toBeCloseTo(digitTop, 0);
    expect(top(verify)).toBeCloseTo(verifyTop, 0);
  });

  test('cancels an in-flight email verification when returning to the chooser', async () => {
    const verificationStarted = Promise.withResolvers<AbortSignal>();
    const verificationReply = Promise.withResolvers<Response>();
    cloudAuth({
      '/auth/sign-in-methods': () => Response.json({ socialProviders: [], emailCode: true }),
      '/auth/email-otp/send-verification-otp': () => Response.json({ success: true }),
      '/auth/sign-in/email-otp': (init) => {
        if (init?.signal) verificationStarted.resolve(init.signal);
        return verificationReply.promise;
      },
    });
    renderWelcome();
    await userEvent.click(await screen.findByTestId('welcome-email-code'));
    await sendCodeTo('ada@example.test');
    await pasteCode('123456');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    const signal = await verificationStarted.promise;

    history.back();
    expect(await screen.findByTestId('welcome-email-code')).toBeTruthy();
    expect(signal.aborted).toBe(true);
    const chooserNavigation = { type: 'traverse', url: resolvedHref('/welcome') };
    await act(async () => {
      verificationReply.resolve(Response.json({ token: 't', user: {} }));
    });
    expect(navigations.all).toEqual([chooserNavigation]);
  });

  test('keeps the page a link named when the visitor goes back to the other options', async () => {
    emailCodeServer();
    visit(`?next=${encodeURIComponent('/acme/wiki/')}&method=email`, '#/notes/plan');
    renderWelcome();
    await userEvent.click(await screen.findByRole('button', { name: 'Other ways to continue' }));
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref(`/welcome?next=${encodeURIComponent('/acme/wiki/')}#/notes/plan`),
      ),
    );
  });

  test('keeps a log-in link as it was on the way back', async () => {
    emailCodeServer();
    visit('?method=email&mode=login');
    renderWelcome();
    await userEvent.click(await screen.findByRole('button', { name: 'Other ways to continue' }));
    await waitFor(() => expect(navigatedTo('/welcome?mode=login')).toBe(true));
  });

  test('shows the chooser when method=email is asked for but the server does not offer it', async () => {
    server({ socialProviders: ['google'], emailCode: false });
    visit('?method=email');
    renderWelcome();
    expect(await screen.findByTestId('welcome-google')).toBeTruthy();
    expect(screen.queryByTestId('welcome-email-address')).toBeNull();
  });

  test('refuses an invalid email before sending and reports a send rate limit', async () => {
    const calls = emailCodeServer({
      send: () => Response.json({ message: 'Too many requests.' }, { status: 429 }),
    });
    visit('?method=email');
    renderWelcome();
    await userEvent.fill(await screen.findByTestId('welcome-email-address'), 'not-an-email');
    await userEvent.click(screen.getByTestId('welcome-send-code'));
    expect((await screen.findByTestId('welcome-email-error')).textContent).toBe(
      'Enter a valid email address.',
    );
    const address = screen.getByTestId('welcome-email-address');
    expect(document.activeElement).toBe(address);
    expect(address.getAttribute('aria-describedby')).toBe(
      screen.getByTestId('welcome-email-error').id,
    );
    expect(address.getAttribute('dir')).toBe('ltr');
    expect(calls).toEqual([]);
    await userEvent.fill(screen.getByTestId('welcome-email-address'), 'ada@example.test');
    expect(screen.queryByTestId('welcome-email-error')).toBeNull();
    await userEvent.click(screen.getByTestId('welcome-send-code'));
    await waitFor(() =>
      expect(screen.getByTestId('welcome-email-error').textContent).toBe(
        'Too many requests. Wait a minute before asking for another code.',
      ),
    );
    expect(calls).toEqual([
      {
        path: '/auth/email-otp/send-verification-otp',
        body: { email: 'ada@example.test', type: 'sign-in' },
      },
    ]);
  });

  test('says when the next code can be requested once the address has had too many codes', async () => {
    const retryAfterSeconds = 1_200;
    emailCodeServer({
      send: () =>
        Response.json(
          {
            code: 'EMAIL_CODE_SEND_LIMIT_REACHED',
            message: 'Too many sign-in codes for this email',
          },
          { status: 429, headers: { 'X-Retry-After': String(retryAfterSeconds) } },
        ),
    });
    visit('?method=email&email=ada%40example.test');
    renderWelcome();
    const sentFrom = Date.now();
    await userEvent.click(await screen.findByTestId('welcome-send-code'));
    const error = await screen.findByTestId('welcome-email-error');
    const answeredBy = Date.now();
    const shortTime = new Intl.DateTimeFormat('en', { timeStyle: 'short' });
    const wholeMinuteAtOrAfter = (at: number) => Math.ceil(at / 60_000) * 60_000;
    const possible = [sentFrom, answeredBy].map(
      (at) =>
        `Too many codes. Try again at ${shortTime.format(wholeMinuteAtOrAfter(at + retryAfterSeconds * 1000))}.`,
    );
    expect(possible).toContain(error.textContent);
    expect(screen.getByRole('heading', { name: "What's your email?" })).toBeTruthy();
  });

  test('says the code could not be sent when the mail service refuses it, and sends on a retry', async () => {
    const sends = [Response.json({ code: 'EMAIL_CODE_NOT_SENT' }, { status: 503 })];
    emailCodeServer({ send: () => sends.shift() ?? Response.json({ success: true }) });
    visit('?method=email&email=ada%40example.test');
    renderWelcome();
    await userEvent.click(await screen.findByTestId('welcome-send-code'));
    await waitFor(() =>
      expect(screen.getByTestId('welcome-email-error').textContent).toBe(
        "We couldn't send a code. Try again.",
      ),
    );
    await userEvent.click(screen.getByTestId('welcome-send-code'));
    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeTruthy();
  });

  test('pastes the code into all six boxes, verifies it and resumes the invitation', async () => {
    const calls = emailCodeServer();
    visit('?method=email&invitation=inv-1');
    renderWelcome();
    await sendCodeTo('ada@example.test');
    expect(screen.getByTestId('welcome-code-sent-to').textContent).toBe(
      'Enter the code sent to ada@example.test',
    );
    expect(screen.getByTestId('welcome-verify').hasAttribute('disabled')).toBe(true);
    await pasteCode('Code: 123 456');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    await waitFor(() => expect(navigatedTo(`${origin}/invitations/inv-1`)).toBe(true));
    expect(calls.at(-1)).toEqual({
      path: '/auth/sign-in/email-otp',
      body: {
        email: 'ada@example.test',
        otp: '123456',
        callbackURL: `${origin}/invitations/inv-1`,
      },
    });
  });

  test('returns to the comment thread a link named after a code sign-in', async () => {
    const calls = emailCodeServer();
    visit(
      `?next=${encodeURIComponent('/acme/wiki')}&method=email&email=ada%40example.test`,
      '#/?thread=t-1',
    );
    renderWelcome();
    await screen.findByTestId('welcome-email-address');
    await userEvent.click(screen.getByTestId('welcome-send-code'));
    await screen.findByRole('heading', { name: 'Check your email' });
    await pasteCode('123456');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    const resume = `${origin}/acme/wiki#/?thread=t-1`;
    await waitFor(() => expect(navigatedTo(resume)).toBe(true));
    expect(calls.at(-1)?.body.callbackURL).toBe(resume);
  });

  test('carries a Desktop sign-in request through the code verification', async () => {
    const calls = emailCodeServer();
    visit(
      '?client_id=ok-desktop&code_challenge=desk-challenge&state=s&method=email&email=desk%40example.test',
    );
    renderWelcome();
    await screen.findByTestId('welcome-email-address');
    await userEvent.click(screen.getByTestId('welcome-send-code'));
    await screen.findByRole('heading', { name: 'Check your email' });
    for (const [index, digit] of [...'654321'].entries())
      await userEvent.fill(screen.getByTestId(`welcome-code-${index}`), digit);
    expect(enteredCode()).toBe('654321');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    const resume = `${origin}/auth/oauth2/authorize?client_id=ok-desktop&code_challenge=desk-challenge&state=s`;
    await waitFor(() => expect(navigatedTo(resume)).toBe(true));
    expect(calls.at(-1)?.body).toEqual({
      email: 'desk@example.test',
      otp: '654321',
      callbackURL: resume,
    });
  });

  test('explains a wrong, expired or exhausted code and resends a new one', async () => {
    const refusals = [
      Response.json({ code: 'INVALID_OTP' }, { status: 400 }),
      Response.json({ code: 'OTP_EXPIRED' }, { status: 400 }),
      Response.json({ code: 'TOO_MANY_ATTEMPTS' }, { status: 403 }),
      Response.json({ message: 'Too many requests.' }, { status: 429 }),
      Response.json({ code: 'SIGN_UP_CLOSED' }, { status: 403 }),
    ];
    const calls = emailCodeServer({
      verify: () => refusals.shift() ?? Response.json({ code: 'SURPRISE' }, { status: 500 }),
    });
    visit('?method=email');
    renderWelcome();
    await sendCodeTo('ada@example.test');
    const attempt = async (message: string) => {
      await pasteCode('111111');
      await userEvent.click(screen.getByTestId('welcome-verify'));
      await waitFor(() =>
        expect(screen.getByTestId('welcome-email-error').textContent).toBe(message),
      );
    };
    await attempt('That code is not correct. Check the email and try again.');
    expect(enteredCode()).toBe('');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('welcome-code-0')));
    expect(screen.getByTestId('welcome-code').getAttribute('dir')).toBe('ltr');
    expect(screen.getByTestId('welcome-code-0').getAttribute('aria-describedby')).toBe(
      screen.getByTestId('welcome-email-error').id,
    );
    const resend = async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Resend code' }));
      expect(await screen.findByText(RESENT_NOTICE)).toBeTruthy();
      expect(screen.queryByTestId('welcome-email-error')).toBeNull();
      expect(enteredCode()).toBe('');
    };
    await attempt('That code has expired. Resend a new code.');
    expect(enteredCode()).toBe('111111');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('welcome-code-0')));
    await resend();
    await attempt('Too many attempts. Resend a new code.');
    await resend();
    await attempt('Too many requests. Wait a minute, then try again.');
    await userEvent.fill(screen.getByTestId('welcome-code-5'), '2');
    expect(screen.queryByTestId('welcome-email-error')).toBeNull();
    await attempt(
      'New accounts are not open yet. If you were invited, sign in with the email address the invitation was sent to. Otherwise, ask a workspace administrator to invite you.',
    );
    await attempt('Sign-in did not finish. Please try again.');
    await resend();
    expect(
      calls.filter((call) => call.path === '/auth/email-otp/send-verification-otp'),
    ).toHaveLength(4);
    expect(navigations.urls()).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Use a different email' }));
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('ada@example.test');
  });

  test.each([
    {
      socialProviders: ['google', 'microsoft', 'github'],
      message:
        'Too many attempts for this email. Try again in about an hour, or continue with Google, Microsoft, or GitHub.',
      buttons: ['welcome-google', 'welcome-microsoft', 'welcome-github'],
    },
    {
      socialProviders: ['google'],
      message:
        'Too many attempts for this email. Try again in about an hour, or continue with Google.',
      buttons: ['welcome-google'],
    },
    {
      socialProviders: [],
      message: 'Too many attempts for this email. Try again in about an hour.',
      buttons: [],
    },
  ])(
    'explains an address lockout without offering a resend, naming $socialProviders',
    async ({ socialProviders, message, buttons }) => {
      const calls = emailCodeServer({
        socialProviders,
        verify: () => Response.json({ code: 'EMAIL_CODE_LIMIT_REACHED' }, { status: 429 }),
      });
      visit('?method=email');
      renderWelcome();
      await sendCodeTo('ada@example.test');
      await pasteCode('111111');
      await userEvent.click(screen.getByTestId('welcome-verify'));
      await waitFor(() =>
        expect(screen.getByTestId('welcome-email-error').textContent).toBe(message),
      );
      expect(screen.queryByRole('button', { name: 'Resend code' })).toBeNull();
      expect(screen.queryByText("Didn't get it?", { exact: false })).toBeNull();
      const lockout = screen.getByTestId('welcome-email-error');
      await waitFor(() => expect(document.activeElement).toBe(lockout));
      const verify = screen.getByTestId('welcome-verify');
      expect(verify.getAttribute('aria-disabled')).toBe('true');
      expect(verify.getAttribute('aria-describedby')).toBe(lockout.id);
      await userEvent.click(verify, { force: true });
      expect(calls.filter((call) => call.path === '/auth/sign-in/email-otp')).toHaveLength(1);
      expect(
        Array.from(
          screen.getByTestId('welcome-locked-providers').querySelectorAll('button'),
          (button) => button.dataset.testid,
        ),
      ).toEqual(buttons);
      await userEvent.fill(screen.getByTestId('welcome-code-5'), '2');
      expect(screen.getByTestId('welcome-email-error').textContent).toBe(message);
    },
  );

  test.each([
    ['OTP_EXPIRED', 'That code has expired. Resend a new code.'],
    ['TOO_MANY_ATTEMPTS', 'Too many attempts. Resend a new code.'],
  ])('does not verify a %s code again until a new code is sent', async (refusal, message) => {
    const answers = [Response.json({ code: refusal }, { status: 400 })];
    const calls = emailCodeServer({
      verify: () => answers.shift() ?? Response.json({ token: 't', user: {} }),
    });
    const verifications = () => calls.filter((call) => call.path === '/auth/sign-in/email-otp');
    visit('?method=email&invitation=inv-1');
    renderWelcome();
    await sendCodeTo('ada@example.test');
    await pasteCode('111111');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    await waitFor(() =>
      expect(screen.getByTestId('welcome-email-error').textContent).toBe(message),
    );
    const verify = screen.getByTestId('welcome-verify');
    await userEvent.click(verify, { force: true });
    expect(verifications()).toHaveLength(1);
    expect(verify.getAttribute('aria-disabled')).toBe('true');
    expect(verify.getAttribute('aria-describedby')).toBe(
      screen.getByTestId('welcome-email-error').id,
    );
    await userEvent.fill(screen.getByTestId('welcome-code-5'), '2');
    await userEvent.keyboard('{Enter}');
    expect(verifications()).toHaveLength(1);
    expect(screen.getByTestId('welcome-email-error').textContent).toBe(message);
    await userEvent.click(screen.getByRole('button', { name: 'Resend code' }));
    expect(await screen.findByText(RESENT_NOTICE)).toBeTruthy();
    await pasteCode('222222');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    await waitFor(() => expect(navigatedTo(`${origin}/invitations/inv-1`)).toBe(true));
    expect(verifications().map((call) => call.body.otp)).toEqual(['111111', '222222']);
  });

  test('a page restored from the back-forward cache after a code sign-in can be used again', async () => {
    emailCodeServer();
    visit('?method=email&invitation=inv-1');
    renderWelcome();
    await sendCodeTo('ada@example.test');
    await pasteCode('123456');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    await waitFor(() => expect(navigatedTo(`${origin}/invitations/inv-1`)).toBe(true));
    const firstBox = screen.getByTestId('welcome-code-0');
    expect(firstBox.hasAttribute('disabled')).toBe(true);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    expect(firstBox.hasAttribute('disabled')).toBe(true);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    await waitFor(() => expect(firstBox.hasAttribute('disabled')).toBe(false));
    expect(enteredCode()).toBe('');
    expect(screen.getByRole('button', { name: 'Resend code' }).hasAttribute('disabled')).toBe(
      false,
    );
    expect(
      screen.getByRole('button', { name: 'Use a different email' }).hasAttribute('disabled'),
    ).toBe(false);
    expect(screen.queryByTestId('welcome-email-error')).toBeNull();
  });

  test('keeps the code step through a reload of the tab, and signs in with the code already sent', async () => {
    const calls = emailCodeServer();
    visit('?method=email&invitation=inv-1');
    const page = renderWelcome();
    await sendCodeTo('ada@example.test');
    page.unmount();
    renderWelcome();
    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeTruthy();
    expect(screen.getByTestId('welcome-code-sent-to').textContent).toBe(
      'Enter the code sent to ada@example.test',
    );
    await pasteCode('123456');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    await waitFor(() => expect(navigatedTo(`${origin}/invitations/inv-1`)).toBe(true));
    expect(calls).toEqual([
      {
        path: '/auth/email-otp/send-verification-otp',
        body: { email: 'ada@example.test', type: 'sign-in' },
      },
      {
        path: '/auth/sign-in/email-otp',
        body: {
          email: 'ada@example.test',
          otp: '123456',
          callbackURL: `${origin}/invitations/inv-1`,
        },
      },
    ]);
  });

  test('keeps the address in this tab only, so a new tab starts at the email step', async () => {
    emailCodeServer();
    visit('?method=email');
    const page = renderWelcome();
    await sendCodeTo('ada@example.test');
    expect(storedText(sessionStorage)).toContain('ada@example.test');
    expect(storedText(localStorage)).not.toContain('ada@example.test');
    page.unmount();
    sessionStorage.clear();
    renderWelcome();
    expect(await screen.findByRole('heading', { name: "What's your email?" })).toBeTruthy();
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('');
  });

  test('starts at the email step on a reload after the code signed in', async () => {
    emailCodeServer();
    visit('?method=email&invitation=inv-1');
    const page = renderWelcome();
    await sendCodeTo('ada@example.test');
    expect(storedText(sessionStorage)).toContain('ada@example.test');
    await pasteCode('123456');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    await waitFor(() => expect(navigatedTo(`${origin}/invitations/inv-1`)).toBe(true));
    page.unmount();
    renderWelcome();
    expect(await screen.findByRole('heading', { name: "What's your email?" })).toBeTruthy();
    expect(storedText(sessionStorage)).not.toContain('ada@example.test');
  });

  test('starts at the email step on a reload after the visitor chose a different email', async () => {
    emailCodeServer();
    visit('?method=email');
    const page = renderWelcome();
    await sendCodeTo('ada@example.test');
    expect(storedText(sessionStorage)).toContain('ada@example.test');
    await userEvent.click(screen.getByRole('button', { name: 'Use a different email' }));
    page.unmount();
    renderWelcome();
    expect(await screen.findByRole('heading', { name: "What's your email?" })).toBeTruthy();
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('');
    expect(storedText(sessionStorage)).not.toContain('ada@example.test');
  });

  test('starts at the email step on a reload after a send the mail service refused', async () => {
    emailCodeServer({
      send: () => Response.json({ code: 'EMAIL_CODE_NOT_SENT' }, { status: 503 }),
    });
    visit('?method=email');
    const page = renderWelcome();
    await userEvent.fill(await screen.findByTestId('welcome-email-address'), 'ada@example.test');
    await userEvent.click(screen.getByTestId('welcome-send-code'));
    await waitFor(() =>
      expect(screen.getByTestId('welcome-email-error').textContent).toBe(
        "We couldn't send a code. Try again.",
      ),
    );
    page.unmount();
    renderWelcome();
    expect(await screen.findByRole('heading', { name: "What's your email?" })).toBeTruthy();
    expect(storedText(sessionStorage)).not.toContain('ada@example.test');
  });

  test('starts at the email step on a reload after the code expired', async () => {
    emailCodeServer({ verify: () => Response.json({ code: 'OTP_EXPIRED' }, { status: 400 }) });
    visit('?method=email');
    const page = renderWelcome();
    await sendCodeTo('ada@example.test');
    await pasteCode('111111');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    await waitFor(() =>
      expect(screen.getByTestId('welcome-email-error').textContent).toBe(
        'That code has expired. Resend a new code.',
      ),
    );
    page.unmount();
    renderWelcome();
    expect(await screen.findByRole('heading', { name: "What's your email?" })).toBeTruthy();
    expect(storedText(sessionStorage)).not.toContain('ada@example.test');
  });

  test('keeps the code step on a reload after a wrong code', async () => {
    emailCodeServer({ verify: () => Response.json({ code: 'INVALID_OTP' }, { status: 400 }) });
    visit('?method=email');
    const page = renderWelcome();
    await sendCodeTo('ada@example.test');
    await pasteCode('111111');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    await waitFor(() =>
      expect(screen.getByTestId('welcome-email-error').textContent).toBe(
        'That code is not correct. Check the email and try again.',
      ),
    );
    page.unmount();
    renderWelcome();
    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeTruthy();
    expect(screen.getByTestId('welcome-code-sent-to').textContent).toBe(
      'Enter the code sent to ada@example.test',
    );
  });

  test('starts at the email step for the address a link names, not the one the code went to', async () => {
    emailCodeServer();
    visit('?method=email');
    const page = renderWelcome();
    await sendCodeTo('ada@example.test');
    page.unmount();
    visit('?method=email&email=bea%40example.test');
    renderWelcome();
    expect(await screen.findByRole('heading', { name: "What's your email?" })).toBeTruthy();
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('bea@example.test');
  });

  test.each([
    ['Continue with email', 'welcome-email-code'],
    ['Continue with Google', 'welcome-google'],
  ])(
    'forgets the code this tab sent when the visitor picks %s from the options',
    async (_choice, option) => {
      emailCodeServer();
      visit('?method=email');
      const page = renderWelcome();
      await sendCodeTo('ada@example.test');
      expect(storedText(sessionStorage)).toContain('ada@example.test');
      page.unmount();
      server({ socialProviders: ['google'], emailCode: true });
      visit('');
      renderWelcome();
      await userEvent.click(await screen.findByTestId(option));
      expect(storedText(sessionStorage)).not.toContain('ada@example.test');
    },
  );

  test('lets the visitor send again when a code send never answers', async () => {
    const deadlines = holdRequestDeadlines();
    const requests = cloudAuth({
      '/auth/sign-in-methods': () => Response.json({ socialProviders: [], emailCode: true }),
      '/auth/email-otp/send-verification-otp': unanswered,
    });
    visit('?method=email&email=ada%40example.test');
    renderWelcome();
    await userEvent.click(await screen.findByTestId('welcome-send-code'));
    await waitFor(() => expect(requests).toContain('/auth/email-otp/send-verification-otp'));
    expect(screen.getByTestId('welcome-send-code').hasAttribute('disabled')).toBe(true);
    deadlines.expire();
    await waitFor(() =>
      expect(screen.getByTestId('welcome-email-error').textContent).toBe(
        'We could not send a code right now. Try again in a moment.',
      ),
    );
    expect(screen.getByTestId('welcome-send-code').hasAttribute('disabled')).toBe(false);
  });

  test('lets the visitor try again when a code verification never answers', async () => {
    const deadlines = holdRequestDeadlines();
    const requests = cloudAuth({
      '/auth/sign-in-methods': () => Response.json({ socialProviders: [], emailCode: true }),
      '/auth/email-otp/send-verification-otp': () => Response.json({ success: true }),
      '/auth/sign-in/email-otp': unanswered,
    });
    visit('?method=email&email=ada%40example.test');
    renderWelcome();
    await userEvent.click(await screen.findByTestId('welcome-send-code'));
    await screen.findByRole('heading', { name: 'Check your email' });
    await pasteCode('123456');
    await userEvent.click(screen.getByTestId('welcome-verify'));
    await waitFor(() => expect(requests).toContain('/auth/sign-in/email-otp'));
    expect(screen.getByTestId('welcome-code-0').hasAttribute('disabled')).toBe(true);
    deadlines.expire();
    await waitFor(() =>
      expect(screen.getByTestId('welcome-email-error').textContent).toBe(
        'Sign-in did not finish. Please try again.',
      ),
    );
    expect(screen.getByTestId('welcome-code-0').hasAttribute('disabled')).toBe(false);
    expect(screen.getByTestId('welcome-verify').hasAttribute('disabled')).toBe(false);
    expect(screen.getByRole('button', { name: 'Resend code' }).hasAttribute('disabled')).toBe(
      false,
    );
    expect(navigations.urls()).toEqual([]);
  });

  test('moves between the code boxes with Backspace and the arrow keys', async () => {
    emailCodeServer();
    visit('?method=email');
    renderWelcome();
    await sendCodeTo('ada@example.test');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('welcome-code-0')));
    await userEvent.keyboard('123');
    expect(enteredCode()).toBe('123');
    expect(document.activeElement).toBe(screen.getByTestId('welcome-code-3'));
    await userEvent.keyboard('{Backspace}');
    expect(enteredCode()).toBe('12');
    expect(document.activeElement).toBe(screen.getByTestId('welcome-code-2'));
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(document.activeElement).toBe(screen.getByTestId('welcome-code-0'));
    await userEvent.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(screen.getByTestId('welcome-code-0'));
    await userEvent.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(screen.getByTestId('welcome-code-1'));
    await userEvent.keyboard('9');
    expect(enteredCode()).toBe('19');
    expect(document.activeElement).toBe(screen.getByTestId('welcome-code-2'));
  });

  test('reports a failed send, fills all boxes from one autofill, and keeps a resend on the code step', async () => {
    let releaseResend: (response: Response) => void = () => {};
    const sends: Response[] = [new Response(null, { status: 500 })];
    emailCodeServer({
      send: () => {
        const queued = sends.shift();
        if (queued !== undefined) return queued;
        const { promise, resolve } = Promise.withResolvers<Response>();
        releaseResend = resolve;
        return promise;
      },
    });
    visit('?method=email&email=ada%40example.test');
    renderWelcome();
    await userEvent.click(await screen.findByTestId('welcome-send-code'));
    await waitFor(() =>
      expect(screen.getByTestId('welcome-email-error').textContent).toBe(
        'We could not send a code right now. Try again in a moment.',
      ),
    );
    sends.push(Response.json({ success: true }));
    await userEvent.click(screen.getByTestId('welcome-send-code'));
    await screen.findByRole('heading', { name: 'Check your email' });
    await userEvent.fill(screen.getByTestId('welcome-code-0'), '987654');
    expect(enteredCode()).toBe('987654');
    await userEvent.click(screen.getByRole('button', { name: 'Resend code' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Use a different email' }).hasAttribute('disabled'),
      ).toBe(true),
    );
    releaseResend(Response.json({ success: true }));
    expect(await screen.findByText(RESENT_NOTICE)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Check your email' })).toBeTruthy();
  });
});

describe('WelcomeApp after the browser translates the page', () => {
  test('a provider button shows its spinner when clicked', async () => {
    const requests = cloudAuth({
      '/auth/sign-in-methods': () => Response.json(allMethods),
      '/auth/sign-in/social': unanswered,
    });
    renderWelcome();
    const google = await screen.findByTestId('welcome-google');
    translateTextLikeChrome(screen.getByTestId('welcome'));
    await userEvent.click(google);
    await waitFor(() => expect(requests).toContain('/auth/sign-in/social'));
    await waitFor(() => expect(google.getAttribute('aria-busy')).toBe('true'));
    expect(google.isConnected).toBe(true);
    expect(within(google).getByRole('status', { name: 'Loading' })).toBeTruthy();
    expect(google.textContent).toBe('Continue with Google');
  });

  test('the send and verify buttons show their spinners when clicked', async () => {
    const sent = Promise.withResolvers<Response>();
    const requests = cloudAuth({
      '/auth/sign-in-methods': () => Response.json({ socialProviders: [], emailCode: true }),
      '/auth/email-otp/send-verification-otp': () => sent.promise,
      '/auth/sign-in/email-otp': unanswered,
    });
    visit('?method=email&email=ada%40example.test');
    renderWelcome();
    const send = await screen.findByTestId('welcome-send-code');
    translateTextLikeChrome(screen.getByTestId('welcome'));
    await userEvent.click(send);
    await waitFor(() => expect(send.getAttribute('aria-busy')).toBe('true'));
    expect(send.isConnected).toBe(true);
    expect(within(send).getByRole('status', { name: 'Loading' })).toBeTruthy();
    expect(send.textContent).toBe('Send code');
    sent.resolve(Response.json({ success: true }));
    await screen.findByTestId('welcome-code-sent-to');
    translateTextLikeChrome(screen.getByTestId('welcome'));
    await pasteCode('123456');
    const verify = screen.getByTestId('welcome-verify');
    await userEvent.click(verify);
    await waitFor(() => expect(requests).toContain('/auth/sign-in/email-otp'));
    await waitFor(() => expect(verify.getAttribute('aria-busy')).toBe('true'));
    expect(verify.isConnected).toBe(true);
    expect(within(verify).getByRole('status', { name: 'Loading' })).toBeTruthy();
    expect(verify.textContent).toBe('Verify');
  });
});
