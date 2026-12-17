import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  BackgroundHostIconPlace,
  CloudAssetStatusEntry,
  CloudFolderActivityRow,
  CloudFolderBindResult,
  CloudFolderState,
  CloudFolderStateEvent,
  CloudFolderStuckDoc,
  OkDesktopBridge,
  OkDesktopWindowKind,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  type AnyRouter,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  type RouterHistory,
  RouterProvider,
  useRouter,
  useRouterState,
} from '@tanstack/react-router';
import { act, cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Fragment } from 'react';
import { vi } from 'vitest';
import {
  DEVICE_BACKGROUND_PROCESS_SECTION,
  findSettingsSection,
  SETTINGS_FOLDER_SYNC_SECTION,
} from '@/cloud-web/settings-sections';
import { TooltipProvider } from '@/components/ui/tooltip';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { _resetAssetUploadStatus } from '@/lib/asset-upload-status';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { BRAIN_SETTINGS_SEARCH_KEY, brainSettingsSearch } from '@/lib/brain-settings-address';
import { _resetCloudFolderState } from '@/lib/cloud-folder-state';
import { takeReportBugPrefill } from '@/lib/report-bug-prefill';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { Route as StartupRoute } from '@/routes/~/account_.background-process';
import { DeviceSettingsHost } from '@/settings/root/DeviceSettingsHost';
import type { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { SettingsSearchScope } from '@/settings/search/settings-search-scope.test-helper';
import { BrainFolderSyncSection } from '@/settings/sections/BrainFolderSyncSection';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CloudFolderBadge } from './CloudFolderBadge';

export const BRAIN_ID = '22222222-2222-4222-8222-222222222222';
const CLOUD_SERVER = 'https://ok.example.com';
export const BRAIN_URL = cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID);
export const FOLDER = '/Users/ada/Documents/Field notes';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

export function showCloudBrain() {
  const shown = {
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Field notes',
  } as const;
  const report = { kind: 'brain', ...shown } as const;
  enterBrain(shown);
  if (window.okDesktop?.windowKind === 'main') noteAppliedReport(report);
  return report;
}

function showLocalBrain(): void {
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    server: 'http://127.0.0.1:4100',
    name: 'Field notes',
    folder: FOLDER,
  });
}

export function folderState(overrides: Partial<CloudFolderState> = {}): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: FOLDER,
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: Date.now(),
    automaticRecovery: 'supported',
    ...overrides,
  };
}

export const LEGACY_RECOVERY = { automaticRecovery: 'unsupported-provider' } as const;

export function activityRow(
  overrides: Partial<CloudFolderActivityRow> = {},
): CloudFolderActivityRow {
  return {
    id: 'row-1',
    path: 'notes/today.md',
    kind: 'reached-cloud',
    at: Date.now(),
    detail: null,
    reason: null,
    unseen: false,
    ...overrides,
  };
}

export function stuckDoc(overrides: Partial<CloudFolderStuckDoc> = {}): CloudFolderStuckDoc {
  return {
    incidentId: 'incident-1',
    documentPath: 'notes/plan.md',
    relPath: 'notes/plan.md',
    reason: 'conflict',
    owner: 'user',
    shape: 'both-modified',
    detail: null,
    attempts: 1,
    since: Date.now() - 60_000,
    nextRetryAt: null,
    ...overrides,
  };
}

export interface Bridge {
  bindFolder: ReturnType<typeof vi.fn>;
  unbindFolder: ReturnType<typeof vi.fn>;
  openFolder: ReturnType<typeof vi.fn>;
  getFolderState: ReturnType<typeof vi.fn>;
  retryFolderDoc: ReturnType<typeof vi.fn>;
  repairFolderDoc: ReturnType<typeof vi.fn>;
  resolveFolderDoc: ReturnType<typeof vi.fn>;
  folderConflictContent: ReturnType<typeof vi.fn>;
  repairFolder: ReturnType<typeof vi.fn>;
  retryFolder: ReturnType<typeof vi.fn>;
  markFolderSeen: ReturnType<typeof vi.fn>;
  dismissFolderActivity: ReturnType<typeof vi.fn>;
  changeFolder: ReturnType<typeof vi.fn>;
  removeAsset: ReturnType<typeof vi.fn>;
  revealAsset: ReturnType<typeof vi.fn>;
  emit: (event: CloudFolderStateEvent) => void;
}

export interface DesktopOptions {
  readonly shown?: 'cloud' | 'local';
  readonly windowKind?: OkDesktopWindowKind;
  readonly platform?: string;
  readonly assetStatuses?: readonly CloudAssetStatusEntry[];
  readonly iconPlace?: IconPlaceAnswer | Promise<IconPlaceAnswer>;
}

type IconPlaceAnswer = BackgroundHostIconPlace | null;

function backgroundHostAnswering(iconPlace: IconPlaceAnswer | Promise<IconPlaceAnswer>) {
  return {
    iconPlace: () => Promise.resolve(iconPlace),
    status: async () => null,
    onStatus: () => () => {},
  } satisfies Pick<
    NonNullable<OkDesktopBridge['cloud']['backgroundHost']>,
    'iconPlace' | 'status' | 'onStatus'
  >;
}

export function installDesktop(
  seed: CloudFolderState | null,
  options: DesktopOptions = {},
): Bridge {
  const bridgeListeners = new Set<(event: CloudFolderStateEvent) => void>();
  const bindFolder = vi.fn(
    async (): Promise<CloudFolderBindResult> => ({ ok: true, folder: FOLDER }),
  );
  const unbindFolder = vi.fn(async () => ({ ok: true }) as const);
  const openFolder = vi.fn(async () => ({ ok: true as const }));
  const getFolderState = vi.fn(async () => seed);
  const ok = async () => ({ ok: true as const });
  const retryFolderDoc = vi.fn(ok);
  const repairFolderDoc = vi.fn(ok);
  const resolveFolderDoc = vi.fn(ok);
  const folderConflictContent = vi.fn(async () => null);
  const repairFolder = vi.fn(ok);
  const retryFolder = vi.fn(async () => {});
  const markFolderSeen = vi.fn(async () => {});
  const dismissFolderActivity = vi.fn(async () => {});
  const changeFolder = vi.fn(
    async (): Promise<CloudFolderBindResult> => ({ ok: true, folder: '/Users/ada/Elsewhere' }),
  );
  const removeAsset = vi.fn(ok);
  const revealAsset = vi.fn(ok);
  const assetStatuses = options.assetStatuses ?? [];
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: options.platform ?? 'darwin',
      windowKind: options.windowKind ?? 'main',
      config: {},
      cloud: {
        bindFolder,
        unbindFolder,
        openFolder,
        getFolderState,
        onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
          bridgeListeners.add(listener);
          return () => bridgeListeners.delete(listener);
        },
        retryFolderDoc,
        repairFolderDoc,
        resolveFolderDoc,
        folderConflictContent,
        repairFolder,
        retryFolder,
        markFolderSeen,
        dismissFolderActivity,
        changeFolder,
        removeAsset,
        revealAsset,
        assetStatusSeed: async () => assetStatuses,
        localRender: async () => null,
        onLocalFilesChanged: () => () => {},
        onAssetStatus: () => () => {},
        ...(options.iconPlace === undefined
          ? {}
          : { backgroundHost: backgroundHostAnswering(options.iconPlace) }),
      },
    },
  });
  if ((options.shown ?? 'cloud') === 'cloud') showCloudBrain();
  else showLocalBrain();
  return {
    bindFolder,
    unbindFolder,
    openFolder,
    getFolderState,
    retryFolderDoc,
    repairFolderDoc,
    resolveFolderDoc,
    folderConflictContent,
    repairFolder,
    retryFolder,
    markFolderSeen,
    dismissFolderActivity,
    changeFolder,
    removeAsset,
    revealAsset,
    emit: (event) => {
      for (const listener of bridgeListeners) listener(event);
    },
  };
}

export function uninstallDesktop(): void {
  cleanup();
  switchBrainScope({ brainPath: null });
  _resetCloudFolderState();
  _resetAppliedWindowView();
  _resetAssetUploadStatus();
  window.localStorage.clear();
  takeReportBugPrefill();
  window.location.hash = '';
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
}

export const EDITOR_PATH = '/team/field-notes/';
export const SETTINGS_PATH = `${EDITOR_PATH}?${BRAIN_SETTINGS_SEARCH_KEY}=${SETTINGS_FOLDER_SYNC_SECTION}`;

export function inFolderSyncSettings(router: Pick<AnyRouter, 'state'>): boolean {
  return (
    brainSettingsSearch(router.state.location.search).settings === SETTINGS_FOLDER_SYNC_SECTION
  );
}

function FolderSyncSearched({ query }: { readonly query: string }) {
  const section = findSettingsSection('project', SETTINGS_FOLDER_SYNC_SECTION);
  if (section === null) throw new Error('The brain has no Folder sync page.');
  return (
    <SettingsSearchScope query={query} section={section}>
      <BrainFolderSyncSection brainName="Field notes" />
    </SettingsSearchScope>
  );
}

function FolderSyncWhenOpen({ search }: { readonly search: string | undefined }) {
  const router = useRouter();
  const open = useRouterState({ select: () => inFolderSyncSettings(router) });
  if (!open) return null;
  return search === undefined ? (
    <BrainFolderSyncSection brainName="Field notes" />
  ) : (
    <FolderSyncSearched query={search} />
  );
}

export function renderFolderSync({
  at = 'settings',
  badge = true,
  device,
  history,
  search,
}: {
  readonly at?: 'editor' | 'settings';
  readonly badge?: boolean;
  readonly device?: ReturnType<typeof createDeviceSettingsFixture>;
  readonly history?: RouterHistory;
  readonly search?: string;
} = {}) {
  const client = device?.client ?? new QueryClient();
  const SettingsHost = device === undefined ? Fragment : DeviceSettingsHost;
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <SettingsHost>
          <TooltipProvider>
            {badge ? <CloudFolderBadge /> : null}
            <Outlet />
          </TooltipProvider>
        </SettingsHost>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: DEVICE_BACKGROUND_PROCESS_SECTION.home.path,
        component: StartupRoute.options.component,
      }),
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain/',
        validateSearch: brainSettingsSearch,
        component: () => <FolderSyncWhenOpen search={search} />,
      }),
    ]),
    history:
      history ??
      createMemoryHistory({ initialEntries: [at === 'editor' ? EDITOR_PATH : SETTINGS_PATH] }),
  });
  return { ...renderWithI18n(<RouterProvider router={router} />), router };
}

export function renderBadge() {
  return renderFolderSync({ at: 'editor' });
}

export async function openFolderSyncSettings(
  router: ReturnType<typeof renderFolderSync>['router'],
): Promise<void> {
  await act(async () => {
    router.history.push(SETTINGS_PATH);
  });
  await screen.findByRole('region', { name: 'Folder sync' });
}

export async function openBadge(): Promise<HTMLElement> {
  const trigger = await screen.findByTestId('cloud-folder-badge');
  await userEvent.click(trigger);
  return trigger;
}
