import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  BackgroundHostStatus,
  CloudAssetLinkLease,
  CloudAssetRemoveResult,
  CloudAssetRevealResult,
  CloudAssetStatusEntry,
  CloudAssetStatusEvent,
  CloudAssetWriteResult,
  CloudAssetWriteTarget,
  CloudFolderCommandResult,
  CloudFolderState,
  CloudFolderStateEvent,
  CloudFolderStuckDoc,
  CloudLocalRender,
  CloudSyncedFile,
  CloudSyncedItem,
  CloudSyncedOpenResult,
  CloudSyncedRevealResult,
  OkDesktopBridge,
  SaveFileRequest,
  SaveFileResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainSettingCapabilities } from '@inkeep/openknowledge-core/public-api';
import { BRAIN_SETTINGS, createSettingsReader } from '@inkeep/openknowledge-core/settings';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { _resetAssetUploadStatus } from '@/lib/asset-upload-status';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { _resetCloudFolderState } from '@/lib/cloud-folder-state';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { readKey } from '@/lib/data/settings-keys';
import { _resetLocalRender } from '@/lib/local-render';
import { _resetSyncedFolder } from '@/lib/synced-folder';
import { assetIdOf } from '@/test-utils/asset-versions-fetch.test-helper';
import { linkedAssetItem } from '@/test-utils/file-items.test-helper';

export const DESKTOP_CLOUD_BRAIN_ID = '0195ca00-0000-7000-8000-0000000000d1';
const DESKTOP_CLOUD_SERVER = 'https://cloud.example';
export const DESKTOP_CLOUD_BRAIN_URL = cloudBrainBaseUrl(
  DESKTOP_CLOUD_SERVER,
  DESKTOP_CLOUD_BRAIN_ID,
);

export const DESKTOP_CLOUD_PATH_DOWNLOAD = `${DESKTOP_CLOUD_SERVER}/v1/brains/${DESKTOP_CLOUD_BRAIN_ID}/assets/download`;

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

export const LOCAL_RENDER_PREFIX = 'ok-local-asset://0123456789abcdef0123456789abcdef/';

export const DESKTOP_CLOUD_ASSET_LINKS = 'https://desktop-cloud-asset-link.invalid/';

const DESKTOP_CLOUD_ACCOUNT_ID = 'usr_ada';

interface DesktopWriteCall {
  readonly file: File;
  readonly target: CloudAssetWriteTarget;
}

export interface DesktopCloudHost {
  readonly endpoint: LocalEndpointStandIn;
  readonly writes: DesktopWriteCall[];
  readonly removes: string[];
  readonly reveals: string[];
  readonly retries: string[];
  readonly leases: string[];
  readonly downloads: SaveFileRequest[];
  readonly syncedReveals: CloudSyncedItem[];
  readonly syncedOpens: CloudSyncedFile[];
  answer(
    result:
      | CloudAssetWriteResult
      | ((call: DesktopWriteCall) => CloudAssetWriteResult | Promise<CloudAssetWriteResult>),
  ): void;
  answerRemove(result: CloudAssetRemoveResult): void;
  answerReveal(result: CloudAssetRevealResult): void;
  answerRetry(result: CloudFolderCommandResult): void;
  answerDownload(result: SaveFileResult | Error): void;
  answerSyncedReveal(result: CloudSyncedRevealResult | Error): void;
  answerSyncedOpen(result: CloudSyncedOpenResult | Error): void;
  setBound(bound: boolean, overrides?: Partial<CloudFolderState>): void;
  setAgent(status: BackgroundHostStatus): void;
  holdAgentStatusReads(): () => Promise<void>;
  stick(stuck: readonly CloudFolderStuckDoc[]): void;
  failFolderStateReads(error: Error): void;
  failRetries(error: Error): void;
  seed(entries: readonly CloudAssetStatusEntry[]): void;
  emit(event: CloudAssetStatusEvent): void;
  renderLocally(
    answer: CloudLocalRender | null | ((asked: number) => Promise<CloudLocalRender | null>),
  ): void;
  localRenderAsks(): number;
  statusListenerCount(): number;
  uninstall(): void;
}

function forgetAssetLinks(): void {
  queryClient.removeQueries({
    queryKey: readKey(DESKTOP_CLOUD_ACCOUNT_ID, ['brains', 'assets', 'lookup']),
  });
}

export function answerAsAnEmptyCloudBrain(
  endpoint: LocalEndpointStandIn,
  assetLinkFor: (path: string) => string = (path) => `${DESKTOP_CLOUD_ASSET_LINKS}${path}`,
): LocalEndpointStandIn {
  endpoint.answerCloud('brains.skills.list', () => ({
    items: [],
    nextCursor: null,
    etag: null,
    hostAliases: {},
  }));
  const settings = createSettingsReader({
    settings: BRAIN_SETTINGS,
    source: { load: async () => ({ kind: 'stored', values: {} }) },
  });
  endpoint.answerCloud('brains.settings.get', async () =>
    settings.read((facts) =>
      brainSettingCapabilities({
        ...facts,
        kind: 'role',
        role: 'editor',
        workspaceReadOnly: false,
      }),
    ),
  );
  endpoint.answerCloud('brains.files.list', () => ({
    status: 200,
    headers: {},
    body: { items: [], nextCursor: null, folderRevision: '0' },
  }));
  endpoint.answerCloud('brains.assets.lookup', (request) => {
    const path = new URL(request.url).searchParams.get('path') ?? '';
    return linkedAssetItem(path, assetLinkFor(path), { id: assetIdOf(path) });
  });
  return endpoint;
}

function boundFolderState(
  projectUrl: string,
  stuck: readonly CloudFolderStuckDoc[],
  overrides: Partial<CloudFolderState> = {},
): CloudFolderState {
  return {
    projectUrl,
    folder: '/Users/someone/Knowledge',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck,
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 0,
    ...overrides,
  };
}

export interface DesktopCloudHostOptions {
  readonly bound: boolean;
  readonly endpoint?: LocalEndpointStandIn;
  readonly platform?: OkDesktopBridge['platform'];
  readonly agent?: BackgroundHostStatus;
  readonly cloudServer?: string;
}

export function installDesktopCloudHost(options: DesktopCloudHostOptions): DesktopCloudHost {
  _resetSyncedFolder();
  _resetCloudFolderState();
  _resetAssetUploadStatus();
  _resetLocalRender();
  const server = issued(parseCloudServer(options.cloudServer ?? DESKTOP_CLOUD_SERVER));
  const brainUrl = cloudBrainBaseUrl(server, DESKTOP_CLOUD_BRAIN_ID);
  const endpoint = options.endpoint ?? answerAsAnEmptyCloudBrain(createLocalEndpointStandIn());
  const writes: DesktopWriteCall[] = [];
  const removes: string[] = [];
  const reveals: string[] = [];
  const retries: string[] = [];
  const leases: string[] = [];
  const downloads: SaveFileRequest[] = [];
  const syncedReveals: CloudSyncedItem[] = [];
  const syncedOpens: CloudSyncedFile[] = [];
  const statusListeners = new Set<(event: CloudAssetStatusEvent) => void>();
  const emit = (event: CloudAssetStatusEvent): void => {
    for (const listener of statusListeners) listener(event);
  };
  let localRenderAnswer: (asked: number) => Promise<CloudLocalRender | null> = async () => null;
  let localRenderAsked = 0;
  let seeded: readonly CloudAssetStatusEntry[] = [];
  let stuck: readonly CloudFolderStuckDoc[] = [];
  let folderStateFailure: Error | null = null;
  let retryFailure: Error | null = null;
  let removeAnswer: CloudAssetRemoveResult = { ok: true };
  let revealAnswer: CloudAssetRevealResult = { ok: true };
  let retryAnswer: CloudFolderCommandResult = { ok: true };
  let downloadAnswer: SaveFileResult | Error = { status: 'saved' };
  let syncedRevealAnswer: CloudSyncedRevealResult | Error = { ok: true };
  let syncedOpenAnswer: CloudSyncedOpenResult | Error = { ok: true };
  let bound = options.bound;
  let boundOverrides: Partial<CloudFolderState> = {};
  const folderStateListeners = new Set<(event: CloudFolderStateEvent) => void>();
  let agentStatus = options.agent ?? null;
  const agentListeners = new Set<(status: BackgroundHostStatus) => void>();
  let agentReadGate: Promise<void> | null = null;
  const agentReads: Promise<unknown>[] = [];
  let answer: (call: DesktopWriteCall) => CloudAssetWriteResult | Promise<CloudAssetWriteResult> = (
    call,
  ) => ({
    ok: true,
    path: call.target.folder ? `${call.target.folder}/${call.file.name}` : call.file.name,
    deduped: false,
  });
  const backgroundHost =
    options.agent === undefined
      ? {}
      : {
          backgroundHost: {
            addresses: async () => null,
            status: () => {
              const answer = agentStatus;
              const gate = agentReadGate;
              const read = gate === null ? Promise.resolve(answer) : gate.then(() => answer);
              agentReads.push(read);
              return read;
            },
            onStatus: (listener: (status: BackgroundHostStatus) => void) => {
              agentListeners.add(listener);
              return () => {
                agentListeners.delete(listener);
              };
            },
          } satisfies Pick<
            NonNullable<OkDesktopBridge['cloud']['backgroundHost']>,
            'status' | 'onStatus' | 'addresses'
          >,
        };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      config: {},
      shell: {
        saveFile: async (request: SaveFileRequest) => {
          downloads.push(request);
          if (downloadAnswer instanceof Error) throw downloadAnswer;
          return downloadAnswer;
        },
      },
      cloud: {
        getFolderState: async ({ projectUrl }: { projectUrl: string }) => {
          if (folderStateFailure !== null) throw folderStateFailure;
          return bound && projectUrl === brainUrl
            ? boundFolderState(brainUrl, stuck, boundOverrides)
            : null;
        },
        onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
          folderStateListeners.add(listener);
          return () => {
            folderStateListeners.delete(listener);
          };
        },
        retryFolderDoc: async ({ documentPath }: { projectUrl: string; documentPath: string }) => {
          retries.push(documentPath);
          return retryAnswer;
        },
        retryAsset: async ({ relPath }: { relPath: string }) => {
          if (retryFailure !== null) throw retryFailure;
          const held = stuck.find((doc) => doc.relPath === relPath);
          if (held === undefined) {
            return { ok: false, reason: 'not-stuck', message: 'This file is not held.' };
          }
          retries.push(held.documentPath);
          return retryAnswer;
        },
        removeAsset: async ({ relPath }: { relPath: string }) => {
          removes.push(relPath);
          if (removeAnswer.ok) emit({ kind: 'removed', relPath });
          return removeAnswer;
        },
        revealAsset: async ({ relPath }: { relPath: string }) => {
          reveals.push(relPath);
          return revealAnswer;
        },
        revealSyncedItem: async (item: CloudSyncedItem) => {
          syncedReveals.push(item);
          if (syncedRevealAnswer instanceof Error) throw syncedRevealAnswer;
          return syncedRevealAnswer;
        },
        openSyncedFile: async (item: CloudSyncedFile) => {
          syncedOpens.push(item);
          if (syncedOpenAnswer instanceof Error) throw syncedOpenAnswer;
          return syncedOpenAnswer;
        },
        writeAsset: async (file: File, target: CloudAssetWriteTarget) => {
          const call = { file, target };
          writes.push(call);
          return answer(call);
        },
        leaseAssetLink: async ({
          projectUrl,
          action,
          relPath,
          parentPath,
        }: CloudAssetLinkLease) => {
          const lease = `${action} ${relPath} ${parentPath}`;
          leases.push(projectUrl === brainUrl ? lease : `${lease} for ${projectUrl}`);
          return { ok: true };
        },
        assetStatusSeed: async () => seeded,
        localRender: () => {
          localRenderAsked += 1;
          return localRenderAnswer(localRenderAsked);
        },
        onLocalFilesChanged: () => () => {},
        onAssetStatus: (listener: (event: CloudAssetStatusEvent) => void) => {
          statusListeners.add(listener);
          return () => {
            statusListeners.delete(listener);
          };
        },
        ...backgroundHost,
      },
    },
  });
  installClients(
    createDesktopClients({
      cloudServer: server,
      endpoint: endpoint.inputs.endpoint,
      fetch: endpoint.inputs.fetch,
      WebSocket: endpoint.inputs.WebSocket,
      backgroundHost: endpoint.inputs.backgroundHost,
    }),
  );
  forgetAssetLinks();
  const brain = {
    host: 'cloud',
    account: { server, accountId: DESKTOP_CLOUD_ACCOUNT_ID },
    workspaceId: 'workspace',
    brainId: issued(parseCloudBrainId(DESKTOP_CLOUD_BRAIN_ID)),
  } as const;
  enterBrain({ brain, name: 'Cloud brain' });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  noteAppliedReport({ kind: 'brain', brain, name: 'Cloud brain' });
  return {
    endpoint,
    writes,
    removes,
    reveals,
    retries,
    leases,
    downloads,
    syncedReveals,
    syncedOpens,
    answer(result) {
      answer = typeof result === 'function' ? result : () => result;
    },
    answerRemove(result) {
      removeAnswer = result;
    },
    answerReveal(result) {
      revealAnswer = result;
    },
    answerRetry(result) {
      retryAnswer = result;
    },
    answerDownload(result) {
      downloadAnswer = result;
    },
    answerSyncedReveal(result) {
      syncedRevealAnswer = result;
    },
    answerSyncedOpen(result) {
      syncedOpenAnswer = result;
    },
    setBound(next, overrides = {}) {
      bound = next;
      boundOverrides = overrides;
      const event: CloudFolderStateEvent = {
        projectUrl: brainUrl,
        state: next ? boundFolderState(brainUrl, stuck, overrides) : null,
      };
      for (const listener of folderStateListeners) listener(event);
    },
    setAgent(status) {
      agentStatus = status;
      for (const listener of agentListeners) listener(status);
    },
    holdAgentStatusReads() {
      const { promise, resolve: release } = Promise.withResolvers<void>();
      agentReadGate = promise;
      return async () => {
        agentReadGate = null;
        release();
        await Promise.allSettled(agentReads);
      };
    },
    stick(docs) {
      stuck = docs;
    },
    failFolderStateReads(error) {
      folderStateFailure = error;
    },
    failRetries(error) {
      retryFailure = error;
    },
    seed(entries) {
      seeded = entries;
    },
    emit,
    renderLocally(answer) {
      localRenderAnswer = typeof answer === 'function' ? answer : async () => answer;
    },
    localRenderAsks: () => localRenderAsked,
    statusListenerCount: () => statusListeners.size,
    uninstall() {
      switchBrainScope({ brainPath: null });
      Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
      _resetSyncedFolder();
      _resetCloudFolderState();
      _resetAssetUploadStatus();
      _resetLocalRender();
      _resetAppliedWindowView();
      forgetAssetLinks();
    },
  };
}
