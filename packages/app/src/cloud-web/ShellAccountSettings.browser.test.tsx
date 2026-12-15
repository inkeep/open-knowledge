import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { BASE16_SLOTS } from '@inkeep/openknowledge-core/theme/base16';
import { SETTINGS_THEME_SCHEMA_VERSION } from '@inkeep/openknowledge-core/user-settings-api';
import { focusManager, onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { Input } from '@/components/ui/input';
import {
  brainAccountChangePending,
  getBrainSessionRevision,
  reportPageAccountChanged,
} from '@/lib/brain-session-ended';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { clients, installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { personalSettingsClient } from '@/lib/data/clients/personal-settings-client';
import { createQueryClient, queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { readAgain } from '@/lib/data/read-again';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOperation,
} from '@/lib/data/settings-api.test-helper';
import { SettingsWriteError } from '@/lib/data/settings-write';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { SavedThemesProvider, useSavedThemesClient } from '@/lib/saved-themes-client';
import { toast } from '@/lib/toast';
import { usePersonalConnection } from '@/settings/root/personal-connection';
import { personalSettingsKey } from '@/settings/root/personal-settings';
import { SettingsRoot } from '@/settings/root/settings-root';
import { useSetting } from '@/settings/root/use-setting';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellAccountSettings } from './ShellAccountSettings';
import { openShell } from './shell-data.settings-session.test-helper';

const ACCOUNT = {
  server: CloudServerSchema.parse(location.origin),
  accountId: SETTINGS_API_ACCOUNT.userId,
};
let installed: SettingsApiFake | undefined;
let client: ReturnType<typeof createQueryClient> | undefined;
const channels: BroadcastChannel[] = [];

afterEach(() => {
  cleanup();
  for (const channel of channels.splice(0)) channel.close();
  client?.clear();
  client = undefined;
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetPageAccountForTests();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

function Reading() {
  const theme = useSetting('appearance.theme');
  return (
    <output data-testid="theme" data-state={theme.state}>
      {theme.entry === undefined ? 'not read yet' : theme.value}
    </output>
  );
}

function mountReader() {
  installed = installSettingsApi({ settings: { 'appearance.theme': 'light' } });
  const queries = createQueryClient();
  client = queries;
  queries.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-in', account: ACCOUNT });
  const tree = (
    <QueryClientProvider client={queries}>
      <ShellAccountSettings>
        <Reading />
      </ShellAccountSettings>
    </QueryClientProvider>
  );
  const view = renderWithI18n(tree);
  return { fake: installed, queries, view, rerender: () => view.rerender(tree) };
}

function sent(fake: SettingsApiFake, operation: SettingsApiOperation): number {
  return fake.requests.filter((request) => request.operation === operation).length;
}

test('the personal read keeps the account poll while the shell re-renders', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const { fake, rerender } = mountReader();
  await expect.element(page.getByTestId('theme')).toHaveTextContent('light');
  expect(sent(fake, 'me.settings.get')).toBe(1);
  await fake.changeAccountSettings({ 'appearance.theme': 'dark' });
  for (let elapsed = 0; elapsed < 400_000; elapsed += 20_000) {
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    rerender();
  }
  await expect.element(page.getByTestId('theme')).toHaveTextContent('dark');
  expect(sent(fake, 'me.settings.get')).toBeGreaterThan(1);
});

test('the personal read pauses its poll while hidden and resumes when visible', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const { fake } = mountReader();
  await expect.element(page.getByTestId('theme')).toHaveTextContent('light');
  focusManager.setFocused(false);
  await act(() => vi.advanceTimersByTimeAsync(400_000));
  expect(sent(fake, 'me.settings.get')).toBe(1);
  await fake.changeAccountSettings({ 'appearance.theme': 'dark' });
  focusManager.setFocused(true);
  await expect.element(page.getByTestId('theme')).toHaveTextContent('dark');
});

test('a publication during the first personal read requests another answer without trusting the message as settings', async () => {
  installed = installSettingsApi();
  const fake = installed;
  const first = fake.hold('me.settings.get', { phase: 'request' });
  const second = fake.hold('me.settings.get', { phase: 'request' });
  const queries = createQueryClient();
  client = queries;
  queries.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-in', account: ACCOUNT });
  renderWithI18n(
    <QueryClientProvider client={queries}>
      <ShellAccountSettings>
        <Reading />
      </ShellAccountSettings>
    </QueryClientProvider>,
  );
  await first.reached;
  const publisher = new BroadcastChannel('ok-account-settings-v2');
  channels.push(publisher);
  publisher.postMessage({ changed: true, settings: { 'appearance.theme': { value: 'dark' } } });
  await vi.waitFor(() =>
    expect(
      queries.getQueryCache().findAll({ predicate: (q) => q.state.isInvalidated }),
    ).toHaveLength(1),
  );
  first.release();
  await second.reached;
  await fake.changeAccountSettings({ 'appearance.theme': 'light' });
  second.release();
  await expect.element(page.getByTestId('theme')).toHaveTextContent('light');
  expect(sent(fake, 'me.settings.get')).toBe(2);
});

function desktopReader() {
  const endpoint = createLocalEndpointStandIn();
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_in',
    cloudOrigin: ACCOUNT.server,
    accountId: ACCOUNT.accountId,
    email: null,
    saved: true,
  }));
  endpoint.answerCloud('me.get', () => SETTINGS_API_ACCOUNT);
  endpoint.answerCloud('me.settings.themes.list', () => ({
    items: [],
    unusable: [],
    nextCursor: null,
  }));
  const connections = createDesktopClients({ cloudServer: ACCOUNT.server, ...endpoint.inputs });
  installClients(connections);
  const queries = createQueryClient();
  client = queries;
  const view = renderWithI18n(
    <QueryClientProvider client={queries}>
      <ShellAccountSettings>
        <Reading />
      </ShellAccountSettings>
    </QueryClientProvider>,
  );
  return { endpoint, queries, view, connections };
}

function localReads(endpoint: ReturnType<typeof createLocalEndpointStandIn>): number {
  return endpoint.requests.filter(
    ({ method, url }) => method === 'GET' && url.pathname === '/v1/local/me/settings',
  ).length;
}

async function waitForInitialSettingsReads({
  endpoint,
  queries,
  connections,
}: Pick<ReturnType<typeof desktopReader>, 'endpoint' | 'queries' | 'connections'>) {
  const key = personalSettingsKey({
    person: ACCOUNT,
    client: connections.thisComputer.personalSettings,
  });
  await vi.waitFor(() => expect(endpoint.connections.map(({ state }) => state)).toEqual(['open']));
  await vi.waitFor(() => expect(localReads(endpoint)).toBe(2));
  await vi.waitFor(() =>
    expect(queries.getQueryState(key)).toMatchObject({ status: 'success', fetchStatus: 'idle' }),
  );
}

test('desktop personal settings read again for a settings signal and a reopened stream', async () => {
  const desktop = desktopReader();
  const { endpoint, queries } = desktop;
  await vi.waitFor(() =>
    expect(queries.getQueryState(SIGNED_IN_SESSION_KEY)).toMatchObject({ status: 'success' }),
  );
  await waitForInitialSettingsReads(desktop);
  await expect.element(page.getByTestId('theme')).toHaveTextContent('system');
  await endpoint.personalSettings.set({ 'appearance.theme': 'dark' });
  endpoint.sendEvent('settings');
  await expect.element(page.getByTestId('theme')).toHaveTextContent('dark');
  await endpoint.personalSettings.set({ 'appearance.theme': 'light' });
  endpoint.dropEvents();
  await expect.element(page.getByTestId('theme')).toHaveTextContent('light');
  expect(localReads(endpoint)).toBe(4);
});

test('desktop focus and online returns refresh a marked answer but keep a fresh unmarked answer', async () => {
  const desktop = desktopReader();
  const { endpoint } = desktop;
  const theme = page.getByTestId('theme');
  await expect.element(theme).toHaveTextContent('system');
  await waitForInitialSettingsReads(desktop);
  const first = localReads(endpoint);
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  expect(localReads(endpoint)).toBe(first);
  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
  });
  expect(localReads(endpoint)).toBe(first);
  endpoint.personalSettings.setCloudUnreachable({ readAt: '2026-11-17T12:00:00.000Z' });
  endpoint.sendEvent('settings');
  await expect.element(theme).toHaveAttribute('data-state', 'last-known');
  expect(localReads(endpoint)).toBe(first + 1);
  await endpoint.personalSettings.set({ 'appearance.theme': 'dark' });
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await expect.element(page.getByTestId('theme')).toHaveTextContent('dark');
  await endpoint.personalSettings.set({ 'appearance.theme': 'light' });
  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
  });
  await expect.element(page.getByTestId('theme')).toHaveTextContent('light');
  expect(localReads(endpoint)).toBe(first + 3);
});

const OTHER_ACCOUNT = {
  ...SETTINGS_API_ACCOUNT,
  userId: 'user_settings_other_000000000000000',
  name: 'Kim',
  email: 'kim@example.com',
};

function savedScheme(name: string, colorPrefix: string) {
  return {
    name,
    variant: 'dark' as const,
    palette: Object.fromEntries(
      BASE16_SLOTS.map((slot, index) => [
        slot,
        `#${colorPrefix}${index.toString(16).padStart(2, '0')}`,
      ]),
    ) as Record<(typeof BASE16_SLOTS)[number], string>,
  };
}

const HARBOR = savedScheme('Harbor', '1f2a');
const OTHER_ACCOUNT_HARBOR = savedScheme('Harbor', '2b3c');
const HARBOR_EDIT = savedScheme('Harbor', 'aa00');
const HARBOR_QUEUED_EDIT = savedScheme('Harbor', 'bb00');
const DUSK = savedScheme('Dusk', '3c4d');
const SUPERSEDED = { ok: false, reason: 'superseded' };
const THEME_WRITES: readonly SettingsApiOperation[] = [
  'me.settings.themes.create',
  'me.settings.themes.update',
];

function themePlace(accountId: string) {
  const person = { server: ACCOUNT.server, accountId };
  const client = personalSettingsClient(clients(), person, () => {});
  if (client === null) throw new Error('The signed-in fixture has no personal client');
  return { person, client };
}

async function seedTheme(
  fake: SettingsApiFake,
  account: typeof OTHER_ACCOUNT,
  scheme: ReturnType<typeof savedScheme>,
): Promise<void> {
  const signedIn = fake.account;
  fake.account = account;
  await themePlace(account.userId).client.createTheme({
    schemaVersion: SETTINGS_THEME_SCHEMA_VERSION,
    name: scheme.name,
    scheme,
  });
  fake.account = signedIn;
}

async function signedInAccountThemes(
  fake: SettingsApiFake,
): Promise<{ id: string; base00: string }[]> {
  if (fake.account === null) throw new Error('The theme fixture needs a signed-in account');
  const listed = await themePlace(fake.account.userId).client.listThemes();
  return listed.items.map((item) => ({
    id: item.id,
    base00: item.scheme.palette.base00,
  }));
}

function mountThemesClient(accountId: string) {
  let themes: ReturnType<typeof useSavedThemesClient> | null = null;
  function Page() {
    themes = useSavedThemesClient();
    return null;
  }
  const queries = createQueryClient();
  client = queries;
  const tree = (id: string) => (
    <QueryClientProvider client={queries}>
      <SettingsRoot place={themePlace(id)}>
        <SavedThemesProvider>
          <Page />
        </SavedThemesProvider>
      </SettingsRoot>
    </QueryClientProvider>
  );
  const view = renderWithI18n(tree(accountId));
  const current = () => {
    if (themes === null) throw new Error('The page has no saved themes client');
    return themes;
  };
  return {
    current,
    showAccount: (id: string) => view.rerender(tree(id)),
    shownSavedThemes: () =>
      current()
        .themes.filter((theme) => theme.id.startsWith('saved-'))
        .map((theme) => ({ id: theme.id, base00: theme.scheme?.palette.base00 })),
  };
}

describe('the shell-root saved themes client', () => {
  test('an account change shows none of the previous account’s themes in the new personal place', async () => {
    installed = installSettingsApi();
    const fake = installed;
    let themes: ReturnType<typeof useSavedThemesClient> | null = null;
    let pageMounts = 0;
    function Page() {
      themes = useSavedThemesClient();
      useEffect(() => {
        pageMounts += 1;
      }, []);
      return null;
    }
    const current = () => {
      if (themes === null) throw new Error('The page has no saved themes client');
      return themes;
    };
    const queries = createQueryClient();
    client = queries;
    const tree = (accountId: string) => (
      <QueryClientProvider client={queries}>
        <SettingsRoot place={themePlace(accountId)}>
          <SavedThemesProvider>
            <Page />
          </SavedThemesProvider>
        </SettingsRoot>
      </QueryClientProvider>
    );
    const view = renderWithI18n(tree(SETTINGS_API_ACCOUNT.userId));
    await waitFor(() => expect(current().loaded).toBe(true));
    const created = await act(() => current().createTheme({ name: 'Harbor', scheme: HARBOR }));
    if (!created.ok) throw new Error(`The theme was not created: ${created.reason}`);
    expect(current().themes.map((theme) => theme.id)).toContain(created.id);

    fake.account = OTHER_ACCOUNT;
    const otherList = fake.hold('me.settings.themes.list', { phase: 'request' });
    view.rerender(tree(OTHER_ACCOUNT.userId));
    await otherList.reached;
    expect(current().loaded).toBe(false);
    expect(current().themes.map((theme) => theme.id)).not.toContain(created.id);

    await act(async () => {
      otherList.release();
    });
    await waitFor(() => expect(current().loaded).toBe(true));
    expect(current().themes.map((theme) => theme.id)).not.toContain(created.id);
    expect(pageMounts).toBe(2);
  });

  test('a theme write made for one account sends and stores nothing once another account replaces it', async () => {
    installed = installSettingsApi();
    const fake = installed;
    await seedTheme(fake, SETTINGS_API_ACCOUNT, HARBOR);
    await seedTheme(fake, OTHER_ACCOUNT, OTHER_ACCOUNT_HARBOR);
    const { current, showAccount, shownSavedThemes } = mountThemesClient(
      SETTINGS_API_ACCOUNT.userId,
    );
    await waitFor(() =>
      expect(shownSavedThemes()).toEqual([{ id: 'saved-harbor', base00: HARBOR.palette.base00 }]),
    );

    const heldCreate = fake.hold('me.settings.themes.create', { phase: 'answer' });
    const heldEdit = fake.hold('me.settings.themes.update', { phase: 'answer' });
    const created = current().createTheme({ name: 'Dusk', scheme: DUSK });
    const edited = current().updateTheme({ id: 'saved-harbor', scheme: HARBOR_EDIT });
    const queuedEdit = current().updateTheme({ id: 'saved-harbor', scheme: HARBOR_QUEUED_EDIT });
    await heldCreate.reached;
    await heldEdit.reached;
    const firstAccountThemes = [
      { id: 'saved-harbor', base00: HARBOR_EDIT.palette.base00 },
      { id: 'saved-dusk', base00: DUSK.palette.base00 },
    ];
    await waitFor(async () =>
      expect(await signedInAccountThemes(fake)).toEqual(firstAccountThemes),
    );

    const changedAt = fake.requests.length;
    fake.account = OTHER_ACCOUNT;
    showAccount(OTHER_ACCOUNT.userId);
    await waitFor(() => expect(current().loaded).toBe(true));
    await act(async () => {
      heldCreate.release();
      heldEdit.release();
    });
    const results = await act(() => Promise.all([created, edited, queuedEdit]));
    const writesSentAfterChange = fake.requests
      .slice(changedAt)
      .map((request) => request.operation)
      .filter((operation) => THEME_WRITES.includes(operation));

    const stored = await signedInAccountThemes(fake);
    fake.account = SETTINGS_API_ACCOUNT;
    expect({
      results,
      writesSentAfterChange,
      stored,
      firstAccount: await signedInAccountThemes(fake),
      shown: shownSavedThemes(),
    }).toEqual({
      results: [SUPERSEDED, SUPERSEDED, SUPERSEDED],
      writesSentAfterChange: [],
      stored: [{ id: 'saved-harbor', base00: OTHER_ACCOUNT_HARBOR.palette.base00 }],
      firstAccount: firstAccountThemes,
      shown: [{ id: 'saved-harbor', base00: OTHER_ACCOUNT_HARBOR.palette.base00 }],
    });
  });

  test('a theme created after another account signed in is refused for that account and ends superseded, not as a taken name', async () => {
    installed = installSettingsApi();
    const fake = installed;
    await seedTheme(fake, OTHER_ACCOUNT, OTHER_ACCOUNT_HARBOR);
    installClientFetchWrapper();
    bindPageAccount(SETTINGS_API_ACCOUNT.userId);
    onTestFinished(resetPageAccountForTests);
    const { current } = mountThemesClient(SETTINGS_API_ACCOUNT.userId);
    await waitFor(() => expect(current().loaded).toBe(true));

    fake.account = OTHER_ACCOUNT;
    const changedAt = fake.requests.length;
    const created = await act(() => current().createTheme({ name: 'Harbor', scheme: HARBOR }));
    const [create] = fake.requests
      .slice(changedAt)
      .filter((request) => request.operation === 'me.settings.themes.create');
    const namedAccount = new Headers(create?.init.headers).get(
      'openknowledge-expected-principal-id',
    );
    resetPageAccountForTests();

    const stored = await signedInAccountThemes(fake);
    fake.account = SETTINGS_API_ACCOUNT;
    expect({
      created,
      namedAccount,
      stored,
      firstAccount: await signedInAccountThemes(fake),
    }).toEqual({
      created: SUPERSEDED,
      namedAccount: SETTINGS_API_ACCOUNT.userId,
      stored: [{ id: 'saved-harbor', base00: OTHER_ACCOUNT_HARBOR.palette.base00 }],
      firstAccount: [],
    });
  });
});

test('a stale tab names its own account on a theme write and learns that another account signed in', async () => {
  startPageSessionAfresh();
  const { fake } = openShell(null);
  onTestFinished(startPageSessionAfresh);
  installClientFetchWrapper({
    onPageAccountChanged: reportPageAccountChanged,
    getBrainSessionRevision,
  });
  const notices = vi.spyOn(toast, 'show');
  for (const tone of ['error', 'success'] as const) {
    const control = toast.show({ title: 'Account setting', tone });
    expect(notices.mock.lastCall?.[0].tone).toBe(tone);
    toast.clear(control);
  }
  notices.mockClear();

  function WriteTheme() {
    const { entry, set } = useSetting('appearance.theme', {
      setting: 'Theme',
      location: 'your account',
      open: () => {},
    });
    if (entry === undefined) return null;
    return <Button onClick={() => set('dark')}>Dark</Button>;
  }

  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <ShellAccountSettings>
        <WriteTheme />
      </ShellAccountSettings>
    </QueryClientProvider>,
  );
  const button = await screen.findByRole('button', { name: 'Dark' });
  await fake.changeAccountSettings({ 'editor.wordWrap': false });
  const firstBefore = await fake.accountSettings();
  fake.account = OTHER_ACCOUNT;
  const otherBefore = await fake.accountSettings();
  expect(brainAccountChangePending()).toBe(false);
  const changedAt = fake.requests.length;

  fireEvent.click(button);
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  const [write] = queryClient.getMutationCache().getAll();
  const otherAfter = await fake.accountSettings();
  fake.account = SETTINGS_API_ACCOUNT;

  expect({
    outcome: write?.state.error instanceof SettingsWriteError && write.state.error.failure.kind,
    requests: fake.requests
      .slice(changedAt)
      .map(({ operation, init }) => [
        operation,
        new Headers(init.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
      ]),
    firstAfter: await fake.accountSettings(),
    otherAfter,
    accountChanged: brainAccountChangePending(),
    failureToasts: notices.mock.calls.filter(([notice]) => notice.tone === 'error'),
    successToasts: notices.mock.calls.filter(([notice]) => notice.tone === 'success'),
  }).toEqual({
    outcome: 'superseded',
    requests: [['me.settings.update', SETTINGS_API_ACCOUNT.userId]],
    firstAfter: firstBefore,
    otherAfter: otherBefore,
    accountChanged: true,
    failureToasts: [],
    successToasts: [],
  });
});

test('a local signed-out change rereads the account and shows no account value while the device read is pending', async () => {
  const endpoint = createLocalEndpointStandIn();
  let signedIn = true;
  let accountReads = 0;
  const deviceRead = Promise.withResolvers<void>();
  const releaseDevice = Promise.withResolvers<void>();
  await endpoint.personalSettings.set({ 'appearance.theme': 'dark' });
  endpoint.personalSettings.signOutOnNextChange(() => {
    signedIn = false;
  });
  endpoint.answerLocal('account.get', () => {
    accountReads += 1;
    return signedIn
      ? {
          kind: 'signed_in',
          cloudOrigin: ACCOUNT.server,
          accountId: ACCOUNT.accountId,
          email: null,
          saved: true,
        }
      : { kind: 'signed_out', cloudOrigin: ACCOUNT.server };
  });
  endpoint.answerLocal('me.settings.get', async () => {
    if (signedIn) return endpoint.personalSettings.read();
    deviceRead.resolve();
    await releaseDevice.promise;
    await endpoint.personalSettings.set({ 'appearance.theme': 'light' });
    return endpoint.personalSettings.read();
  });
  endpoint.answerCloud('me.get', () => SETTINGS_API_ACCOUNT);
  endpoint.answerCloud('me.settings.themes.list', () => ({
    items: [],
    unusable: [],
    nextCursor: null,
  }));
  const connections = createDesktopClients({ cloudServer: ACCOUNT.server, ...endpoint.inputs });
  installClients(connections);
  const queries = createQueryClient();
  client = queries;
  queries.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-in', account: ACCOUNT });
  let change: (() => void) | undefined;
  function Writer() {
    const { set, status } = useSetting('appearance.theme', {
      setting: 'Theme',
      location: 'Preferences',
      open: () => {},
    });
    change = () => {
      set('system');
    };
    return <output data-testid="write-status">{status}</output>;
  }
  renderWithI18n(
    <QueryClientProvider client={queries}>
      <ShellAccountSettings>
        <Reading />
        <Writer />
      </ShellAccountSettings>
    </QueryClientProvider>,
  );
  await waitForInitialSettingsReads({ endpoint, queries, connections });
  await expect.element(page.getByTestId('theme')).toHaveTextContent('dark');
  act(() => {
    if (change === undefined) throw new Error('The writer was not mounted');
    change();
  });
  await deviceRead.promise;
  await expect.element(page.getByTestId('theme')).toHaveTextContent('not read yet');
  expect(accountReads).toBe(1);
  releaseDevice.resolve();
  await expect.element(page.getByTestId('theme')).toHaveTextContent('light');
  await expect.element(page.getByTestId('write-status')).toHaveTextContent('idle');
  expect(localReads(endpoint)).toBe(3);
});

test('a saved-theme edit on the web reads the themes in use again and tells the other tabs', async () => {
  installed = installSettingsApi();
  const fake = installed;
  await seedTheme(fake, SETTINGS_API_ACCOUNT, HARBOR);
  await fake.changeAccountSettings({ 'appearance.colorThemeDark': 'saved-harbor' });
  const otherTab = new BroadcastChannel('ok-account-settings-v2');
  channels.push(otherTab);
  const published: unknown[] = [];
  otherTab.onmessage = (event: MessageEvent<unknown>) => published.push(event.data);
  let themes: ReturnType<typeof useSavedThemesClient> | null = null;
  function InUse() {
    themes = useSavedThemesClient();
    const { savedThemesInUse } = usePersonalConnection();
    return (
      <output data-testid="in-use">
        {savedThemesInUse.map((theme) => theme.scheme.palette.base00).join()}
      </output>
    );
  }
  const queries = createQueryClient();
  client = queries;
  queries.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-in', account: ACCOUNT });
  renderWithI18n(
    <QueryClientProvider client={queries}>
      <ShellAccountSettings>
        <InUse />
      </ShellAccountSettings>
    </QueryClientProvider>,
  );
  await expect.element(page.getByTestId('in-use')).toHaveTextContent(HARBOR.palette.base00);
  const shown = () => {
    if (themes === null) throw new Error('The page has no saved themes client');
    return themes;
  };
  await waitFor(() => expect(shown().loaded).toBe(true));

  const edited = await act(() => shown().updateTheme({ id: 'saved-harbor', scheme: HARBOR_EDIT }));

  expect(edited).toEqual({ ok: true, id: 'saved-harbor' });
  await expect.element(page.getByTestId('in-use')).toHaveTextContent(HARBOR_EDIT.palette.base00);
  await vi.waitFor(() => expect(published).not.toHaveLength(0));
});

describe('when the signed-in person changes under the shell', () => {
  async function typeADraftForTheFirstAccount() {
    startPageSessionAfresh();
    onTestFinished(startPageSessionAfresh);
    installed = installSettingsApi({ settings: { 'appearance.theme': 'light' } });
    const fake = installed;
    const queries = createQueryClient();
    client = queries;
    renderWithI18n(
      <QueryClientProvider client={queries}>
        <ShellAccountSettings>
          <Reading />
          <Input aria-label="Draft" />
        </ShellAccountSettings>
      </QueryClientProvider>,
    );
    await expect.element(page.getByTestId('theme')).toHaveTextContent('light');
    const draft = page.getByRole('textbox', { name: 'Draft' });
    await draft.fill('a note for Sam');
    await expect.element(draft).toHaveValue('a note for Sam');
    return {
      fake,
      draft,
      answerAgain: () =>
        act(() => readAgain(queries, { queryKey: SIGNED_IN_SESSION_KEY, refetchType: 'all' })),
      session: () => queries.getQueryData(SIGNED_IN_SESSION_KEY),
    };
  }

  test('what was typed for one account is gone once another account signs in', async () => {
    const { fake, draft, answerAgain, session } = await typeADraftForTheFirstAccount();
    fake.account = OTHER_ACCOUNT;

    await answerAgain();

    await expect.element(page.getByTestId('theme')).toHaveTextContent('not read yet');
    expect(session()).toEqual({
      status: 'signed-in',
      account: { server: ACCOUNT.server, accountId: OTHER_ACCOUNT.userId },
    });
    expect(draft.element()).toHaveValue('');
  });

  test('what was typed for an account is gone once that account signs out', async () => {
    const { fake, draft, answerAgain, session } = await typeADraftForTheFirstAccount();
    fake.account = null;

    await answerAgain();

    await expect.element(page.getByTestId('theme')).toHaveTextContent('not read yet');
    expect(session()).toEqual({ status: 'signed-out' });
    expect(draft.element()).toHaveValue('');
  });
});
