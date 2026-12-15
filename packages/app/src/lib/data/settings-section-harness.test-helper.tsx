import { canonicalCloudBrainPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  type BrainIdentity,
  brainIdOnWire,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import {
  type BrainCapabilityList,
  createPublicApiClient,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { I18nProvider } from '@lingui/react';
import {
  focusManager,
  onlineManager,
  type QueryClient,
  QueryClientProvider,
  useQuery,
} from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { ThemeProvider } from 'next-themes';
import { type ReactNode, useSyncExternalStore } from 'react';
import { onTestFinished, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BrainScopeBoundary } from '@/cloud-web/BrainScopeBoundary';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { i18n } from '@/lib/i18n';
import { publicApiFetch } from '@/lib/public-api-client';
import { toast } from '@/lib/toast';
import {
  installNotificationsApi,
  type NotificationsApiFake,
} from '@/notifications/notifications-api.test-helper';
import {
  type BrainSettingsPlace,
  type ConnectBrain,
  SettingsRoot,
} from '@/settings/root/settings-root';
import { queryClient } from './query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
} from './settings-api.test-helper';
import { workspaceListReadOptions } from './settings-reads';
import type { SettingsWriteHost } from './settings-write';
import { createSameOriginSettingsWriteHost } from './settings-write-host.test-helper';

type NotificationsApiOptions = NonNullable<Parameters<typeof installNotificationsApi>[0]>;

export interface SettingsSectionHarnessOptions extends SettingsApiOptions {
  readonly brainPath?: string | null;
  readonly notifications?: NotificationsApiOptions;
  readonly fetchWrapper?: Parameters<typeof installClientFetchWrapper>[0];
  readonly brain?: BrainIdentity;
  readonly connect?: ConnectBrain;
  readonly capabilities?: BrainCapabilityList;
}

export function cloudBrainIdentity(brainId: string): BrainIdentity {
  const server = parseCloudServer(location.origin);
  const parsed = parseCloudBrainId(brainId);
  if (server === undefined || parsed === undefined)
    throw new Error(`not a Cloud brain: ${brainId}`);
  return { host: 'cloud', server, brainId: parsed };
}

export function deviceBrainIdentity(brainId: string): BrainIdentity {
  const parsed = parseDeviceBrainId(brainId);
  if (parsed === undefined) throw new Error(`not a brain on this computer: ${brainId}`);
  return { host: 'device', brainId: parsed };
}

export const connectThroughSettingsFake: ConnectBrain = async (brain) => ({
  api: createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation: 'except-outputs',
    ...(brain.host === 'cloud'
      ? { origin: brain.server, basePath: canonicalCloudBrainPath(brain.brainId) }
      : { origin: location.origin }),
    fetch: publicApiFetch('project', 'no-store'),
  }),
  brainId: brainIdOnWire(brain),
});

export function fakeSettingsPlace(
  brain: BrainIdentity,
  connect: ConnectBrain = connectThroughSettingsFake,
  capabilities?: BrainCapabilityList,
): BrainSettingsPlace {
  if (brain.host === 'device') return { brain, connect };
  return {
    brain,
    accountId: SETTINGS_API_ACCOUNT.userId,
    connect,
    ...(capabilities === undefined ? {} : { capabilities }),
  };
}

export interface SettingsSectionView {
  readonly host: SettingsWriteHost;
  readonly queries: QueryClient;
  readonly brainPath: string | null;
}

export interface SettingsSectionHarness {
  readonly fake: SettingsApiFake;
  readonly notifications: NotificationsApiFake;
  readonly queries: QueryClient;
  readonly host: SettingsWriteHost;
  readonly user: typeof userEvent;
  switchBrain(brainPath: string | null): void;
  pageHide(): void;
  settled(): Promise<void>;
}

function settingsWriteHost(): SettingsWriteHost {
  return createSameOriginSettingsWriteHost();
}

interface RequestedBrainPath {
  current(): string | null;
  request(brainPath: string | null): void;
  subscribe(listener: () => void): () => void;
}

function requestedBrainPath(initial: string | null): RequestedBrainPath {
  let requested = initial;
  const listeners = new Set<() => void>();
  return {
    current: () => requested,
    request: (brainPath) => {
      requested = brainPath;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function BrainBoundary({
  section,
  host,
  queries,
  requested,
}: {
  readonly section: (view: SettingsSectionView) => ReactNode;
  readonly host: SettingsWriteHost;
  readonly queries: QueryClient;
  readonly requested: RequestedBrainPath;
}) {
  const brainPath = useSyncExternalStore(requested.subscribe, requested.current);
  return (
    <BrainScopeBoundary brainPath={brainPath} fallback={null}>
      {section({ host, queries, brainPath })}
    </BrainScopeBoundary>
  );
}

export function mountSettingsSection(
  section: (view: SettingsSectionView) => ReactNode,
  options: SettingsSectionHarnessOptions = {},
): SettingsSectionHarness {
  const scopeBefore = getBrainScope();
  const queries = queryClient;
  let fake: SettingsApiFake | undefined;
  onTestFinished(async () => {
    cleanup();
    try {
      await vi.waitFor(() => {
        if (queries.isMutating() > 0)
          throw new Error('a settings write the test started is still in flight at teardown');
      });
    } finally {
      toast.clearAll();
      queries.clear();
      focusManager.setFocused(undefined);
      onlineManager.setOnline(true);
      vi.useRealTimers();
      switchBrainScope(scopeBefore);
      localStorage.clear();
      sessionStorage.clear();
      vi.unstubAllGlobals();
      fake?.uninstall();
    }
  });

  const {
    brainPath = null,
    notifications: notificationOptions,
    fetchWrapper,
    brain,
    connect = connectThroughSettingsFake,
    capabilities,
    ...settings
  } = options;
  const notifications = installNotificationsApi(notificationOptions);
  fake = installSettingsApi(settings);
  if (fetchWrapper !== undefined) installClientFetchWrapper(fetchWrapper);
  switchBrainScope({ brainPath });
  const requested = requestedBrainPath(brainPath);
  const host = settingsWriteHost();
  const place = brain === undefined ? null : fakeSettingsPlace(brain, connect, capabilities);

  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queries}>
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          storageKey="ok-theme-v1"
        >
          <TooltipProvider>
            <SettingsRoot place={place}>
              <BrainBoundary
                section={section}
                host={host}
                queries={queries}
                requested={requested}
              />
            </SettingsRoot>
            <BaseToaster />
          </TooltipProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );

  return {
    fake,
    notifications,
    queries,
    host,
    user: userEvent,
    switchBrain(next) {
      act(() => requested.request(next));
    },
    pageHide() {
      act(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      });
    },
    async settled() {
      await act(() =>
        vi.waitFor(() => {
          if (queries.isMutating() > 0) throw new Error('a settings write is still in flight');
        }),
      );
    },
  };
}

type ListedWorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];

export function ListedWorkspace({
  host,
  accountId,
  workspaceId,
  children,
}: {
  readonly host: SettingsWriteHost;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly children: (entry: ListedWorkspaceEntry) => ReactNode;
}) {
  const list = useQuery(workspaceListReadOptions(host, { accountId }));
  const entry = list.data?.items.find((candidate) => candidate.id === workspaceId);
  return entry === undefined ? null : children(entry);
}
