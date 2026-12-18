import type {
  AccountSettingsList,
  SettingsAnswer,
  StoredValues,
} from '@inkeep/openknowledge-core/settings';
import { act } from '@testing-library/react';
import { afterEach, beforeEach, onTestFinished, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';
import {
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { dynamicActivate } from '@/lib/activate-locale';
import type { PersonalSettingsReading } from '@/lib/data/clients/personal-settings-client';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import { toast } from '@/lib/toast';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

export const PERSONAL_PAGE_HOSTS = ['Cloud web', 'desktop'] as const;
export type PersonalPageHost = (typeof PERSONAL_PAGE_HOSTS)[number];

beforeEach(() => dynamicActivate('en'));

afterEach(async () => {
  await act(async () => {
    await vi.waitFor(() => {
      if (queryClient.isMutating() > 0) throw new Error('A personal settings write is unfinished');
    });
  });
  cleanupCloudWeb();
  toast.clearAll();
});

export async function openPersonalSettingsPage(
  host: PersonalPageHost,
  settings: StoredValues = {},
  signedIn = true,
  options: {
    readonly themes?: SettingsApiOptions['themes'];
    readonly path?: string;
    readonly holdThemes?: boolean;
    readonly holdRead?: boolean;
    readonly themeListFailure?: boolean;
    readonly themeProvider?: boolean;
  } = {},
) {
  const writes: unknown[] = [];
  const readGate = Promise.withResolvers<void>();
  let releaseRead = readGate.resolve;
  onTestFinished(() => releaseRead());
  const themesGate = Promise.withResolvers<void>();
  let releaseThemes = themesGate.resolve;
  onTestFinished(() => releaseThemes());
  let read: (
    answer: SettingsAnswer<AccountSettingsList>,
  ) => SettingsAnswer<AccountSettingsList> & Pick<PersonalSettingsReading, 'cloudUnreachable'> = (
    answer,
  ) => answer;
  let refused = false;
  let heldChange:
    | {
        readonly reached: ReturnType<typeof Promise.withResolvers<void>>;
        readonly gate: ReturnType<typeof Promise.withResolvers<void>>;
      }
    | undefined;
  const change = async (request: Request, send: () => Promise<Response>) => {
    writes.push(await request.clone().json());
    if (heldChange !== undefined) {
      const held = heldChange;
      heldChange = undefined;
      held.reached.resolve();
      await held.gate.promise;
    }
    if (!refused) return send();
    refused = false;
    return Response.json(
      { defined: false, code: 'FORBIDDEN', message: 'This change was refused' },
      { status: 403 },
    );
  };
  function installWebReading(fake: SettingsApiFake) {
    if (options.holdRead) releaseRead = fake.hold('me.settings.get').release;
    if (options.holdThemes) releaseThemes = fake.hold('me.settings.themes.list').release;
    if (options.themeListFailure) fake.failEvery('me.settings.themes.list', { status: 503 });
  }
  const fake =
    host === 'Cloud web'
      ? renderCloudWebAt(
          options.path ?? '/~/account',
          { settings, themes: options.themes, themeProvider: options.themeProvider },
          undefined,
          installWebReading,
        ).fake
      : installSettingsApi({ account: signedIn ? SETTINGS_API_ACCOUNT : null });
  onTestFinished(() => fake.uninstall());
  if (host === 'Cloud web') {
    renderWithI18n(<BaseToaster />);
  } else installNotificationsApi();
  const desktop =
    host === 'desktop'
      ? await openDesktopWindow({
          windowKind: 'main',
          startAddress: options.path ?? '/~/account',
          themeProvider: options.themeProvider,
          prepare: (endpoint) => {
            const initialized = Promise.all([
              endpoint.personalSettings.set(settings),
              ...(options.themes ?? []).map(({ scheme }) =>
                endpoint.personalThemes.create(
                  new Request('https://local.test/v1/local/me/settings/themes', {
                    method: 'POST',
                    body: JSON.stringify({ schemaVersion: 1, name: scheme.name, scheme }),
                  }),
                ),
              ),
            ]);
            endpoint.answerLocal('me.settings.themes.list', async () => {
              await initialized;
              if (options.holdThemes) await themesGate.promise;
              return options.themeListFailure
                ? Response.json(
                    { defined: false, code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' },
                    { status: 503 },
                  )
                : endpoint.personalThemes.list();
            });
            endpoint.answerLocal('account.get', () =>
              signedIn
                ? {
                    kind: 'signed_in',
                    cloudOrigin: DESKTOP_CLOUD_SERVER,
                    accountId: SETTINGS_API_ACCOUNT.id,
                    email: SETTINGS_API_ACCOUNT.email,
                    saved: true,
                  }
                : { kind: 'signed_out', cloudOrigin: DESKTOP_CLOUD_SERVER },
            );
            endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
            endpoint.answerCloud('me.get', () => SETTINGS_API_ACCOUNT);
            endpoint.answerCloud('workspaces.list', () => ({ items: [], nextCursor: null }));
            endpoint.answerCloud('me.sharedDocuments.list', () => ({
              items: [],
              nextCursor: null,
            }));
            endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
            endpoint.answerCloud('me.joinableWorkspaces.list', () => ({
              items: [],
              nextCursor: null,
            }));
            endpoint.answerCloud('me.settings.themes.list', () => ({
              items: [],
              unusable: [],
              nextCursor: null,
            }));
            endpoint.answerLocal('me.settings.get', async () => {
              await initialized;
              if (options.holdRead) await readGate.promise;
              const answer = await endpoint.personalSettings.read();
              return Response.json({ ...answer, ...read(answer) });
            });
            endpoint.answerLocal('me.settings.update', (request) =>
              change(request, async () => {
                await initialized;
                const answer = await endpoint.personalSettings.change(request);
                return answer instanceof Response ? answer : Response.json(answer);
              }),
            );
          },
        })
      : undefined;
  if (desktop !== undefined) onTestFinished(() => desktop.endpoint.finish());
  return {
    fake,
    desktop,
    releaseThemes: () => releaseThemes(),
    releaseRead: () => releaseRead(),
    user: userEvent,
    get writes() {
      return desktop === undefined
        ? fake.requests
            .filter(({ operation }) => operation === 'me.settings.update')
            .map(({ body }) => body)
        : writes;
    },
    holdNextChange: () => {
      if (desktop === undefined) return fake.hold('me.settings.update', { phase: 'request' });
      const held = { reached: Promise.withResolvers<void>(), gate: Promise.withResolvers<void>() };
      heldChange = held;
      onTestFinished(() => held.gate.resolve());
      return { reached: held.reached.promise, release: held.gate.resolve };
    },
    refuseNextChange: () => {
      if (desktop === undefined) fake.failNext('me.settings.update', { status: 403 });
      else refused = true;
    },
    setRead: (next: typeof read) => {
      if (desktop === undefined)
        throw new Error('setRead changes the desktop read only; Cloud web serves the fake answer');
      read = next;
    },
    async refresh() {
      await act(() =>
        queryClient.invalidateQueries({
          predicate: (query) => query.queryKey.at(-1) === 'personal-settings',
        }),
      );
    },
    async settled() {
      await act(async () => {
        await vi.waitFor(() => {
          if (queryClient.isMutating() > 0)
            throw new Error('A personal settings write is unfinished');
        });
      });
    },
    async set(values: StoredValues) {
      if (desktop === undefined) await fake.changeAccountSettings(values);
      else await desktop.endpoint.personalSettings.set(values);
    },
  };
}
