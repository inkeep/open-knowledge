import { type CloudAccountRef, CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { ACCOUNT_SETTINGS, type AccountSettingName } from '@inkeep/openknowledge-core/settings';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { SessionAnswer } from '@/lib/data/clients/clients';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { clients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  type PersonalSettingsReading,
  personalSettingsClient,
} from '@/lib/data/clients/personal-settings-client';
import { createQueryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { SettingsWriteError } from '@/lib/data/settings-write';
import { toast } from '@/lib/toast';
import { personalSettingsKey } from './personal-settings';
import { type PersonalSettingsPlace, SettingsRoot } from './settings-root';
import { useSetting, useSettingsChange } from './use-setting';

const ACCOUNT: CloudAccountRef = {
  server: CloudServerSchema.parse(location.origin),
  accountId: SETTINGS_API_ACCOUNT.id,
};
const HOSTS = ['web', 'desktop'] as const;
const NOTICE = { setting: 'Theme', location: 'Preferences', open: () => {} };

function SettingProbe({ name }: { readonly name: AccountSettingName }) {
  const { value, source, canChange, entry, state } = useSetting(name);
  return (
    <output data-testid={name} data-state={state} data-has-entry={entry !== undefined}>
      {JSON.stringify({ value, source, canChange })}
    </output>
  );
}

function settingsProbe() {
  return (
    <>
      {ACCOUNT_SETTINGS.map(({ name }) => (
        <SettingProbe key={name} name={name} />
      ))}
    </>
  );
}

function mount(place: PersonalSettingsPlace | undefined) {
  const queries = createQueryClient();
  const writer: { current?: ReturnType<typeof useSetting<'appearance.theme'>> } = {};
  const group: { current?: ReturnType<typeof useSettingsChange<'appearance.colorThemeLight'>> } =
    {};
  function Writer() {
    const theme = useSetting('appearance.theme', NOTICE);
    writer.current = theme;
    group.current = useSettingsChange('appearance.colorThemeLight', NOTICE);
    const { saving, status, failure } = theme;
    return <output data-testid="write-state">{JSON.stringify({ saving, status, failure })}</output>;
  }
  const tree = (current: PersonalSettingsPlace | undefined) => {
    const children = (
      <>
        {settingsProbe()}
        {current === undefined ? null : <Writer />}
      </>
    );
    return (
      <QueryClientProvider client={queries}>
        {current === undefined ? children : <SettingsRoot place={current}>{children}</SettingsRoot>}
      </QueryClientProvider>
    );
  };
  const view = render(tree(place));
  onTestFinished(() => {
    view.unmount();
    queries.clear();
  });
  return {
    ...view,
    queries,
    showPlace: (next: PersonalSettingsPlace) => view.rerender(tree(next)),
    current: () => {
      if (writer.current === undefined)
        throw new Error('The personal settings writer is not mounted');
      return writer.current;
    },
    colors: () => {
      if (group.current === undefined) throw new Error('The colour settings writer is not mounted');
      return group.current;
    },
  };
}

async function host(kind: (typeof HOSTS)[number]) {
  const fake = installSettingsApi({
    settings: { 'appearance.theme': 'light', 'editor.wordWrap': false },
  });
  onTestFinished(() => fake.uninstall());
  const endpoint = kind === 'desktop' ? createLocalEndpointStandIn() : undefined;
  await endpoint?.personalSettings.set({ 'appearance.theme': 'light', 'editor.wordWrap': false });
  const connections =
    endpoint === undefined
      ? clients()
      : createDesktopClients({ cloudServer: ACCOUNT.server, ...endpoint.inputs });
  const client = personalSettingsClient(connections, ACCOUNT, () => {});
  if (client === null) throw new Error('The test host has no personal settings client');
  return { fake, endpoint, place: { person: ACCOUNT, client } satisfies PersonalSettingsPlace };
}

async function expectReading(
  view: ReturnType<typeof mount>,
  name: AccountSettingName,
  value: unknown,
  source: string = 'chosen',
  canChange = true,
) {
  await expect
    .element(view.getByTestId(name))
    .toHaveTextContent(JSON.stringify({ value, source, canChange }));
}

function publishedChanges() {
  const received: unknown[] = [];
  const channel = new BroadcastChannel('ok-account-settings-v2');
  channel.onmessage = (event: MessageEvent<unknown>) => received.push(event.data);
  onTestFinished(() => channel.close());
  return received;
}

async function writesFinished(view: ReturnType<typeof mount>, count: number) {
  await vi.waitFor(() =>
    expect(
      view.queries
        .getMutationCache()
        .getAll()
        .map(({ state }) => state.status),
    ).toEqual(Array.from({ length: count }, () => 'success')),
  );
}

test('without a personal place each setting answers its list default as not changeable', async () => {
  const view = mount(undefined);
  for (const { name, default: value } of ACCOUNT_SETTINGS) {
    await expectReading(view, name, value, 'default', false);
    await expect.element(view.getByTestId(name)).toHaveAttribute('data-state', 'not-served');
  }
});

test.each(HOSTS)(
  '%s reads entries by name and sets and resets only the named setting',
  async (kind) => {
    const { place, fake, endpoint } = await host(kind);
    const view = mount(place);
    await expectReading(view, 'appearance.theme', 'light');
    await expectReading(view, 'editor.wordWrap', false);
    act(() => {
      expect(view.current().set('dark')).toBe(true);
    });
    await expectReading(view, 'appearance.theme', 'dark');
    await writesFinished(view, 1);
    act(() => {
      view.current().reset();
    });
    await expectReading(view, 'appearance.theme', 'system', 'default');
    await writesFinished(view, 2);
    await expectReading(view, 'editor.wordWrap', false);
    if (endpoint === undefined)
      expect(
        fake.requests
          .filter(({ operation }) => operation === 'me.settings.update')
          .map(({ body }) => body),
      ).toEqual([{ set: { 'appearance.theme': 'dark' } }, { reset: ['appearance.theme'] }]);
    else
      expect(
        endpoint.requests
          .filter(({ method }) => method === 'PATCH')
          .every(({ url }) => url.pathname === '/v1/local/me/settings'),
      ).toBe(true);
  },
);

test.each(HOSTS)(
  '%s shows a pending choice immediately and restores the saved entry on refusal',
  async (kind) => {
    const { place, fake, endpoint } = await host(kind);
    const view = mount(place);
    await expectReading(view, 'appearance.theme', 'light');
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const cloudHold = endpoint === undefined ? fake.hold('me.settings.update') : undefined;
    if (endpoint === undefined) fake.failNext('me.settings.update', { status: 403 });
    else
      endpoint.answerLocal('me.settings.update', async () => {
        reached.resolve();
        await held.promise;
        return Response.json({ code: 'FORBIDDEN', message: 'Refused' }, { status: 403 });
      });
    act(() => {
      view.current().set('dark');
    });
    await (cloudHold?.reached ?? reached.promise);
    await expectReading(view, 'appearance.theme', 'dark');
    await vi.waitFor(() => expect(view.current().saving).toBe(true));
    cloudHold?.release();
    held.resolve();
    await vi.waitFor(() => expect(view.current().failure).toEqual({ kind: 'refused' }));
    await expectReading(view, 'appearance.theme', 'light');
  },
);

test('a desktop change ends superseded when the person signs in while the device reading is still cached', async () => {
  const { place, endpoint } = await host('desktop');
  if (endpoint === undefined) throw new Error('The desktop test needs its local endpoint');
  const device = { person: 'device', client: place.client } satisfies PersonalSettingsPlace;
  const view = mount(device);
  view.queries.setQueryData<SessionAnswer>(SIGNED_IN_SESSION_KEY, { status: 'signed-out' });
  await expectReading(view, 'appearance.theme', 'light');
  const deviceKey = personalSettingsKey(device);
  const deviceReading = view.queries.getQueryData(deviceKey);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  endpoint.answerLocal('me.settings.update', async () => {
    reached.resolve();
    await release.promise;
    return endpoint.stateAnswer('cloud_unreachable');
  });
  act(() => {
    view.current().set('dark');
  });
  await reached.promise;

  view.queries.setQueryData(SIGNED_IN_SESSION_KEY, {
    status: 'signed-in',
    account: ACCOUNT,
  } satisfies SessionAnswer);
  view.showPlace(place);
  await expectReading(view, 'appearance.theme', 'light');
  const requestsAtSignIn = endpoint.requests.length;
  expect(view.queries.getQueryData(deviceKey)).toBe(deviceReading);
  release.resolve();

  const [write] = view.queries.getMutationCache().getAll();
  await vi.waitFor(() => expect(write?.state.status).toBe('error'));
  const error = write?.state.error;
  expect(error instanceof SettingsWriteError && error.failure).toEqual({ kind: 'superseded' });
  expect(endpoint.requests).toHaveLength(requestsAtSignIn);
  expect(view.queries.getQueryData(deviceKey)).toBe(deviceReading);
  expect(view.queries.getQueryData(personalSettingsKey(place))).toMatchObject({
    settings: { 'appearance.theme': { value: 'light' } },
  });
});

test.each(HOSTS)(
  '%s settles an unanswered change with a read before ending saved',
  async (kind) => {
    const { place, fake, endpoint } = await host(kind);
    const view = mount(place);
    const published = publishedChanges();
    await expectReading(view, 'appearance.theme', 'light');
    if (endpoint === undefined)
      fake.failNext('me.settings.update', { answer: 'none', applied: true });
    else
      endpoint.answerLocal('me.settings.update', async (request) => {
        await endpoint.personalSettings.change(request);
        throw new TypeError('The answer was lost');
      });
    act(() => {
      view.current().set('dark');
    });
    await expectReading(view, 'appearance.theme', 'dark');
    await writesFinished(view, 1);
    expect(view.current().status).toBe('idle');
    if (kind === 'web') await vi.waitFor(() => expect(published).toEqual([{ changed: true }]));
    expect(view.queries.getQueryData(personalSettingsKey(place))).toMatchObject({
      settings: { 'appearance.theme': { value: 'dark' } },
    });
    expect(
      endpoint === undefined
        ? fake.requests.filter(({ operation }) => operation === 'me.settings.get').length
        : endpoint.requests.filter(
            ({ method, url }) => method === 'GET' && url.pathname === '/v1/local/me/settings',
          ).length,
    ).toBe(2);
  },
);

test.each(HOSTS)(
  '%s ends an unanswered change unsaved when the read after it does not hold the change',
  async (kind) => {
    const { place, fake, endpoint } = await host(kind);
    const view = mount(place);
    await expectReading(view, 'appearance.theme', 'light');
    if (endpoint === undefined)
      fake.failNext('me.settings.update', { answer: 'none', applied: false });
    else
      endpoint.answerLocal('me.settings.update', async () => {
        throw new TypeError('The request was lost');
      });
    act(() => {
      view.current().set('dark');
    });
    await vi.waitFor(() => expect(view.current().status).toBe('not-saved'));
    const [write] = view.queries.getMutationCache().getAll();
    const error = write?.state.error;
    expect(error instanceof SettingsWriteError && error.failure).toEqual({ kind: 'unanswered' });
    await expectReading(view, 'appearance.theme', 'light');
    expect(view.queries.getQueryData(personalSettingsKey(place))).toMatchObject({
      settings: { 'appearance.theme': { value: 'light' } },
    });
    expect(
      endpoint === undefined
        ? fake.requests.filter(({ operation }) => operation === 'me.settings.get').length
        : endpoint.requests.filter(
            ({ method, url }) => method === 'GET' && url.pathname === '/v1/local/me/settings',
          ).length,
    ).toBeGreaterThanOrEqual(2);
  },
);

test.each(HOSTS)(
  '%s sends a closing-page change with keepalive through its own settings family',
  async (kind) => {
    const { place, fake, endpoint } = await host(kind);
    const view = mount(place);
    await expectReading(view, 'appearance.theme', 'light');
    act(() => {
      view.current().set('dark', { closingPage: true });
    });
    await writesFinished(view, 1);
    await expectReading(view, 'appearance.theme', 'dark');
    const sent =
      endpoint === undefined
        ? fake.requests.filter(({ operation }) => operation === 'me.settings.update')
        : endpoint.requests.filter(({ method }) => method === 'PATCH');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.keepalive).toBe(true);
  },
);

test('an unknown value or name does not discard another personal setting that this build understands', async () => {
  const { place, endpoint } = await host('desktop');
  endpoint?.answerLocal('me.settings.get', () =>
    Response.json({
      settings: {
        'appearance.theme': {
          value: 'future-theme',
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
        'editor.wordWrap': {
          value: false,
          source: 'future-source',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
        'future.setting': {
          value: 'future-value',
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    }),
  );
  const view = mount(place);
  await expectReading(view, 'editor.wordWrap', false, 'future-source');
  expect(view.getByTestId('appearance.theme')).toHaveAttribute('data-has-entry', 'false');
});

test('an unreadable device file preserves the notice and the list defaults as not changeable', async () => {
  const { place, endpoint } = await host('desktop');
  const unreadable = {
    file: 'settings.yml',
    message: 'Cannot parse settings',
    line: null,
    column: null,
  };
  endpoint?.personalSettings.setUnreadable(unreadable);
  const view = mount(place);
  await expect
    .element(view.getByTestId('appearance.theme'))
    .toHaveAttribute('data-has-entry', 'true');
  await expectReading(view, 'appearance.theme', 'system', 'unreadable', false);
  expect(view.queries.getQueryData(personalSettingsKey(place))).toMatchObject({ unreadable });
});

test.each(HOSTS)('%s applies two named colour settings in one change', async (kind) => {
  const { place, fake, endpoint } = await host(kind);
  const view = mount(place);
  await expectReading(view, 'appearance.colorThemeLight', 'default', 'default');
  act(() => {
    view.colors().commit({
      set: {
        'appearance.colorThemeLight': 'solarized-light',
        'appearance.colorThemeDark': 'dracula',
      },
    });
  });
  await expectReading(view, 'appearance.colorThemeLight', 'solarized-light');
  await expectReading(view, 'appearance.colorThemeDark', 'dracula');
  await writesFinished(view, 1);
  const requests =
    endpoint === undefined
      ? fake.requests.filter(({ operation }) => operation === 'me.settings.update')
      : endpoint.requests.filter(
          ({ method, url }) => method === 'PATCH' && url.pathname === '/v1/local/me/settings',
        );
  expect(requests).toHaveLength(1);
  if (endpoint === undefined)
    expect(
      fake.requests
        .filter(({ operation }) => operation === 'me.settings.update')
        .map(({ body }) => body),
    ).toEqual([
      {
        set: {
          'appearance.colorThemeLight': 'solarized-light',
          'appearance.colorThemeDark': 'dracula',
        },
      },
    ]);
});

test('a lost personal change stays unconfirmed through held web reads until the Cloud answers', async () => {
  const { place, fake } = await host('web');
  const view = mount(place);
  await expectReading(view, 'appearance.theme', 'light');
  const key = personalSettingsKey(place);
  fake.failNext('me.settings.update', { answer: 'none', applied: true });
  const liftHeldReads = fake.failEvery('me.settings.get', { answer: 'none', applied: false });
  act(() => {
    view.current().set('dark');
  });
  await vi.waitFor(() => expect(view.current().failure).toEqual({ kind: 'unanswered' }));
  await act(async () => {
    await view.queries.refetchQueries({ queryKey: key, exact: true });
  });
  expect(view.queries.getQueryData<PersonalSettingsReading>(key)?.cloudUnreachable).toBeDefined();
  await expectReading(view, 'appearance.theme', 'light', 'chosen', false);
  expect(view.current().status).toBe('unconfirmed');
  liftHeldReads();
  await act(async () => {
    await view.queries.refetchQueries({ queryKey: key, exact: true });
  });
  await expectReading(view, 'appearance.theme', 'dark');
  await vi.waitFor(() => expect(view.current().status).toBe('idle'));
});

test('a marked desktop reading that matches a lost change cannot confirm it', async () => {
  const { place, endpoint } = await host('desktop');
  if (endpoint === undefined) throw new Error('The desktop test needs its local endpoint');
  const view = mount(place);
  await expectReading(view, 'appearance.theme', 'light');
  const notices = vi.spyOn(toast, 'show');
  onTestFinished(() => {
    notices.mockRestore();
    toast.clearAll();
  });
  endpoint.answerLocal('me.settings.update', () => {
    throw new TypeError('The answer was lost');
  });
  endpoint.answerLocal('me.settings.get', () =>
    Response.json({
      settings: {
        'appearance.theme': {
          value: 'dark',
          source: 'chosen',
          capabilities: { change: { allowed: false, reasons: ['cloud_unreachable'] } },
        },
      },
      cloudUnreachable: { readAt: '2026-11-17T10:00:00.000Z' },
    }),
  );
  act(() => {
    view.current().set('dark');
  });
  await expectReading(view, 'appearance.theme', 'dark', 'chosen', false);
  await vi.waitFor(() => expect(view.queries.isMutating()).toBe(0));
  await act(async () => {
    await view.queries.refetchQueries({ queryKey: personalSettingsKey(place), exact: true });
  });
  expect(view.current().status).toBe('unconfirmed');
  expect(notices).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'success' }));
});
