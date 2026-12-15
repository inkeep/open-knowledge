import { PICKER_LOCALES } from '@inkeep/openknowledge-core/i18n/locales';
import {
  createPublicApiClient,
  PUBLIC_API_ERROR_STATUS_MAP,
  refusalData,
} from '@inkeep/openknowledge-core/public-api';
import type { Decorator } from '@storybook/react-vite';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect, useId, useLayoutEffect, useState } from 'react';
import { expect, waitFor, within } from 'storybook/test';
import { Badge } from '@/components/ui/base-badge';
import { BaseToaster } from '@/components/ui/base-toast';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { createQueryClient } from '@/lib/data/query-client';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import type {
  SettingsWriteClients,
  SettingsWriteHost,
  UnrevisionedSettingsWrite,
} from '@/lib/data/settings-write';
import { toast } from '@/lib/toast';
import type { SettingsBinding } from './settings-binding';
import type { SettingsSelectOption } from './settings-select-row';

export const STORY_OUTCOMES = ['saves', 'fails', 'never answers'] as const;

export const DETAILS_STORY_OUTCOMES = [...STORY_OUTCOMES, 'declines'] as const;

export type StoryOutcome = (typeof DETAILS_STORY_OUTCOMES)[number];

type StorySettings = Readonly<Record<string, string | boolean>>;

type StoryScope = SettingsLayerScope<'account'>;

export type StoryBinding<TSettings extends StorySettings> = SettingsBinding<
  StoryScope,
  Partial<TSettings>,
  TSettings,
  TSettings
>;

export const STORY_SCOPE: StoryScope = { layer: 'account', accountId: 'settings-kit-story' };

const STORY_ANSWER_MS = 600;

function storyApi(answer: () => Promise<Response>) {
  return createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation: 'full',
    origin: window.location.origin,
    fetch: answer,
  });
}

const UNREACHABLE: SettingsWriteClients = {
  accountApi: storyApi(() =>
    Promise.reject(new TypeError('Settings kit stories send no requests.')),
  ),
  brainApi: () =>
    storyApi(() => Promise.reject(new TypeError('Settings kit stories send no requests.'))),
};

const STORY_HOST: SettingsWriteHost = {
  ...UNREACHABLE,
  closingPage: UNREACHABLE,
};

const STORY_BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';

function apiRefusal(
  code: keyof typeof PUBLIC_API_ERROR_STATUS_MAP,
  body: { readonly message: string; readonly data?: object },
): Promise<never> {
  const status = PUBLIC_API_ERROR_STATUS_MAP[code];
  const answer = () =>
    Promise.resolve(
      new Response(JSON.stringify({ defined: true, code, ...body }), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  return storyApi(answer)
    .brains.update({ brainId: STORY_BRAIN_ID, name: 'Atwater Vineyards' })
    .then((): never => {
      throw new Error(`The story API answered ${status} with success.`);
    });
}

function lostAnswer(): DOMException {
  return new DOMException('signal timed out', 'TimeoutError');
}

interface StoryServer<TSettings extends StorySettings> {
  readonly read: () => Promise<TSettings>;
  readonly save: (patch: Partial<TSettings>) => Promise<TSettings>;
}

function createStoryServer<TSettings extends StorySettings>(
  saved: TSettings,
  outcome: StoryOutcome,
) {
  let stored = saved;
  let connected = false;
  async function answerSoon() {
    await new Promise<void>((resolve) => setTimeout(resolve, STORY_ANSWER_MS));
    if (!connected) await apiRefusal('UNAUTHORIZED', { message: 'The story session has ended.' });
  }
  return {
    connect: () => {
      connected = true;
      return () => {
        connected = false;
      };
    },
    read: async () => {
      await answerSoon();
      if (outcome === 'never answers') throw lostAnswer();
      return stored;
    },
    save: async (patch: Partial<TSettings>) => {
      await answerSoon();
      switch (outcome) {
        case 'saves':
          stored = { ...stored, ...patch };
          return stored;
        case 'fails':
          return apiRefusal('SERVICE_UNAVAILABLE', {
            message: 'The service is busy. Try again shortly.',
          });
        case 'declines':
          return apiRefusal('CONFLICT', {
            message: 'Another brain in the workspace holds this alias.',
            data: refusalData({ reason: 'alias_taken' }),
          });
        case 'never answers':
          throw lostAnswer();
      }
    },
  };
}

function storySettingsWrite<TSettings extends StorySettings>(
  server: StoryServer<TSettings>,
): UnrevisionedSettingsWrite<StoryScope, Partial<TSettings>, TSettings, TSettings> {
  return {
    operation: 'me.settings.update',
    revisioned: false,
    resource: (scope) => ['settings-kit-story', scope.accountId],
    staleReads: () => [],
    reread: () => server.read(),
    settings: (patch) => Object.entries(patch).map(([path, value]) => ({ path, value })),
    settingOf: (read, path) => read[path],
    store: (answer) => answer,
    send: (_host, _scope, patch) => server.save(patch),
  };
}

export function useStorySettings<TSettings extends StorySettings>(
  saved: TSettings,
  outcome: StoryOutcome,
): { readonly binding: StoryBinding<TSettings>; readonly read: TSettings } {
  const id = useId();
  const [server] = useState(() => createStoryServer(saved, outcome));
  useLayoutEffect(() => server.connect(), [server]);
  const [binding] = useState(() => ({
    host: STORY_HOST,
    scope: { ...STORY_SCOPE, accountId: `${STORY_SCOPE.accountId}-${id}` },
    write: storySettingsWrite(server),
  }));
  const { data } = useQuery({
    queryKey: binding.write.resource(binding.scope),
    queryFn: () => binding.write.reread(binding.host, binding.scope),
    initialData: saved,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return { binding, read: data ?? saved };
}

export async function expectSavedNotice(canvasElement: HTMLElement, title: string) {
  const preview = within(canvasElement.ownerDocument.body);
  const notice = await waitFor(
    () => {
      const tray = preview.getByRole('region', { name: 'Notifications' });
      return within(tray).getByRole('dialog', { name: title });
    },
    { timeout: 4000 },
  );
  await waitFor(() => expect(within(notice).getByText(title)).toBeVisible(), { timeout: 3000 });
}

export function pickerLanguages(): readonly SettingsSelectOption[] {
  return PICKER_LOCALES.map((locale) => ({
    value: locale,
    label: new Intl.DisplayNames([locale], { type: 'language' }).of(locale) ?? locale,
    lang: locale,
  }));
}

export function StoryPersonTag({
  variant,
  children,
}: {
  readonly variant: 'gray' | 'warning';
  readonly children: ReactNode;
}) {
  return (
    <Badge variant={variant} size="sm">
      {children}
    </Badge>
  );
}

function SettingsKitProviders({
  toasts,
  children,
}: {
  readonly toasts: boolean;
  readonly children: ReactNode;
}) {
  const [client] = useState(createQueryClient);
  useEffect(
    () => () => {
      toast.clearAll();
    },
    [],
  );
  return (
    <QueryClientProvider client={client}>
      {children}
      {toasts ? <BaseToaster /> : null}
    </QueryClientProvider>
  );
}

export const withSettingsKit: Decorator = (Story, { args, viewMode }) => (
  <SettingsKitProviders key={String(args.outcome)} toasts={viewMode !== 'docs'}>
    <Story />
  </SettingsKitProviders>
);
