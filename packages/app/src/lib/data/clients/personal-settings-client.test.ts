import { BASE16_SLOTS, type SavedThemeScheme } from '@inkeep/openknowledge-core';
import {
  CLOUD_AUTH_ERROR,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { LOCAL_ENDPOINT_CAPABILITY_HEADER } from '@inkeep/openknowledge-core/local-api';
import type { CloudAccountRef, CloudServer } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { createLocalEndpointStandIn } from './local-endpoint-stand-in.test-helper';
import {
  createDesktopPersonalSettingsClient,
  PersonalSettingsSignedOut,
  personalSettingsClient,
  ThemeListIncomplete,
} from './personal-settings-client';

const ACCOUNT: CloudAccountRef = {
  server: 'https://cloud.example' as CloudServer,
  accountId: 'account-one',
};
const SCHEME: SavedThemeScheme = {
  name: 'Midnight',
  variant: 'dark',
  palette: Object.fromEntries(
    BASE16_SLOTS.map((slot) => [slot, '#121212']),
  ) as SavedThemeScheme['palette'],
};

function cloudSettings(
  answer:
    | {
        settings: Record<string, { value: unknown; source: string }>;
        savedThemesInUse: readonly unknown[];
      }
    | Response,
) {
  if (answer instanceof Response) return answer;
  return Response.json({
    settings: Object.fromEntries(
      Object.entries(answer.settings).map(([name, { value, source }]) => [
        name,
        { value, source, capabilities: { change: { allowed: true, reasons: [] } } },
      ]),
    ),
    savedThemesInUse: answer.savedThemesInUse,
  });
}

function clientOn(host: 'web' | 'desktop' = 'web') {
  const endpoint = createLocalEndpointStandIn();
  const address = endpoint.serve();
  let offline = false;
  const transport = {
    origin: ACCOUNT.server,
    fetch: async (url: URL | string, init: RequestInit) => {
      if (offline) throw new TypeError('Failed to fetch');
      const headers = new Headers(init.headers);
      headers.set(LOCAL_ENDPOINT_CAPABILITY_HEADER, address.capability);
      const target = new URL(url);
      return endpoint.inputs.fetch(new URL(target.pathname + target.search, address.origin).href, {
        ...init,
        headers,
        credentials: 'omit',
      });
    },
  };
  const cloud = {
    transport,
    api: createPublicApiClient({
      connection: { connectionType: 'cli' },
      ...transport,
      validation: 'full',
    }),
    closingPage: createPublicApiClient({
      connection: { connectionType: 'cli' },
      ...transport,
      validation: 'full',
    }),
  };
  const connections: Parameters<typeof personalSettingsClient>[0] = {
    cloudServer: ACCOUNT.server,
    account: () => cloud,
    cloudBrain: () => cloud,
    thisComputer: null,
    session: { read: async () => ({ status: 'signed-in', account: ACCOUNT }) },
    signals: { subscribe: () => () => {} },
  };
  const client =
    host === 'desktop'
      ? createDesktopPersonalSettingsClient(transport.fetch, transport.fetch)
      : personalSettingsClient(connections, ACCOUNT, () => {});
  if (client === null) throw new Error('The signed-in web client must exist.');
  endpoint.answerCloud('me.settings.get', async () =>
    cloudSettings(await endpoint.personalSettings.read()),
  );
  endpoint.answerCloud('me.settings.update', async (request) =>
    cloudSettings(await endpoint.personalSettings.change(request)),
  );
  endpoint.answerCloud('me.settings.themes.list', endpoint.personalThemes.inTheCloud.list);
  endpoint.answerCloud('me.settings.themes.create', endpoint.personalThemes.inTheCloud.create);
  endpoint.answerCloud('me.settings.themes.replace', endpoint.personalThemes.inTheCloud.update);
  endpoint.answerCloud('me.settings.themes.delete', endpoint.personalThemes.inTheCloud.delete);
  return {
    client,
    endpoint,
    offline: (next: boolean) => {
      offline = next;
    },
  };
}

const web = () => clientOn('web');

afterEach(() => {
  vi.useRealTimers();
});

test('a web read without a connection holds the last answer and its read time until the Cloud answers again', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-17T10:00:00.000Z'));
  const { client, endpoint, offline } = web();
  await endpoint.personalSettings.set({ 'appearance.theme': 'dark', 'editor.wordWrap': false });
  const answer = await client.read();
  offline(true);
  vi.setSystemTime(new Date('2026-11-17T10:10:00.000Z'));

  const held = await client.read();

  expect(held.cloudUnreachable).toEqual({ readAt: '2026-11-17T10:00:00.000Z' });
  expect(held.settings['appearance.theme']).toEqual({
    ...answer.settings['appearance.theme'],
    canChange: false,
  });
  expect(held.settings['editor.wordWrap']).toEqual({
    ...answer.settings['editor.wordWrap'],
    canChange: false,
  });
  expect(Object.values(held.settings).every((entry) => entry.canChange === false)).toBe(true);
  expect(Object.values(answer.settings).every((entry) => entry.canChange)).toBe(true);
  offline(false);
  await endpoint.personalSettings.set({ 'appearance.theme': 'light' });
  const recovered = await client.read();
  expect(recovered.cloudUnreachable).toBeUndefined();
  expect(recovered.settings['appearance.theme']).toMatchObject({ value: 'light', canChange: true });
});

test('a web read without a connection holds a value this build does not know as not changeable, like every other setting', async () => {
  const { client, endpoint, offline } = web();
  const unknownLanguage = { value: 'de', source: 'chosen', canChange: true, changeBlocked: null };
  endpoint.answerCloud('me.settings.get', async () => {
    const answer = await endpoint.personalSettings.read();
    return cloudSettings({
      ...answer,
      settings: { ...answer.settings, 'appearance.language': { source: 'chosen', value: 'de' } },
    });
  });
  const answer = await client.read();
  offline(true);

  const held = await client.read();

  expect(answer.unrecognized).toEqual({ 'appearance.language': unknownLanguage });
  expect(held.unrecognized).toEqual({
    'appearance.language': { ...unknownLanguage, canChange: false },
  });
  expect(Object.values(held.settings).every((entry) => entry.canChange === false)).toBe(true);
});

test('a web read with nothing held still fails without a connection', async () => {
  const { client, offline } = web();
  offline(true);
  await expect(client.read()).rejects.toThrow('Failed to fetch');
});

test('an answered change supplies the values and time held by the next offline read', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-17T11:00:00.000Z'));
  const { client, offline } = web();
  await client.change({ set: { 'editor.previewTabs': false } }, false);
  offline(true);
  vi.setSystemTime(new Date('2026-11-17T11:20:00.000Z'));

  const held = await client.read();

  expect(held.settings['editor.previewTabs']).toEqual({
    value: false,
    source: 'chosen',
    canChange: false,
    changeBlocked: null,
  });
  expect(held.cloudUnreachable).toEqual({ readAt: '2026-11-17T11:00:00.000Z' });
});

test('a web read started before a change and answered after it leaves the change for the next offline read', async () => {
  const { client, endpoint, offline } = web();
  await endpoint.personalSettings.set({ 'editor.previewTabs': true });
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  onTestFinished(() => released.resolve());
  endpoint.answerCloud('me.settings.get', async () => {
    const answer = await endpoint.personalSettings.read();
    arrived.resolve();
    await released.promise;
    return cloudSettings(answer);
  });
  const late = client.read();
  await arrived.promise;
  await client.change({ set: { 'editor.previewTabs': false } }, false);
  released.resolve();
  expect((await late).settings['editor.previewTabs']?.value).toBe(true);
  offline(true);

  const held = await client.read();

  expect(held.cloudUnreachable).toBeDefined();
  expect(held.settings['editor.previewTabs']).toMatchObject({ value: false, canChange: false });
});

test.each([
  ['signed_out', 'UNAUTHORIZED'],
  ['cloud_unreachable', 'SERVICE_UNAVAILABLE'],
] as const)('a web read answered %s fails even with a held answer', async (state, code) => {
  const { client, endpoint } = web();
  await client.read();
  endpoint.answerCloud('me.settings.get', () => endpoint.stateAnswer(state));
  await expect(client.read()).rejects.toMatchObject({ code });
});

test('a cancelled web read fails even with a held answer', async () => {
  const { client } = web();
  await client.read();
  const controller = new AbortController();
  controller.abort();
  await expect(client.read(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

test.each(['web', 'desktop'] as const)(
  '%s lists, creates, replaces and deletes themes through its family',
  async (host) => {
    const { client, endpoint } = clientOn(host);
    const prefix = host === 'web' ? '/v1/me/settings/themes' : '/v1/local/me/settings/themes';
    const scheme = SCHEME;
    await expect(client.listThemes()).resolves.toEqual({
      items: [],
      unusable: [],
      nextCursor: null,
    });
    const created = await client.createTheme({ schemaVersion: 1, name: 'Midnight', scheme });
    expect(created).toMatchObject({ schemaVersion: 1, id: 'saved-midnight', scheme });
    await expect(client.listThemes()).resolves.toEqual({
      items: [created],
      unusable: [],
      nextCursor: null,
    });
    const changed = await client.updateTheme({
      schemaVersion: 1,
      themeId: created.id,
      ifMatch: created.etag,
      scheme: { ...scheme, name: 'Changed' },
    });
    expect(changed).toMatchObject({ id: created.id, scheme: { ...scheme, name: 'Changed' } });
    expect(changed.etag).not.toBe(created.etag);
    await expect(
      client.deleteTheme({
        params: { themeId: changed.id },
        query: { ifMatch: changed.etag },
      }),
    ).resolves.toBeUndefined();
    await expect(client.listThemes()).resolves.toEqual({
      items: [],
      unusable: [],
      nextCursor: null,
    });
    expect(endpoint.requests.map((request) => [request.method, request.url.pathname])).toEqual([
      ['GET', prefix],
      ['POST', prefix],
      ['GET', prefix],
      ['PUT', `${prefix}/saved-midnight`],
      ['DELETE', `${prefix}/saved-midnight`],
      ['GET', prefix],
    ]);
  },
);

test.each(['web', 'desktop'] as const)(
  '%s reads every page of the theme list at the largest limit',
  async (host) => {
    const { client, endpoint } = clientOn(host);
    const first = await client.createTheme({ schemaVersion: 1, name: 'Midnight', scheme: SCHEME });
    const second = await client.createTheme({
      schemaVersion: 1,
      name: 'Noon',
      scheme: { ...SCHEME, name: 'Noon' },
    });
    const broken = {
      ...(host === 'web' ? { kind: 'unusable' as const } : {}),
      id: 'saved-broken',
      reason: 'invalid' as const,
      createdAt: host === 'web' ? '2026-11-20T08:30:00.000Z' : null,
    };
    const pages = (request: Request) =>
      new URL(request.url).searchParams.get('cursor') === null
        ? { items: [first], unusable: [broken], nextCursor: 'second-page' }
        : { items: [second], unusable: [], nextCursor: null };
    if (host === 'web') endpoint.answerCloud('me.settings.themes.list', pages);
    else endpoint.answerLocal('me.settings.themes.list', pages);

    await expect(client.listThemes()).resolves.toEqual({
      items: [first, second],
      unusable: [broken],
      nextCursor: null,
    });
    expect(
      endpoint.requests
        .filter(({ method, url }) => method === 'GET' && url.pathname.endsWith('/themes'))
        .map(({ url }) => Object.fromEntries(url.searchParams)),
    ).toEqual([{ limit: '100' }, { cursor: 'second-page', limit: '100' }]);
  },
);

function withLaterField<Answer extends object>(answer: Answer): Answer {
  return Object.assign({}, answer, { addedByALaterRelease: 'value' });
}

test.each(['web', 'desktop'] as const)(
  '%s confirms deletion for a future theme kind',
  async (host) => {
    const { client, endpoint } = clientOn(host);
    const deleted = () => Response.json({ kind: 'archived' });
    if (host === 'web') endpoint.answerCloud('me.settings.themes.delete', deleted);
    else endpoint.answerLocal('me.settings.themes.delete', deleted);
    await expect(
      client.deleteTheme({
        params: { themeId: 'saved-midnight' },
        query: { ifMatch: '"current"' },
      }),
    ).resolves.toBeUndefined();
  },
);

test.each(['web', 'desktop'] as const)(
  '%s reads theme answers that carry a field a later host added',
  async (host) => {
    const { client, endpoint } = clientOn(host);
    const theme = await client.createTheme({ schemaVersion: 1, name: 'Midnight', scheme: SCHEME });
    const broken = {
      ...(host === 'web' ? { kind: 'unusable' as const } : {}),
      id: 'saved-broken',
      reason: 'invalid' as const,
      createdAt: host === 'web' ? '2026-11-20T08:30:00.000Z' : null,
    };
    const page = () =>
      withLaterField({
        items: [withLaterField(theme)],
        unusable: [withLaterField(broken)],
        nextCursor: null,
      });
    const deleted = () => withLaterField({ kind: 'theme' as const, updatedAt: null, ...theme });
    if (host === 'web') {
      endpoint.answerCloud('me.settings.themes.list', page);
      endpoint.answerCloud('me.settings.themes.delete', deleted);
    } else {
      endpoint.answerLocal('me.settings.themes.list', page);
      endpoint.answerLocal('me.settings.themes.delete', deleted);
    }

    await expect(client.listThemes()).resolves.toMatchObject({
      items: [theme],
      unusable: [broken],
      nextCursor: null,
    });
    await expect(
      client.deleteTheme({ params: { themeId: theme.id }, query: { ifMatch: theme.etag } }),
    ).resolves.toBeUndefined();
  },
);

test.each(['web', 'desktop'] as const)(
  '%s keeps the themes it read when a later page of the list fails',
  async (host) => {
    const { client, endpoint } = clientOn(host);
    const first = await client.createTheme({ schemaVersion: 1, name: 'Midnight', scheme: SCHEME });
    const pages = (request: Request) =>
      new URL(request.url).searchParams.get('cursor') === null
        ? { items: [first], unusable: [], nextCursor: 'second-page' }
        : Response.json({ code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' }, { status: 503 });
    if (host === 'web') endpoint.answerCloud('me.settings.themes.list', pages);
    else endpoint.answerLocal('me.settings.themes.list', pages);

    const failed = await client.listThemes().then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failed).toBeInstanceOf(ThemeListIncomplete);
    expect(failed).toMatchObject({ read: { items: [first], unusable: [] } });
  },
);

test.each(['web', 'desktop'] as const)(
  '%s answers the failure itself when the first page of the theme list fails',
  async (host) => {
    const { client, endpoint } = clientOn(host);
    const refused = () =>
      Response.json({ code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' }, { status: 503 });
    if (host === 'web') endpoint.answerCloud('me.settings.themes.list', refused);
    else endpoint.answerLocal('me.settings.themes.list', refused);

    const failed = await client.listThemes().then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failed).toBeDefined();
    expect(failed).not.toBeInstanceOf(ThemeListIncomplete);
  },
);

test('desktop reads the theme list of an earlier background process, whose themes carry no createdAt, with null times', async () => {
  const { client, endpoint } = clientOn('desktop');
  const { createdAt: _createdAt, ...created } = await client.createTheme({
    schemaVersion: 1,
    name: 'Midnight',
    scheme: SCHEME,
  });
  endpoint.answerLocal('me.settings.themes.list', () =>
    Response.json({
      items: [created],
      unusable: [{ id: 'saved-broken', reason: 'invalid' }],
      nextCursor: null,
    }),
  );

  await expect(client.listThemes()).resolves.toEqual({
    items: [{ ...created, createdAt: null }],
    unusable: [{ id: 'saved-broken', reason: 'invalid', createdAt: null }],
    nextCursor: null,
  });
});

test('a web theme answer carrying keys this build does not know is read for the keys it knows', async () => {
  const { client, endpoint } = web();
  const later = { sharedWith: [] };
  endpoint.answerCloud('me.settings.themes.create', async (request: Request) => {
    const created = await endpoint.personalThemes.inTheCloud.create(request);
    return created instanceof Response ? created : { ...created, ...later };
  });
  endpoint.answerCloud('me.settings.themes.list', () => {
    const listed = endpoint.personalThemes.inTheCloud.list();
    return { ...listed, items: listed.items.map((theme) => ({ ...theme, ...later })) };
  });
  endpoint.answerCloud('me.settings.themes.replace', async (request: Request) => {
    const changed = await endpoint.personalThemes.inTheCloud.update(request);
    return changed instanceof Response ? changed : { ...changed, ...later };
  });

  const created = await client.createTheme({ schemaVersion: 1, name: 'Midnight', scheme: SCHEME });

  expect(created).toMatchObject({ schemaVersion: 1, id: 'saved-midnight', scheme: SCHEME });
  expect(created).not.toHaveProperty('sharedWith');
  await expect(client.listThemes()).resolves.toEqual({
    items: [created],
    unusable: [],
    nextCursor: null,
  });

  const replacement = { ...SCHEME, name: 'Midnight again' };
  const changed = await client.updateTheme({
    schemaVersion: 1,
    themeId: created.id,
    ifMatch: created.etag,
    scheme: replacement,
  });

  expect(changed).toMatchObject({ id: created.id, scheme: replacement });
  expect(changed.etag).not.toBe(created.etag);
  expect(changed).not.toHaveProperty('sharedWith');
});

test.each(['web', 'desktop'] as const)(
  '%s reports the same account refusal for settings and theme writes',
  async (host) => {
    const { client, endpoint } = clientOn(host);
    for (const operation of [
      'me.settings.update',
      'me.settings.themes.create',
      'me.settings.themes.replace',
      'me.settings.themes.delete',
    ] as const) {
      if (host === 'desktop') {
        endpoint.answerLocal(operation, () => endpoint.stateAnswer('signed_out'));
      } else {
        endpoint.answerCloud(operation, () =>
          Response.json(
            {
              code: 'CONFLICT',
              message: 'Different account',
              data: { reason: 'principal_mismatch' },
            },
            {
              status: 409,
              headers: { [CLOUD_RESPONSE_HEADER.authError]: CLOUD_AUTH_ERROR.principalMismatch },
            },
          ),
        );
      }
    }
    const theme = {
      themeId: 'saved-midnight',
      etag: `"standin.saved-midnight.${'0'.repeat(64)}"`,
    };
    await expect
      .soft(client.change({ set: { 'appearance.theme': 'dark' } }, false))
      .rejects.toBeInstanceOf(PersonalSettingsSignedOut);
    await expect
      .soft(client.createTheme({ schemaVersion: 1, name: SCHEME.name, scheme: SCHEME }))
      .rejects.toBeInstanceOf(PersonalSettingsSignedOut);
    await expect
      .soft(
        client.updateTheme({
          themeId: theme.themeId,
          ifMatch: theme.etag,
          schemaVersion: 1,
          scheme: SCHEME,
        }),
      )
      .rejects.toBeInstanceOf(PersonalSettingsSignedOut);
    await expect
      .soft(
        client.deleteTheme({
          params: { themeId: theme.themeId },
          query: { ifMatch: theme.etag },
        }),
      )
      .rejects.toBeInstanceOf(PersonalSettingsSignedOut);
  },
);

test('a refused theme list does not mark or replace the web settings answer', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
  const { client, endpoint, offline } = web();
  const reading = await client.read();
  endpoint.answerCloud('me.settings.themes.list', () => endpoint.stateAnswer('cloud_unreachable'));
  await expect(client.listThemes()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  vi.setSystemTime(new Date('2026-11-17T12:10:00.000Z'));
  offline(true);
  const held = await client.read();
  expect(held.cloudUnreachable).toEqual({ readAt: '2026-11-17T12:00:00.000Z' });
  expect(held.settings['appearance.theme']?.value).toEqual(
    reading.settings['appearance.theme']?.value,
  );
});

test.each(['web', 'desktop'] as const)(
  '%s carries usable themes in use and omits unusable records from the reading',
  async (host) => {
    const { client, endpoint, offline } = clientOn(host);
    const theme = {
      schemaVersion: 1,
      id: 'saved-midnight',
      etag: `"standin.midnight.${'a'.repeat(64)}"`,
      scheme: {
        name: 'Midnight',
        author: null,
        variant: 'dark',
        palette: Object.fromEntries(BASE16_SLOTS.map((slot) => [slot, '#121212'])),
      },
      createdAt: host === 'web' ? '2026-11-21T08:30:00.000Z' : null,
    };
    const answer = { settings: {} };
    const read = () =>
      Response.json({
        ...answer,
        savedThemesInUse: [theme, { ...theme, schemaVersion: 2 }, { id: 'broken' }],
      });
    endpoint.answerLocal('me.settings.get', read);
    endpoint.answerCloud('me.settings.get', read);
    expect((await client.read()).savedThemesInUse).toEqual([theme]);
    if (host === 'web') {
      offline(true);
      expect((await client.read()).savedThemesInUse).toEqual([theme]);
    } else {
      endpoint.answerLocal('me.settings.get', () => answer);
      expect((await client.read()).savedThemesInUse).toEqual([]);
    }
  },
);

test.each(['web', 'desktop'] as const)(
  '%s keeps a theme whose variant this build does not know, in the list and in use',
  async (host) => {
    const { client, endpoint } = clientOn(host);
    const dim = {
      schemaVersion: 1,
      id: 'saved-dim',
      etag: `"standin.dim.${'a'.repeat(64)}"`,
      scheme: {
        name: 'Dim',
        author: null,
        variant: 'dim',
        palette: Object.fromEntries(BASE16_SLOTS.map((slot) => [slot, '#222222'])),
      },
      ...(host === 'web'
        ? {
            kind: 'theme',
            createdAt: '2026-11-21T08:30:00.000Z',
            updatedAt: '2026-11-21T08:30:00.000Z',
          }
        : { createdAt: null }),
    };
    const list = () => Response.json({ items: [dim], unusable: [], nextCursor: null });
    endpoint.answerLocal('me.settings.themes.list', list);
    endpoint.answerCloud('me.settings.themes.list', list);
    const answer = { settings: {} };
    const read = () => Response.json({ ...answer, savedThemesInUse: [dim] });
    endpoint.answerLocal('me.settings.get', read);
    endpoint.answerCloud('me.settings.get', read);

    const listed = await client.listThemes();
    const inUse = (await client.read()).savedThemesInUse;

    expect(listed.items).toEqual([
      expect.objectContaining({ id: 'saved-dim', scheme: dim.scheme }),
    ]);
    expect(inUse).toEqual([expect.objectContaining({ id: 'saved-dim', scheme: dim.scheme })]);
  },
);

test('the desktop client rejects a settings reply without its map and accepts an empty map', async () => {
  const { client, endpoint } = clientOn('desktop');
  endpoint.answerLocal('me.settings.get', () => Response.json({}));
  endpoint.answerLocal('me.settings.update', () => Response.json({}));
  await expect.soft(client.read()).rejects.toThrow();
  await expect.soft(client.change({ reset: ['appearance.theme'] }, false)).rejects.toThrow();
  endpoint.answerLocal('me.settings.get', () => Response.json({ settings: {} }));
  expect((await client.read()).settings).toEqual({});
});
