import { type DocumentListEntry, DocumentListEntrySchema } from '@inkeep/openknowledge-core';
import type {
  CloudAssetStatusEntry,
  CloudAssetStatusEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { OfflineStatusProvider, useOfflineStatus } from '@/hooks/use-offline-status';
import { _resetAssetUploadStatus } from '@/lib/asset-upload-status';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { bindCloudConnectionSocket } from '@/lib/cloud-connection';
import { fakeCloudSocket } from '@/lib/cloud-connection.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { DeviceBrainSettingsHost } from '@/settings/root/DeviceBrainSettingsHost';
import { createAssetStatusRelay } from '../../../desktop/src/main/cloud/asset-status-relay';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

export const BRAIN = '11111111-2222-4333-8444-555555555555';
const CLOUD_SERVER = 'https://cloud.example';
export const defaultListing = DocumentListEntrySchema.array().parse([
  {
    kind: 'asset',
    path: 'remote.pdf',
    assetExt: 'pdf',
    mediaKind: 'pdf',
    size: 10,
    modified: '2026-11-15T22:00:00.000Z',
    referencedBy: [],
  },
  {
    kind: 'document',
    documentPath: 'welcome.md',
    docExt: '.md',
    path: 'welcome.md',
    size: 10,
    modified: '2026-11-15T22:00:00.000Z',
  },
]);
export const brain = {
  host: 'cloud',
  account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
  workspaceId: 'workspace',
  brainId: issued(parseCloudBrainId(BRAIN)),
} as const;
export const served: {
  listing: DocumentListEntry[];
  savedDocs: Set<string>;
  listedVersions: ReadonlyMap<string, string>;
} = {
  listing: defaultListing,
  savedDocs: new Set(),
  listedVersions: new Map(),
};
export const unsyncedWorkListeners = new Set<() => void>();
export const source = fakeCloudSocket('connected');
export const docContext = {
  activePath: null,
  activeTarget: null,
  isNewTabActive: false,
  closeTabs() {},
  closeDocument() {},
  openTarget() {},
  prewarm() {},
  async reconcileLocalRemoval() {},
  async reconcileLocalRename() {},
  poolEntries: [],
  providerPool: {
    async listLocalCopies() {
      return new Set(served.savedDocs);
    },
    addUnsyncedWorkListener(listener: () => void) {
      unsyncedWorkListeners.add(listener);
      return () => {
        unsyncedWorkListeners.delete(listener);
      };
    },
    documentPathsWithPendingEdits() {
      return [];
    },
  },
};

export function listedPages() {
  return pageListDouble({
    assetVersions: served.listedVersions,
    pageMeta: new Map(
      served.listing.flatMap((entry) =>
        entry.kind === 'document' && entry.documentPath
          ? [
              [
                entry.documentPath,
                { size: entry.size ?? 0, modified: entry.modified ?? '' },
              ] as const,
            ]
          : [],
      ),
    ),
  });
}

const { FileTree } = await import('./FileTree');

function Connection() {
  const status = useOfflineStatus();
  return (
    <output aria-label="connection" data-saved-pages={status.availability?.docs.size}>
      {status.connection}
    </output>
  );
}

export function treeRoot() {
  const root = document.querySelector('file-tree-container')?.shadowRoot;
  if (!root) throw new Error('FileTree shadow root missing');
  return root;
}

export function row(path: string) {
  const element = treeRoot().querySelector<HTMLElement>(
    `[data-type="item"][data-item-path="${path}"]`,
  );
  if (!element) throw new Error(`FileTree row missing: ${path}`);
  return element;
}

export function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

async function showCloudBrainInDesktopWindow() {
  const endpoint = createLocalEndpointStandIn();
  const connections = createDesktopClients({
    cloudServer: brain.account.server,
    ...endpoint.inputs,
  });
  installClients(connections);
  const reader = connections.thisComputer.deviceBrainSettings(brain);
  await reader.change({ set: { 'files.showHidden': true } }, false);
  const answerListing = async (request: Request) => {
    const body = request.method === 'GET' ? undefined : await request.text();
    const parsed = issued(parseNamespaceRequest(request.url, { body }));
    return namespaceListingResponse(parsed, served.listing, { revision: 1 });
  };
  endpoint.answerCloud('brains.files.list', answerListing);
  endpoint.answerCloud('brains.folders.revisions.get', answerListing);
  const listeners = new Set<(event: CloudAssetStatusEvent) => void>();
  const relay = createAssetStatusRelay({
    brainOf: () => BRAIN,
    windows: () => [...listeners].map((send) => ({ id: 1, send })),
  });
  const assetStatusSeed = vi.fn(
    async (): Promise<readonly CloudAssetStatusEntry[]> => relay.seed(BRAIN),
  );
  const statusBridge = {
    assetStatusSeed,
    onAssetStatus(listener: (event: CloudAssetStatusEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'linux',
      config: {},
      cloud: {
        ...statusBridge,
        listLocalOnly: async () => ({
          ok: true as const,
          entries: [{ name: '.env', kind: 'file' as const }],
          nextCursor: null,
          totalCount: 1,
          revision: 1,
        }),
      },
    },
  });
  enterBrain({
    brain,
    name: 'Cloud brain',
  });
  return { endpoint, reader, answerListing, relay, assetStatusSeed };
}

export type CloudBrainHost = Awaited<ReturnType<typeof showCloudBrainInDesktopWindow>>;

export function fixture(queryClient: QueryClient, showTree = true) {
  return (
    <QueryClientProvider client={queryClient}>
      <DeviceBrainSettingsHost brain={brain}>
        <OfflineStatusProvider>
          <TooltipProvider>
            <div className="flex h-96 w-80 flex-col">
              <Connection />
              {showTree && <FileTree />}
            </div>
          </TooltipProvider>
        </OfflineStatusProvider>
      </DeviceBrainSettingsHost>
    </QueryClientProvider>
  );
}

let releaseSocket: () => void = () => {};

export async function openCloudBrainWindow(): Promise<CloudBrainHost> {
  await commands.parkPointerOutsideViewport();
  served.listing = defaultListing;
  served.savedDocs = new Set();
  served.listedVersions = new Map();
  source.set('connected');
  const host = await showCloudBrainInDesktopWindow();
  releaseSocket = bindCloudConnectionSocket(source, source.closedOnPurpose);
  return host;
}

export function closeCloudBrainWindow() {
  releaseSocket();
  vi.useRealTimers();
  cleanup();
  _resetAssetUploadStatus();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  switchBrainScope({ brainPath: null });
}

export function expectAdjacentOptions(file: Element, button: Element) {
  expect(file.hasAttribute('data-item-has-context-menu-trigger')).toBe(true);
  const slot = issued(
    file.querySelector('[data-ok-status-mark]') ?? undefined,
  ).getBoundingClientRect();
  const lane = issued(
    file.querySelector('[data-item-section="action"]') ?? undefined,
  ).getBoundingClientRect();
  const options = button.getBoundingClientRect();
  const style = getComputedStyle(file);
  const rtl = style.direction === 'rtl';
  const gap = rtl ? slot.left - lane.right : lane.left - slot.right;
  expect(Math.abs(gap - Number.parseFloat(style.columnGap))).toBeLessThanOrEqual(0.5);
  const buttonInset = rtl ? lane.right - options.right : options.left - lane.left;
  expect(Math.abs(buttonInset)).toBeLessThanOrEqual(
    Number.parseFloat(getComputedStyle(button).marginInlineStart) + 0.5,
  );
}
