import type {
  HandoffHostPlatform,
  LanguagePreference,
  OkBugReportCrashAckResult,
  OkBugReportCrashDetectedEvent,
  OkBugReportCrashDumpAvailability,
  OkBugReportCreateResult,
  OkBugReportDeleteResult,
  OkBugReportListResult,
  OkBugReportScreenshot,
  OkBugReportSendResult,
} from '@inkeep/openknowledge-core';
import {
  contextBridge,
  crashReporter,
  type IpcRendererEvent,
  ipcRenderer,
  webUtils,
} from 'electron';
import { CLOUD_ASSET_WRITE_BYTES_MAX } from '../shared/asset-write-bytes-max.ts';
import type {
  BackgroundHostAddresses,
  BackgroundHostStatus,
  BrainOpenEvent,
  CloudAssetLinkLease,
  CloudAssetStatusEvent,
  CloudAssetWriteResult,
  CloudAssetWriteTarget,
  CloudCloseBlocked,
  CloudCloseDecision,
  CloudConvertAliasPreviewInput,
  CloudConvertStartInput,
  CloudFolderBranchAnswer,
  CloudFolderBranchRequest,
  CloudFolderConfirmBranchesRequest,
  CloudFolderResolution,
  CloudFolderReviewItemRequest,
  CloudFolderReviewPageRequest,
  CloudFolderReviewRevisionExpectation,
  CloudFolderSafetyExpectation,
  CloudFolderStageChoiceRequest,
  CloudFolderStateEvent,
  CloudFolderUnstageChoiceRequest,
  CloudLocalOnlyListRequest,
  CloudSignOutPendingChoice,
  LocalEndpointRead,
  NoteWindowEntryPoint,
  OkAssetUploadRequest,
  OkAssetUploadResult,
  OkBrainKind,
  OkChromeColors,
  OkCloudBrainRef,
  OkDeepLinkPayload,
  OkDesktopBridge,
  OkDesktopConfig,
  OkDesktopNotificationShowRequest,
  OkEditorActiveTargetSnapshot,
  OkEditorServerCapabilitiesSnapshot,
  OkEditorViewMenuStateChange,
  OkMcpWiringShowPayload,
  OkMenuAction,
  OkMenuActionDispatch,
  OkMenuActionOrigin,
  OkMenuUiDispatchRequest,
  OkNoteWindowMainAction,
  OkNoteWindowMainActionResult,
  OkOnboardingToastPayload,
  OkPtyData,
  OkPtyExit,
  OkPtyNotice,
  OkServerRestartedInfo,
  OkUpdateDownloadedInfo,
  OkUpdateDownloadProgressInfo,
  OkUpdateFetchingLatestInfo,
  OkUpdateManualCheckInfo,
  OkUpdateRelaunchFailedInfo,
  OkUpdateRelaunchingInfo,
  OkUpdateStuckHintInfo,
  OkWhatsNewInfo,
  WindowTargetDelivery,
} from '../shared/bridge-contract.ts';
import { windowPolicy } from '../shared/cloud-server-arg.ts';
import {
  DISPLAY_LOCK_CRASH_KEY,
  DISPLAY_LOCK_CRASH_KEY_MAX_BYTES,
} from '../shared/display-lock-crash-key.ts';
import { homeDirectoryOf } from '../shared/home-directory-arg.ts';
import type {
  AgentIntegrationsApplyResult,
  BrainIntegrationsSetResult,
  BrainIntegrationsStatus,
  IntegrationsSetResult,
  IntegrationsStatus,
  OkUpdateDispatchRequest,
  OkUpdateDispatchResult,
} from '../shared/ipc-channels.ts';
import type { EventChannels } from '../shared/ipc-events.ts';
import { createInvoker } from '../shared/ipc-invoke.ts';
import { usesLegacyBetaInstallersOf } from '../shared/legacy-beta-installers-arg.ts';
import { bufferUndeliveredMenuAction } from '../shared/menu-action-buffer.ts';
import {
  asMenuRendererSnapshot,
  asSpellingLanguagesQueryResult,
} from '../shared/menu-dispatch-results.ts';
import {
  CLI_COMMAND_NAME_ARG_NAME,
  LANGUAGE_PREFERENCE_ARG_NAME,
  MCP_SERVER_NAME_ARG_NAME,
} from '../shared/ok-desktop-argv.ts';
import { isUninstallPreload } from '../shared/uninstall-preload-arg.ts';
import { windowKindOf } from '../shared/window-kind-arg.ts';
import { createChatAttachmentBridge } from './chat-attachment-bridge.ts';
import { createDeepLinkDelivery } from './deep-link-delivery.ts';
import { createLocalEndpointHolder } from './local-endpoint-source.ts';
import { createSlidesBridge } from './slides-bridge.ts';
import { createSyncedFilesBridge } from './synced-files-bridge.ts';
import { createUninstallBridge } from './uninstall.ts';

const invoke = createInvoker(ipcRenderer);

async function dispatchUpdate<K extends OkUpdateDispatchRequest['kind']>(
  request: Extract<OkUpdateDispatchRequest, { kind: K }>,
): Promise<Extract<OkUpdateDispatchResult, { kind: K }>> {
  const result = await invoke('ok:update:dispatch', request);
  if (result.kind !== request.kind) {
    throw new Error(`ok:update:dispatch: expected ${request.kind}, got ${result.kind}`);
  }
  return result as Extract<OkUpdateDispatchResult, { kind: K }>;
}

function isDockStateIpcTeardown(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /destroyed|disposed|closed|no handler registered/i.test(error.message);
}

function parseArg(name: string): string | undefined {
  const prefix = `--ok-${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg?.slice(prefix.length);
}

function readBrainKindFromArgv(): OkBrainKind {
  return parseArg('project-kind') === 'cloud' ? 'cloud' : 'local';
}

function readCloudBrainFromArgv(kind: OkBrainKind): OkCloudBrainRef | null {
  if (kind !== 'cloud') return null;
  const origin = parseArg('cloud-origin');
  const brainId = parseArg('cloud-project-id');
  const issuer = parseArg('cloud-issuer');
  if (!origin || !brainId || !issuer) return null;
  return Object.freeze({
    origin,
    projectId: brainId,
    projectUrl: `${origin}/brains/${brainId}`,
    issuer,
  });
}

function readConfigFromArgv(): OkDesktopConfig {
  const collabUrl = parseArg('collab-url') ?? '';
  const apiOrigin = parseArg('api-origin') ?? '';
  const brainPath = parseArg('project-path') ?? '';
  const brainName = parseArg('project-name') ?? '';
  const singleFile = parseArg('single-file') === '1';
  const languagePreference = parseArg(LANGUAGE_PREFERENCE_ARG_NAME) as
    | LanguagePreference
    | undefined;
  const initialDoc = parseArg('initial-doc') ?? null;
  const freshlyCreated = parseArg('fresh-create') === '1';
  const e2eSmoke = parseArg('e2e-smoke') === '1';
  const ptyAvailable = parseArg('pty-available') === '1';
  const brainKind = readBrainKindFromArgv();
  const capabilities = Object.freeze({
    localFs: parseArg('local-fs') !== '0',
  });
  const cloudBrain = readCloudBrainFromArgv(brainKind);
  const policy = windowPolicy(process.argv);
  if (cloudBrain !== null && cloudBrain.origin !== policy.cloudServer)
    throw new Error('The brain belongs to another server.');
  const homeDirectory = homeDirectoryOf(process.argv);
  return Object.freeze({
    collabUrl,
    apiOrigin,
    projectPath: brainPath,
    projectName: brainName,
    e2eSmoke,
    singleFile,
    initialDoc,
    freshlyCreated,
    ptyAvailable,
    projectKind: brainKind,
    capabilities,
    cloudProject: cloudBrain,
    mcpLauncher: parseArg('mcp-launcher') === 'cloud' ? 'cloud' : 'standard',
    ...(languagePreference !== undefined ? { languagePreference } : {}),
    ...policy,
    ...(homeDirectory !== undefined ? { homeDirectory } : {}),
  });
}

/*
 * UPSTREAM(electron/electron#25516): `contextBridge` captures plain values at
 * exposure time, so this has to reach the renderer as a method whose closure
 * reads the live binding rather than as a field on the frozen config.
 */
let screenReaderActive = parseArg('screen-reader-active') === '1';
ipcRenderer.on('ok:accessibility:changed', (_event, info: { screenReaderActive: boolean }) => {
  screenReaderActive = info.screenReaderActive === true;
});

const menuActionListeners = new Set<(action: OkMenuAction, origin: OkMenuActionOrigin) => void>();
function deliverMenuAction(dispatch: OkMenuActionDispatch): void {
  for (const listener of menuActionListeners) {
    try {
      listener(dispatch.action, dispatch.origin);
    } catch (err) {
      console.error('[preload:menu-action] listener threw during dispatch:', err);
    }
  }
}

const bufferedMenuActions: OkMenuActionDispatch[] = [];

ipcRenderer.on('ok:menu-action', (_event, dispatch: OkMenuActionDispatch) => {
  if (menuActionListeners.size > 0) {
    deliverMenuAction(dispatch);
    return;
  }
  if (bufferUndeliveredMenuAction(bufferedMenuActions, dispatch)) return;
  console.debug(
    '[preload:menu-action] destructive action dropped, nothing listening:',
    dispatch.action,
  );
});

const deepLinkDelivery = createDeepLinkDelivery();
ipcRenderer.on('ok:deep-link', (_event, payload: OkDeepLinkPayload) => {
  deepLinkDelivery.receive(payload);
});

function unexpectedKind(channel: string, expected: string, actual: string): Error {
  return new Error(`${channel}: expected ${expected}, got ${actual}`);
}

const localEndpoint = createLocalEndpointHolder(async () => {
  const answer = await invoke('ok:shell-window:dispatch', { kind: 'local-endpoint' });
  if (answer.kind !== 'local-endpoint') {
    throw unexpectedKind('ok:shell-window:dispatch', 'local-endpoint', answer.kind);
  }
  return answer.result;
});
ipcRenderer.on('ok:shell-window:local-endpoint', (_event, read: LocalEndpointRead) => {
  localEndpoint.receive(read);
});
ipcRenderer.on(
  'ok:shell-window:native-fullscreen',
  (_event, fullscreen: EventChannels['ok:shell-window:native-fullscreen']['payload']) => {
    document.documentElement?.toggleAttribute('data-native-fullscreen', fullscreen);
  },
);

const windowKind = windowKindOf(process.argv);

let windowConfig: OkDesktopConfig | undefined;

const bridge: Omit<OkDesktopBridge, 'windowKind'> = {
  get config() {
    windowConfig ??= readConfigFromArgv();
    return windowConfig;
  },

  localBrains: {
    open: async (request) => {
      const answer = await invoke('ok:local-brains:dispatch', { ...request, kind: 'open' });
      if (answer.kind !== 'open')
        throw unexpectedKind('ok:local-brains:dispatch', 'open', answer.kind);
      return answer.result;
    },
    leave: async (request) => {
      const answer = await invoke('ok:local-brains:dispatch', { ...request, kind: 'leave' });
      if (answer.kind !== 'leave')
        throw unexpectedKind('ok:local-brains:dispatch', 'leave', answer.kind);
    },
    cancel: async (request) => {
      const answer = await invoke('ok:local-brains:dispatch', { ...request, kind: 'cancel' });
      if (answer.kind !== 'cancel')
        throw unexpectedKind('ok:local-brains:dispatch', 'cancel', answer.kind);
    },
    openFolder: async (request) => {
      const answer = await invoke('ok:local-brains:dispatch', { ...request, kind: 'open-folder' });
      if (answer.kind !== 'open-folder') {
        throw unexpectedKind('ok:local-brains:dispatch', 'open-folder', answer.kind);
      }
      return answer.result;
    },
    createFromFolder: async (request) => {
      const answer = await invoke('ok:local-brains:dispatch', {
        ...request,
        kind: 'create-from-folder',
      });
      if (answer.kind !== 'create-from-folder')
        throw unexpectedKind('ok:local-brains:dispatch', 'create-from-folder', answer.kind);
      return answer.result;
    },
    create: async (request) => {
      const answer = await invoke('ok:local-brains:dispatch', { ...request, kind: 'create' });
      if (answer.kind !== 'create')
        throw unexpectedKind('ok:local-brains:dispatch', 'create', answer.kind);
      return answer.result;
    },
    checkCreate: async (request) => {
      const answer = await invoke('ok:local-brains:dispatch', { ...request, kind: 'check-create' });
      if (answer.kind !== 'check-create')
        throw unexpectedKind('ok:local-brains:dispatch', 'check-create', answer.kind);
      return answer.result;
    },
    revealFolder: async (request) => {
      const answer = await invoke('ok:local-brains:dispatch', {
        ...request,
        kind: 'reveal-folder',
      });
      if (answer.kind !== 'reveal-folder') {
        throw unexpectedKind('ok:local-brains:dispatch', 'reveal-folder', answer.kind);
      }
      return answer.result;
    },
    deleteBrain: async (request) => {
      const answer = await invoke('ok:local-brains:dispatch', { ...request, kind: 'delete' });
      if (answer.kind !== 'delete')
        throw unexpectedKind('ok:local-brains:dispatch', 'delete', answer.kind);
      return answer.result;
    },
    onOpenEvent(listener: (event: BrainOpenEvent) => void) {
      const wrapped = (_event: IpcRendererEvent, event: BrainOpenEvent) => listener(event);
      ipcRenderer.on('ok:local-brains:open-event', wrapped);
      return () => ipcRenderer.removeListener('ok:local-brains:open-event', wrapped);
    },
  },

  shellWindow: {
    report: async (report) => {
      const answer = await invoke('ok:shell-window:dispatch', { ...report, kind: 'report' });
      if (answer.kind !== 'report')
        throw unexpectedKind('ok:shell-window:dispatch', 'report', answer.kind);
    },
    localEndpoint: localEndpoint.source,
  },

  landing: {
    takeStartTarget: async () => {
      const answer = await invoke('ok:landing:dispatch', { kind: 'take-target' });
      if (answer.kind !== 'take-target') {
        throw unexpectedKind('ok:landing:dispatch', 'take-target', answer.kind);
      }
      return answer.result;
    },
    onTarget(listener: (handed: WindowTargetDelivery) => void) {
      const wrapped = (_event: IpcRendererEvent, handed: WindowTargetDelivery) => listener(handed);
      ipcRenderer.on('ok:landing:target', wrapped);
      return () => ipcRenderer.removeListener('ok:landing:target', wrapped);
    },
    openWindow: async (target) => {
      const answer = await invoke('ok:landing:dispatch', { ...target, kind: 'open-window' });
      if (answer.kind !== 'open-window') {
        throw unexpectedKind('ok:landing:dispatch', 'open-window', answer.kind);
      }
    },
    targetNotFollowed: async (delivery) => {
      const answer = await invoke('ok:landing:dispatch', { kind: 'target-not-followed', delivery });
      if (answer.kind !== 'target-not-followed') {
        throw unexpectedKind('ok:landing:dispatch', 'target-not-followed', answer.kind);
      }
    },
    brainDeleted: async (request) => {
      const answer = await invoke('ok:landing:dispatch', { ...request, kind: 'brain-deleted' });
      if (answer.kind !== 'brain-deleted') {
        throw unexpectedKind('ok:landing:dispatch', 'brain-deleted', answer.kind);
      }
    },
    recentBrains: async () => {
      const answer = await invoke('ok:landing:dispatch', { kind: 'recent-brains' });
      if (answer.kind !== 'recent-brains') {
        throw unexpectedKind('ok:landing:dispatch', 'recent-brains', answer.kind);
      }
      return answer.result;
    },
    forgetRecent: async (request) => {
      const answer = await invoke('ok:landing:dispatch', { ...request, kind: 'forget-recent' });
      if (answer.kind !== 'forget-recent') {
        throw unexpectedKind('ok:landing:dispatch', 'forget-recent', answer.kind);
      }
    },
    land: async (target) => {
      const answer = await invoke('ok:landing:dispatch', { kind: 'land', target });
      if (answer.kind !== 'land') {
        throw unexpectedKind('ok:landing:dispatch', 'land', answer.kind);
      }
    },
  },

  account: {
    signIn: async (request) => {
      const answer = await invoke('ok:account:dispatch', { ...request, kind: 'sign-in' });
      if (answer.kind !== 'sign-in')
        throw unexpectedKind('ok:account:dispatch', 'sign-in', answer.kind);
      return answer.result;
    },
    stopWaitingForSignIn: async (request) => {
      const answer = await invoke('ok:account:dispatch', {
        ...request,
        kind: 'stop-waiting-for-sign-in',
      });
      if (answer.kind !== 'stop-waiting-for-sign-in') {
        throw unexpectedKind('ok:account:dispatch', 'stop-waiting-for-sign-in', answer.kind);
      }
    },
    signOut: async (request) => {
      const answer = await invoke('ok:account:dispatch', { ...request, kind: 'sign-out' });
      if (answer.kind !== 'sign-out')
        throw unexpectedKind('ok:account:dispatch', 'sign-out', answer.kind);
      return answer.result;
    },
    signOutPending: async () => {
      const answer = await invoke('ok:account:dispatch', { kind: 'sign-out-pending' });
      if (answer.kind !== 'sign-out-pending')
        throw unexpectedKind('ok:account:dispatch', 'sign-out-pending', answer.kind);
      return answer.result;
    },
  },

  loneFile: {
    session: () => invoke('ok:lone-file:session'),
    openLink: (request) => invoke('ok:lone-file:open-link', request),
  },

  onMenuAction(cb: (action: OkMenuAction, origin: OkMenuActionOrigin) => void) {
    const wasUnlistened = menuActionListeners.size === 0;
    menuActionListeners.add(cb);
    if (wasUnlistened && bufferedMenuActions.length > 0) {
      const replay = bufferedMenuActions.splice(0, bufferedMenuActions.length);
      queueMicrotask(() => {
        if (menuActionListeners.size === 0) {
          bufferedMenuActions.unshift(...replay);
          return;
        }
        for (const dispatch of replay) deliverMenuAction(dispatch);
      });
    }
    return () => {
      menuActionListeners.delete(cb);
    };
  },

  onUpdateDownloaded(cb: (info: OkUpdateDownloadedInfo) => void) {
    /*
     * UPSTREAM(electron/electron#33328): `removeListener` matches on the exact
     * function registered, so the wrapper — not `cb` — is what both calls use.
     */
    const listener = (_event: IpcRendererEvent, info: OkUpdateDownloadedInfo) => cb(info);
    ipcRenderer.on('ok:update:downloaded', listener);
    return () => ipcRenderer.removeListener('ok:update:downloaded', listener);
  },

  onUpdateRelaunching(cb: (info: OkUpdateRelaunchingInfo) => void) {
    const listener = (_event: IpcRendererEvent, info: OkUpdateRelaunchingInfo) => cb(info);
    ipcRenderer.on('ok:update:relaunching', listener);
    return () => ipcRenderer.removeListener('ok:update:relaunching', listener);
  },

  onUpdateFetchingLatest(cb: (info: OkUpdateFetchingLatestInfo) => void) {
    const listener = (_event: IpcRendererEvent, info: OkUpdateFetchingLatestInfo) => cb(info);
    ipcRenderer.on('ok:update:fetching-latest', listener);
    return () => ipcRenderer.removeListener('ok:update:fetching-latest', listener);
  },
  onUpdateDownloadProgress(cb: (info: OkUpdateDownloadProgressInfo) => void) {
    const listener = (_event: IpcRendererEvent, info: OkUpdateDownloadProgressInfo) => cb(info);
    ipcRenderer.on('ok:update:download-progress', listener);
    return () => ipcRenderer.removeListener('ok:update:download-progress', listener);
  },

  onUpdateRelaunchFailed(cb: (info: OkUpdateRelaunchFailedInfo) => void) {
    const listener = (_event: IpcRendererEvent, info: OkUpdateRelaunchFailedInfo) => cb(info);
    ipcRenderer.on('ok:update:relaunch-failed', listener);
    return () => ipcRenderer.removeListener('ok:update:relaunch-failed', listener);
  },

  onWhatsNew(cb: (info: OkWhatsNewInfo) => void) {
    const listener = (_event: IpcRendererEvent, info: OkWhatsNewInfo) => cb(info);
    ipcRenderer.on('ok:update:whats-new', listener);
    return () => ipcRenderer.removeListener('ok:update:whats-new', listener);
  },

  onWhatsNewDismissed(cb: (info: { version: string }) => void) {
    const listener = (_event: IpcRendererEvent, info: { version: string }) => cb(info);
    ipcRenderer.on('ok:update:whats-new-dismissed', listener);
    return () => ipcRenderer.removeListener('ok:update:whats-new-dismissed', listener);
  },

  onUpdateStuckHint(cb: (info: OkUpdateStuckHintInfo) => void) {
    const listener = (_event: IpcRendererEvent, info: OkUpdateStuckHintInfo) => cb(info);
    ipcRenderer.on('ok:update:stuck-hint', listener);
    return () => ipcRenderer.removeListener('ok:update:stuck-hint', listener);
  },

  onUpdateManualCheck(cb: (info: OkUpdateManualCheckInfo) => void) {
    const listener = (_event: IpcRendererEvent, info: OkUpdateManualCheckInfo) => cb(info);
    ipcRenderer.on('ok:update:manual-check', listener);
    return () => ipcRenderer.removeListener('ok:update:manual-check', listener);
  },

  onDeepLink(cb: (evt: OkDeepLinkPayload) => void) {
    return deepLinkDelivery.subscribe(cb);
  },

  onServerRestarted(cb: (info: OkServerRestartedInfo) => void) {
    const listener = (_event: IpcRendererEvent, info: OkServerRestartedInfo) => cb(info);
    ipcRenderer.on('ok:server-restarted', listener);
    return () => ipcRenderer.removeListener('ok:server-restarted', listener);
  },

  restartServer: (brainPath?: string) => invoke('ok:brain:restart-server', brainPath),

  signalThemeApplied: (opts?: { reducedTransparency?: boolean; chrome?: OkChromeColors }) => {
    invoke('ok:theme:applied', opts).catch((err: unknown) => {
      console.warn(
        JSON.stringify({
          event: 'signal-theme-applied-failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    });
  },

  dialog: {
    openFolder: (opts) => invoke('ok:dialog:open-folder', opts),
  },

  shell: {
    openExternal: (url, options) => invoke('ok:shell:open-external', url, options),
    detectProtocol: (scheme: string) => invoke('ok:shell:detect-protocol', scheme),
    recordHandoff: (line) => invoke('ok:shell:record-handoff', line),
    openAsset: (relPath, options) => invoke('ok:shell:open-asset', relPath, options),
    openFileLink: (url: string) => invoke('ok:shell:open-file-link', url),
    saveFile: (request) => invoke('ok:shell:save-file', request),
    revealAsset: (relPath: string) => invoke('ok:shell:reveal-asset', relPath),
    revealExternal: (absPath: string) => invoke('ok:shell:reveal-external', absPath),
    showAssetMenu: (params) => invoke('ok:shell:show-asset-menu', params),
    showItemInFolder: (path: string) => invoke('ok:shell:show-item-in-folder', path),
  },

  clipboard: {
    writeText: (text: string) => invoke('ok:clipboard:write-text', text),
    copyImage: (params) => invoke('ok:clipboard:copy-image', params),
  },

  project: {
    openFile: () => invoke('ok:brain:open-file-picker'),
    recordCreateNewBannerShown: (banner) =>
      invoke('ok:brain:record-create-new-banner-shown', banner),
    checkTargetExists: ({ projectPath, ...request }) =>
      invoke(
        'ok:brain:check-target-exists',
        projectPath === undefined ? request : { ...request, brainPath: projectPath },
      ),
  },

  chatAttachments: createChatAttachmentBridge(invoke),

  agents: {
    endpoint: async () => {
      const result = await invoke('ok:cloud:dispatch', { kind: 'agents-endpoint' });
      if (result.kind !== 'agents-endpoint') {
        throw new Error(`ok:cloud:dispatch: expected agents-endpoint, got ${result.kind}`);
      }
      return result.result;
    },
    catalog: async () => {
      const result = await invoke('ok:cloud:dispatch', { kind: 'agents-catalog' });
      if (result.kind !== 'agents-catalog') {
        throw new Error(`ok:cloud:dispatch: expected agents-catalog, got ${result.kind}`);
      }
      return result.result;
    },
  },

  cloud: {
    convertPreview: async (input: { interactive: boolean }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'convert-preview',
        interactive: input.interactive,
      });
      if (result.kind !== 'convert-preview') {
        throw new Error(`ok:cloud:dispatch: expected convert-preview, got ${result.kind}`);
      }
      return result.result;
    },
    convertAliasPreview: async (input: CloudConvertAliasPreviewInput) => {
      const result = await invoke('ok:cloud:dispatch', { kind: 'convert-alias-preview', input });
      if (result.kind !== 'convert-alias-preview') {
        throw new Error(`ok:cloud:dispatch: expected convert-alias-preview, got ${result.kind}`);
      }
      return result.result;
    },
    convertStart: async (input: CloudConvertStartInput) => {
      const result = await invoke('ok:cloud:dispatch', { kind: 'convert-start', input });
      if (result.kind !== 'convert-start') {
        throw new Error(`ok:cloud:dispatch: expected convert-start, got ${result.kind}`);
      }
      return result.result;
    },
    convertStatus: async () => {
      const result = await invoke('ok:cloud:dispatch', { kind: 'convert-status' });
      if (result.kind !== 'convert-status') {
        throw new Error(`ok:cloud:dispatch: expected convert-status, got ${result.kind}`);
      }
      return result.result;
    },
    convertStop: async () => {
      const result = await invoke('ok:cloud:dispatch', { kind: 'convert-stop' });
      if (result.kind !== 'convert-stop') {
        throw new Error(`ok:cloud:dispatch: expected convert-stop, got ${result.kind}`);
      }
    },
    convertDismiss: async () => {
      const result = await invoke('ok:cloud:dispatch', { kind: 'convert-dismiss' });
      if (result.kind !== 'convert-dismiss') {
        throw new Error(`ok:cloud:dispatch: expected convert-dismiss, got ${result.kind}`);
      }
    },
    convertResume: async () => {
      const result = await invoke('ok:cloud:dispatch', { kind: 'convert-resume' });
      if (result.kind !== 'convert-resume') {
        throw new Error(`ok:cloud:dispatch: expected convert-resume, got ${result.kind}`);
      }
    },
    convertRelease: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'convert-release',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'convert-release') {
        throw new Error(`ok:cloud:dispatch: expected convert-release, got ${result.kind}`);
      }
      return result.result;
    },

    account: {
      state: async () => {
        const result = await invoke('ok:cloud:dispatch', { kind: 'account-state' });
        if (result.kind !== 'account-state') {
          throw new Error(`ok:cloud:dispatch: expected account-state, got ${result.kind}`);
        }
        return result.result;
      },
      signOut: async (input?: { pending?: CloudSignOutPendingChoice }) => {
        const result = await invoke('ok:cloud:dispatch', {
          kind: 'account-sign-out',
          ...(input?.pending === undefined ? {} : { pending: input.pending }),
        });
        if (result.kind !== 'account-sign-out') {
          throw new Error(`ok:cloud:dispatch: expected account-sign-out, got ${result.kind}`);
        }
        return result.result;
      },
      signOutPending: async () => {
        const result = await invoke('ok:cloud:dispatch', { kind: 'account-sign-out-pending' });
        if (result.kind !== 'account-sign-out-pending') {
          throw new Error(
            `ok:cloud:dispatch: expected account-sign-out-pending, got ${result.kind}`,
          );
        }
        return result.result;
      },
    },
    suggestFolder: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'suggest-folder',
        brainUrl: input.projectUrl,
      });
      if (result?.kind !== 'suggest-folder') {
        throw new Error(`ok:cloud:dispatch: expected suggest-folder, got ${result?.kind}`);
      }
      return result.result;
    },
    bindFolder: async (input: { projectUrl: string; folder?: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'bind-folder',
        brainUrl: input.projectUrl,
        ...(input.folder === undefined ? {} : { folder: input.folder }),
      });
      if (result.kind !== 'bind-folder') {
        throw new Error(`ok:cloud:dispatch: expected bind-folder, got ${result.kind}`);
      }
      return result.result;
    },
    removeFolder: async (input: { projectUrl: string; confirmedFolder: string }) => {
      try {
        const result = await invoke('ok:cloud:dispatch', {
          kind: 'folder-remove',
          brainUrl: input.projectUrl,
          confirmedFolder: input.confirmedFolder,
        });
        if (result.kind !== 'folder-remove')
          throw new Error(`ok:cloud:dispatch: expected folder-remove, got ${result.kind}`);
        return result.result;
      } catch (error) {
        return {
          ok: false as const,
          reason: 'error' as const,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
    unbindFolder: async (input: { projectUrl: string }) => {
      try {
        const result = await invoke('ok:cloud:dispatch', {
          kind: 'unbind-folder',
          brainUrl: input.projectUrl,
        });
        if (result.kind !== 'unbind-folder')
          throw new Error(`ok:cloud:dispatch: expected unbind-folder, got ${result.kind}`);
        return result.result;
      } catch (error) {
        return {
          ok: false as const,
          reason: 'error' as const,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
    openFolder: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'open-folder',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'open-folder') {
        throw new Error(`ok:cloud:dispatch: expected open-folder, got ${result.kind}`);
      }
      return result.result;
    },
    getFolderState: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'get-folder-state',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'get-folder-state') {
        throw new Error(`ok:cloud:dispatch: expected get-folder-state, got ${result.kind}`);
      }
      return result.result;
    },
    onFolderState(listener: (event: CloudFolderStateEvent) => void) {
      const wrapped = (_event: IpcRendererEvent, payload: CloudFolderStateEvent) =>
        listener(payload);
      ipcRenderer.on('ok:cloud:folder-state', wrapped);
      return () => ipcRenderer.removeListener('ok:cloud:folder-state', wrapped);
    },
    retryFolderDoc: async (input: { projectUrl: string; documentPath: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-retry-doc',
        brainUrl: input.projectUrl,
        path: input.documentPath,
      });
      if (result.kind !== 'folder-retry-doc') {
        throw new Error(`ok:cloud:dispatch: expected folder-retry-doc, got ${result.kind}`);
      }
      return result.result;
    },
    repairFolderDoc: async (input: { projectUrl: string; documentPath: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-repair-doc',
        brainUrl: input.projectUrl,
        path: input.documentPath,
      });
      if (result.kind !== 'folder-repair-doc') {
        throw new Error(`ok:cloud:dispatch: expected folder-repair-doc, got ${result.kind}`);
      }
      return result.result;
    },
    resolveFolderDoc: async (input: {
      projectUrl: string;
      documentPath: string;
      resolution: CloudFolderResolution;
      revision?: string;
    }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-resolve-doc',
        brainUrl: input.projectUrl,
        path: input.documentPath,
        resolution: input.resolution,
        revision: input.revision,
      });
      if (result.kind !== 'folder-resolve-doc') {
        throw new Error(`ok:cloud:dispatch: expected folder-resolve-doc, got ${result.kind}`);
      }
      return result.result;
    },
    folderConflictContent: async (input: { projectUrl: string; documentPath: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-conflict-content',
        brainUrl: input.projectUrl,
        path: input.documentPath,
      });
      if (result.kind !== 'folder-conflict-content') {
        throw new Error(`ok:cloud:dispatch: expected folder-conflict-content, got ${result.kind}`);
      }
      return result.result;
    },
    folderHistory: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-history',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'folder-history') {
        throw new Error(`ok:cloud:dispatch: expected folder-history, got ${result.kind}`);
      }
      return result.result;
    },
    repairFolder: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-repair',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'folder-repair') {
        throw new Error(`ok:cloud:dispatch: expected folder-repair, got ${result.kind}`);
      }
      return result.result;
    },
    retryFolder: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-retry',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'folder-retry') {
        throw new Error(`ok:cloud:dispatch: expected folder-retry, got ${result.kind}`);
      }
    },
    changeFolder: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-change',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'folder-change') {
        throw new Error(`ok:cloud:dispatch: expected folder-change, got ${result.kind}`);
      }
      return result.result;
    },
    markFolderSeen: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-mark-seen',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'folder-mark-seen') {
        throw new Error(`ok:cloud:dispatch: expected folder-mark-seen, got ${result.kind}`);
      }
    },
    dismissFolderActivity: async (input: { projectUrl: string; rowId: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-dismiss-activity',
        brainUrl: input.projectUrl,
        rowId: input.rowId,
      });
      if (result.kind !== 'folder-dismiss-activity') {
        throw new Error(`ok:cloud:dispatch: expected folder-dismiss-activity, got ${result.kind}`);
      }
    },
    folderSafetyStatus: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-safety-status',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'folder-safety-status') {
        throw new Error(`ok:cloud:dispatch: expected folder-safety-status, got ${result.kind}`);
      }
      return result.result;
    },
    reconnectFolder: async (input: { projectUrl: string } & CloudFolderSafetyExpectation) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-reconnect',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
      });
      if (result.kind !== 'folder-reconnect') {
        throw new Error(`ok:cloud:dispatch: expected folder-reconnect, got ${result.kind}`);
      }
      return result.result;
    },
    confirmFolderReplacement: async (
      input: { projectUrl: string } & CloudFolderSafetyExpectation,
    ) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-confirm-replacement',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
      });
      if (result.kind !== 'folder-confirm-replacement') {
        throw new Error(
          `ok:cloud:dispatch: expected folder-confirm-replacement, got ${result.kind}`,
        );
      }
      return result.result;
    },
    reenableFolder: async (input: { projectUrl: string } & CloudFolderSafetyExpectation) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-reenable',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
      });
      if (result.kind !== 'folder-reenable') {
        throw new Error(`ok:cloud:dispatch: expected folder-reenable, got ${result.kind}`);
      }
      return result.result;
    },
    retiredFolders: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-retired',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'folder-retired') {
        throw new Error(`ok:cloud:dispatch: expected folder-retired, got ${result.kind}`);
      }
      return result.result;
    },
    folderGitCoverage: async (input: { projectUrl: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-git-coverage',
        brainUrl: input.projectUrl,
      });
      if (result.kind !== 'folder-git-coverage') {
        throw new Error(`ok:cloud:dispatch: expected folder-git-coverage, got ${result.kind}`);
      }
      return result.result;
    },
    confirmFolderBranches: async (
      input: { projectUrl: string } & CloudFolderConfirmBranchesRequest,
    ) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-confirm-branches',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
        coverageRevision: input.coverageRevision,
        selections: input.selections.map(({ coverageRoot, branchRef }) => ({
          coverageRoot,
          branchRef,
        })),
      });
      if (result.kind !== 'folder-confirm-branches') {
        throw new Error(`ok:cloud:dispatch: expected folder-confirm-branches, got ${result.kind}`);
      }
      return result.result;
    },
    onFolderBranchRequest(listener: (request: CloudFolderBranchRequest) => void) {
      const wrapped = (_event: IpcRendererEvent, payload: CloudFolderBranchRequest) =>
        listener(payload);
      ipcRenderer.on('ok:cloud:folder-branch-request', wrapped);
      return () => ipcRenderer.removeListener('ok:cloud:folder-branch-request', wrapped);
    },
    answerFolderBranchRequest: async (input: CloudFolderBranchAnswer) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-branch-answer',
        requestId: input.requestId,
        selections:
          input.selections === null
            ? null
            : input.selections.map(({ coverageRoot, branchRef }) => ({
                coverageRoot,
                branchRef,
              })),
      });
      if (result.kind !== 'folder-branch-answer') {
        throw new Error(`ok:cloud:dispatch: expected folder-branch-answer, got ${result.kind}`);
      }
    },
    folderReviewStatus: async (input: { projectUrl: string } & CloudFolderSafetyExpectation) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-review-status',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
      });
      if (result.kind !== 'folder-review-status') {
        throw new Error(`ok:cloud:dispatch: expected folder-review-status, got ${result.kind}`);
      }
      return result.result;
    },
    folderReviewPage: async (input: { projectUrl: string } & CloudFolderReviewPageRequest) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-review-page',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
        ...(input.revision === undefined ? {} : { revision: input.revision }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      });
      if (result.kind !== 'folder-review-page') {
        throw new Error(`ok:cloud:dispatch: expected folder-review-page, got ${result.kind}`);
      }
      return result.result;
    },
    folderReviewRefresh: async (input: { projectUrl: string } & CloudFolderSafetyExpectation) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-review-refresh',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
      });
      if (result.kind !== 'folder-review-refresh') {
        throw new Error(`ok:cloud:dispatch: expected folder-review-refresh, got ${result.kind}`);
      }
      return result.result;
    },
    folderReviewKeepPaused: async (
      input: { projectUrl: string } & CloudFolderSafetyExpectation,
    ) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-review-keep-paused',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
      });
      if (result.kind !== 'folder-review-keep-paused') {
        throw new Error(
          `ok:cloud:dispatch: expected folder-review-keep-paused, got ${result.kind}`,
        );
      }
      return result.result;
    },
    folderReviewResume: async (
      input: { projectUrl: string } & CloudFolderReviewRevisionExpectation,
    ) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-review-resume',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
        reviewId: input.reviewId,
        revision: input.revision,
      });
      if (result.kind !== 'folder-review-resume') {
        throw new Error(`ok:cloud:dispatch: expected folder-review-resume, got ${result.kind}`);
      }
      return result.result;
    },
    folderReviewApprove: async (
      input: { projectUrl: string } & CloudFolderReviewRevisionExpectation,
    ) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-review-approve',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
        reviewId: input.reviewId,
        revision: input.revision,
      });
      if (result.kind !== 'folder-review-approve') {
        throw new Error(`ok:cloud:dispatch: expected folder-review-approve, got ${result.kind}`);
      }
      return result.result;
    },
    folderReviewReject: async (
      input: { projectUrl: string } & CloudFolderReviewRevisionExpectation,
    ) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-review-reject',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
        reviewId: input.reviewId,
        revision: input.revision,
      });
      if (result.kind !== 'folder-review-reject') {
        throw new Error(`ok:cloud:dispatch: expected folder-review-reject, got ${result.kind}`);
      }
      return result.result;
    },
    folderReviewItemContent: async (
      input: { projectUrl: string } & CloudFolderReviewItemRequest,
    ) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-review-item',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
        reviewId: input.reviewId,
        revision: input.revision,
        itemKey: input.itemKey,
      });
      if (result.kind !== 'folder-review-item') {
        throw new Error(`ok:cloud:dispatch: expected folder-review-item, got ${result.kind}`);
      }
      return result.result;
    },
    stageFolderConflictChoice: async (
      input: { projectUrl: string } & CloudFolderStageChoiceRequest,
    ) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-stage-choice',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
        conflictId: input.conflictId,
        conflictRevision: input.conflictRevision,
        strategy: input.strategy,
        ...(input.manualContent === undefined ? {} : { manualContent: input.manualContent }),
      });
      if (result.kind !== 'folder-stage-choice') {
        throw new Error(`ok:cloud:dispatch: expected folder-stage-choice, got ${result.kind}`);
      }
      return result.result;
    },
    unstageFolderConflictChoice: async (
      input: { projectUrl: string } & CloudFolderUnstageChoiceRequest,
    ) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'folder-unstage-choice',
        brainUrl: input.projectUrl,
        bindingId: input.bindingId,
        generation: input.generation,
        conflictId: input.conflictId,
      });
      if (result.kind !== 'folder-unstage-choice') {
        throw new Error(`ok:cloud:dispatch: expected folder-unstage-choice, got ${result.kind}`);
      }
      return result.result;
    },
    writeAsset: async (
      file: File,
      target: CloudAssetWriteTarget,
    ): Promise<CloudAssetWriteResult> => {
      const path = webUtils.getPathForFile(file);
      if (path === '' && file.size > CLOUD_ASSET_WRITE_BYTES_MAX) {
        return { ok: false, reason: 'too-large', maxSize: CLOUD_ASSET_WRITE_BYTES_MAX };
      }
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'asset-write',
        name: file.name,
        source:
          path === ''
            ? { kind: 'bytes', bytes: new Uint8Array(await file.arrayBuffer()) }
            : { kind: 'path', path },
        target: {
          projectUrl: target.projectUrl,
          parentPath: target.parentPath,
          linksPage: target.linksPage,
          ...(target.intake === undefined ? {} : { intake: target.intake }),
          ...(target.pageId === undefined ? {} : { pageId: target.pageId }),
          ...(target.placement === undefined ? {} : { placement: target.placement }),
          ...(target.folder === undefined ? {} : { folder: target.folder }),
          ...(target.linkedAssetPaths === undefined
            ? {}
            : { linkedAssetPaths: target.linkedAssetPaths }),
          ...(target.listedAssets === undefined
            ? {}
            : {
                listedAssets: target.listedAssets.map((entry) =>
                  entry.sha256 === undefined
                    ? { path: entry.path }
                    : { path: entry.path, sha256: entry.sha256 },
                ),
              }),
          uploadLimits: target.uploadLimits,
          ...(target.attachmentFolder === undefined
            ? {}
            : { attachmentFolder: target.attachmentFolder }),
        },
      });
      if (result.kind !== 'asset-write') {
        throw new Error(`ok:cloud:dispatch: expected asset-write, got ${result.kind}`);
      }
      return result.result;
    },
    removeAsset: async (input: { relPath: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'asset-remove',
        relPath: input.relPath,
      });
      if (result.kind !== 'asset-remove') {
        throw new Error(`ok:cloud:dispatch: expected asset-remove, got ${result.kind}`);
      }
      return result.result;
    },
    revealAsset: async (input: { relPath: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'asset-reveal',
        relPath: input.relPath,
      });
      if (result.kind !== 'asset-reveal') {
        throw new Error(`ok:cloud:dispatch: expected asset-reveal, got ${result.kind}`);
      }
      return result.result;
    },
    ...createSyncedFilesBridge(invoke),
    listLocalOnly: async (request: CloudLocalOnlyListRequest) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'local-only-list',
        path: request.path,
        limit: request.limit,
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      });
      if (result.kind !== 'local-only-list') {
        throw new Error(`ok:cloud:dispatch: expected local-only-list, got ${result.kind}`);
      }
      return result.result;
    },
    openLocalOnly: async (input: { relPath: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'local-only-open',
        relPath: input.relPath,
      });
      if (result.kind !== 'local-only-open') {
        throw new Error(`ok:cloud:dispatch: expected local-only-open, got ${result.kind}`);
      }
      return result.result;
    },
    retryAsset: async (input: { relPath: string }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'asset-retry',
        relPath: input.relPath,
      });
      if (result.kind !== 'asset-retry') {
        throw new Error(`ok:cloud:dispatch: expected asset-retry, got ${result.kind}`);
      }
      return result.result;
    },
    leaseAssetLink: async (input: CloudAssetLinkLease) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'asset-link-lease',
        projectUrl: input.projectUrl,
        action: input.action,
        relPath: input.relPath,
        parentPath: input.parentPath,
      });
      if (result.kind !== 'asset-link-lease') {
        throw new Error(`ok:cloud:dispatch: expected asset-link-lease, got ${result.kind}`);
      }
      return result.result;
    },
    assetStatusSeed: async () => {
      const result = await invoke('ok:cloud:dispatch', { kind: 'asset-status-seed' });
      if (result.kind !== 'asset-status-seed') {
        throw new Error(`ok:cloud:dispatch: expected asset-status-seed, got ${result.kind}`);
      }
      return result.result;
    },
    localRender: async () => {
      const result = await invoke('ok:cloud:dispatch', { kind: 'local-render' });
      if (result.kind !== 'local-render') {
        throw new Error(`ok:cloud:dispatch: expected local-render, got ${result.kind}`);
      }
      return result.result;
    },
    onLocalFilesChanged(listener: () => void) {
      const wrapped = () => listener();
      ipcRenderer.on('ok:cloud:local-files-changed', wrapped);
      return () => ipcRenderer.removeListener('ok:cloud:local-files-changed', wrapped);
    },
    onAssetStatus(listener: (event: CloudAssetStatusEvent) => void) {
      const wrapped = (_event: IpcRendererEvent, payload: CloudAssetStatusEvent) =>
        listener(payload);
      ipcRenderer.on('ok:cloud:asset-status', wrapped);
      return () => ipcRenderer.removeListener('ok:cloud:asset-status', wrapped);
    },
    backgroundHost: {
      status: async () => {
        const result = await invoke('ok:cloud:dispatch', { kind: 'background-host-status' });
        if (result.kind !== 'background-host-status')
          throw new Error(`ok:cloud:dispatch: expected background-host-status, got ${result.kind}`);
        return result.result;
      },
      start: async () => {
        const result = await invoke('ok:cloud:dispatch', { kind: 'background-host-start' });
        if (result.kind !== 'background-host-start')
          throw new Error(`ok:cloud:dispatch: expected background-host-start, got ${result.kind}`);
        if ('failed' in result) throw new Error(result.failed);
        return result.result;
      },
      addresses: async (): Promise<BackgroundHostAddresses | null> => {
        const result = await invoke('ok:cloud:dispatch', { kind: 'background-host-addresses' });
        if (result.kind !== 'background-host-addresses')
          throw new Error(
            `ok:cloud:dispatch: expected background-host-addresses, got ${result.kind}`,
          );
        return result.result;
      },
      showLog: async () => {
        const result = await invoke('ok:cloud:dispatch', { kind: 'background-host-show-log' });
        if (result.kind !== 'background-host-show-log')
          throw new Error(
            `ok:cloud:dispatch: expected background-host-show-log, got ${result.kind}`,
          );
      },
      iconPlace: async () => {
        const result = await invoke('ok:cloud:dispatch', { kind: 'background-host-icon-place' });
        if (result.kind !== 'background-host-icon-place')
          throw new Error(
            `ok:cloud:dispatch: expected background-host-icon-place, got ${result.kind}`,
          );
        return result.result;
      },
      onStatus(listener: (status: BackgroundHostStatus) => void) {
        const wrapped = (_event: IpcRendererEvent, payload: BackgroundHostStatus) =>
          listener(payload);
        ipcRenderer.on('ok:cloud:background-host-status', wrapped);
        return () => ipcRenderer.removeListener('ok:cloud:background-host-status', wrapped);
      },
      ...(process.platform === 'darwin'
        ? {
            openLoginItemsSettings: async () => {
              const result = await invoke('ok:cloud:dispatch', {
                kind: 'background-host-open-login-items',
              });
              if (result.kind !== 'background-host-open-login-items')
                throw new Error(
                  `ok:cloud:dispatch: expected background-host-open-login-items, got ${result.kind}`,
                );
            },
          }
        : {}),
    },
    decideClose: async (input: { decision: CloudCloseDecision }) => {
      const result = await invoke('ok:cloud:dispatch', {
        kind: 'close-decision',
        decision: input.decision,
      });
      if (result.kind !== 'close-decision') {
        throw new Error(`ok:cloud:dispatch: expected close-decision, got ${result.kind}`);
      }
      return result.result;
    },
    onCloseBlocked(listener: (event: CloudCloseBlocked) => void) {
      const wrapped = (_event: IpcRendererEvent, payload: CloudCloseBlocked) => listener(payload);
      ipcRenderer.on('ok:cloud:close-blocked', wrapped);
      return () => ipcRenderer.removeListener('ok:cloud:close-blocked', wrapped);
    },
  },

  slides: createSlidesBridge(invoke),

  bugReport: {
    create: (request: Parameters<OkDesktopBridge['bugReport']['create']>[0]) =>
      invoke('ok:bug-report:dispatch', {
        kind: 'create',
        level: request.level,
        note: request.note,
        includeCrashDump: request.includeCrashDump,
        includeScreenshot: request.includeScreenshot,
        attachments: request.attachments,
        recording: request.recording,
        localDiagnostics: request.localDiagnostics,
        agentChatThreadId: request.agentChatThreadId,
        crashEventId: request.crashEventId,
      }) as Promise<OkBugReportCreateResult>,
    captureScreenshot: () =>
      invoke('ok:bug-report:dispatch', {
        kind: 'capture-screenshot',
      }) as Promise<OkBugReportScreenshot | null>,
    crashDumpAvailability: () =>
      invoke('ok:bug-report:dispatch', {
        kind: 'crash-dump-availability',
      }) as Promise<OkBugReportCrashDumpAvailability>,
    send: (request: Parameters<OkDesktopBridge['bugReport']['send']>[0]) =>
      invoke('ok:bug-report:dispatch', {
        ...request,
        kind: 'send',
      }) as Promise<OkBugReportSendResult>,
    crashAck: (request: { eventId: string }) =>
      invoke('ok:bug-report:dispatch', {
        kind: 'crash-ack',
        eventId: request.eventId,
      }) as Promise<OkBugReportCrashAckResult>,
    list: () =>
      invoke('ok:bug-report:dispatch', { kind: 'list' }) as Promise<OkBugReportListResult>,
    delete: (id: string) =>
      invoke('ok:bug-report:dispatch', { kind: 'delete', id }) as Promise<OkBugReportDeleteResult>,
    onCrashDetected(cb: (event: OkBugReportCrashDetectedEvent) => void) {
      const listener = (_event: IpcRendererEvent, event: OkBugReportCrashDetectedEvent) =>
        cb(event);
      ipcRenderer.on('ok:bug-report:crash-detected', listener);
      return () => ipcRenderer.removeListener('ok:bug-report:crash-detected', listener);
    },
  },

  assetUpload: {
    uploadImage: (request: OkAssetUploadRequest) =>
      invoke('ok:bug-report:dispatch', {
        kind: 'upload-image',
        contentType: request.contentType,
        bytes: request.bytes,
        filename: request.filename,
      }) as Promise<OkAssetUploadResult>,
  },

  fs: {
    defaultProjectsRoot: () => invoke('ok:fs:default-brains-root'),
    folderState: (path: string) => invoke('ok:fs:folder-state', path),
    findEnclosingProjectRoot: (path: string) => invoke('ok:fs:find-enclosing-brain-root', path),
  },

  noteWindow: {
    open: async (path: string, entryPoint: NoteWindowEntryPoint) => {
      const result = await invoke('ok:window:open-note', { kind: 'open', path, entryPoint });
      if (result.ok && !('outcome' in result)) {
        throw new Error('ok:window:open-note returned a non-open result for an open request');
      }
      return result as Awaited<ReturnType<OkDesktopBridge['noteWindow']['open']>>;
    },
    dispatchToMain: (action: OkNoteWindowMainAction) =>
      invoke('ok:window:open-note', {
        kind: 'dispatch-to-main',
        action,
      }) as Promise<OkNoteWindowMainActionResult>,
    onMainAction(cb: (action: OkNoteWindowMainAction) => void) {
      const listener = (_event: IpcRendererEvent, action: OkNoteWindowMainAction) => cb(action);
      ipcRenderer.on('ok:note-window:main-action', listener);
      return () => ipcRenderer.removeListener('ok:note-window:main-action', listener);
    },
  },

  update: {
    relaunchNow: async () => {
      const result = await dispatchUpdate({ kind: 'relaunch-now' });
      const { kind: _kind, ...outcome } = result;
      return outcome;
    },
    checkNow: async () => {
      await dispatchUpdate({ kind: 'check-now' });
    },
    dismissWhatsNew: async (version: string) => {
      await dispatchUpdate({ kind: 'whats-new-dismiss', version });
    },
    dismissDownloaded: async (version: string) => {
      await dispatchUpdate({ kind: 'downloaded-dismiss', version });
    },
  },

  state: {
    query: () => invoke('ok:state:query'),
    resetIncompatible: () => invoke('ok:state:reset-incompatible'),
  },

  mcpWiring: {
    onShow(cb: (payload: OkMcpWiringShowPayload) => void) {
      const listener = (_event: IpcRendererEvent, payload: OkMcpWiringShowPayload) => cb(payload);
      ipcRenderer.on('ok:mcp-wiring:show', listener);
      return () => ipcRenderer.removeListener('ok:mcp-wiring:show', listener);
    },
    signalReady: () => {
      invoke('ok:mcp-wiring:renderer-ready').catch(() => {});
    },
    confirm: (request) =>
      invoke('ok:mcp-wiring:confirm', {
        editorIds: request.editorIds,
        pathInstall: request.pathInstall,
        skills: request.skills,
        ...(request.showIconAndStartAtLogin === true ? { showIconAndStartAtLogin: true } : {}),
      }),
    skip: () => invoke('ok:mcp-wiring:skip'),
    reconfigure: () => invoke('ok:mcp-wiring:reconfigure'),
  },

  spellcheck: {
    toggle: async () => {
      const result = await invoke('ok:spellcheck:toggle');
      if (result.status === 'applied') return result.enabled;
      throw new Error(result.message);
    },
    onChangeProblem(listener) {
      const problem = (_event: IpcRendererEvent, message: string) => listener(message);
      ipcRenderer.on('ok:spellcheck:problem', problem);
      return () => {
        ipcRenderer.removeListener('ok:spellcheck:problem', problem);
      };
    },
    onChanged(listener) {
      const changed = () => listener();
      ipcRenderer.on('ok:spellcheck:changed', changed);
      return () => {
        ipcRenderer.removeListener('ok:spellcheck:changed', changed);
      };
    },
    languages: async () =>
      asSpellingLanguagesQueryResult(
        await invoke('ok:menu:dispatch', { kind: 'spelling-languages-query' }),
      ),
  },

  integrations: {
    status: () =>
      invoke('ok:integrations:dispatch', { kind: 'status' }) as Promise<IntegrationsStatus>,
    setComponent: (request) =>
      invoke('ok:integrations:dispatch', {
        kind: 'set',
        component: request.component,
        enabled: request.enabled,
      }) as Promise<IntegrationsSetResult>,
  },

  projectIntegrations: {
    status: () =>
      invoke('ok:brain-integrations:dispatch', {
        kind: 'status',
      }) as Promise<BrainIntegrationsStatus>,
    setComponent: (request) =>
      invoke('ok:brain-integrations:dispatch', {
        kind: 'set',
        component: request.component,
        enabled: request.enabled,
      }) as Promise<BrainIntegrationsSetResult>,
  },

  agentIntegrations: {
    apply: (request) =>
      invoke('ok:integrations:dispatch', {
        kind: 'apply-batch',
        intents: request.intents,
      }) as Promise<AgentIntegrationsApplyResult>,
  },

  onboarding: {
    onToast(cb: (payload: OkOnboardingToastPayload) => void) {
      const listener = (_event: IpcRendererEvent, payload: OkOnboardingToastPayload) => cb(payload);
      ipcRenderer.on('ok:onboarding:toast', listener);
      return () => ipcRenderer.removeListener('ok:onboarding:toast', listener);
    },
  },

  editor: {
    notifyActiveTargetChanged: (target: OkEditorActiveTargetSnapshot) => {
      invoke('ok:editor:active-target-changed', target).catch(() => {});
    },
    notifyViewMenuStateChanged: (state: OkEditorViewMenuStateChange) => {
      invoke('ok:editor:view-menu-state-changed', state).catch(() => {});
    },
    notifyServerCapabilitiesChanged: (capabilities: OkEditorServerCapabilitiesSnapshot) => {
      invoke('ok:editor:server-capabilities-changed', capabilities).catch(() => {});
    },
    notifyBackgroundThrottle: (signal: { hasPendingWork: boolean }) => {
      invoke('ok:editor:background-throttle', signal).catch(() => {});
    },
  },

  menu: {
    dispatch: async (request: OkMenuUiDispatchRequest) =>
      asMenuRendererSnapshot(await invoke('ok:menu:dispatch', request)),
  },

  notifications: {
    show: async (request: OkDesktopNotificationShowRequest) => {
      await invoke('ok:menu:dispatch', { kind: 'notification-show', request });
    },
    withdraw: async (subject: string) => {
      await invoke('ok:menu:dispatch', { kind: 'notification-withdraw', subject });
    },
  },

  startup: {
    reportMarks: (marks: { pageListReadyMs: number; firstContentMs: number }) => {
      invoke('ok:startup:renderer-marks', marks).catch(() => {});
    },
  },

  sidebar: {
    expandAll(cb: () => void) {
      const listener = (_event: IpcRendererEvent) => cb();
      ipcRenderer.on('ok:sidebar:expand-all', listener);
      return () => ipcRenderer.removeListener('ok:sidebar:expand-all', listener);
    },
    collapseAll(cb: () => void) {
      const listener = (_event: IpcRendererEvent) => cb();
      ipcRenderer.on('ok:sidebar:collapse-all', listener);
      return () => ipcRenderer.removeListener('ok:sidebar:collapse-all', listener);
    },
  },

  terminal: {
    create: (opts) => invoke('ok:pty:create', opts),
    input: (ptyId, data) => {
      invoke('ok:pty:input', { ptyId, data }).catch(() => {});
    },
    resize: (ptyId, cols, rows) => {
      invoke('ok:pty:resize', { ptyId, cols, rows }).catch(() => {});
    },
    kill: (ptyId) => invoke('ok:pty:kill', { ptyId }),
    drain: (ptyId, bytes) => {
      invoke('ok:pty:drain', { ptyId, bytes }).catch(() => {});
    },
    list: () => invoke('ok:pty:list'),
    adopt: (ptyId, opts) => invoke('ok:pty:adopt', { ptyId, ...opts }),
    start: (ptyId) => invoke('ok:pty:adopt', { ptyId, start: true }),
    setMeta: (ptyId, meta) => {
      invoke('ok:pty:set-meta', { ptyId, ...meta }).catch(() => {});
    },
    setOrder: (orderedPtyIds) => {
      invoke('ok:pty:set-order', { orderedPtyIds: [...orderedPtyIds] }).catch(() => {});
    },
    getDockState: () => invoke('ok:terminal:dock-state'),
    setDockState: async (state) => {
      const request =
        state.surface === 'terminal'
          ? {
              surface: state.surface,
              order: [...state.order],
              activeKey: state.activeKey,
              terminalSnapshot: {
                tabs: state.terminalSnapshot.tabs.map((tab) => ({ ...tab })),
                activeOrdinal: state.terminalSnapshot.activeOrdinal,
              },
            }
          : {
              surface: state.surface,
              order: [...state.order],
              activeKey: state.activeKey,
              ...(state.split === undefined
                ? {}
                : { split: { first: state.split.first, second: state.split.second } }),
            };
      try {
        return await invoke('ok:terminal:set-dock-state', request);
      } catch (error) {
        if (isDockStateIpcTeardown(error)) return { ok: false, reason: 'ipc-unavailable' };
        throw error;
      }
    },
    setLayout: async ({ intent, layout }) => {
      const request = {
        intent,
        layout: {
          ...(layout.placement === undefined ? {} : { placement: layout.placement }),
          ...(layout.rightWidth === undefined ? {} : { rightWidth: layout.rightWidth }),
        },
      };
      try {
        return await invoke('ok:terminal:set-layout', request);
      } catch (error) {
        if (isDockStateIpcTeardown(error)) return { ok: false, reason: 'ipc-unavailable' };
        throw error;
      }
    },
    onData(cb) {
      const listener = (_event: IpcRendererEvent, msg: OkPtyData) => cb(msg);
      ipcRenderer.on('ok:pty:data', listener);
      return () => ipcRenderer.removeListener('ok:pty:data', listener);
    },
    onExit(cb) {
      const listener = (_event: IpcRendererEvent, msg: OkPtyExit) => cb(msg);
      ipcRenderer.on('ok:pty:exit', listener);
      return () => ipcRenderer.removeListener('ok:pty:exit', listener);
    },
    onNotice(cb) {
      const listener = (_event: IpcRendererEvent, msg: OkPtyNotice) => cb(msg);
      ipcRenderer.on('ok:pty:notice', listener);
      return () => ipcRenderer.removeListener('ok:pty:notice', listener);
    },
    claudePreflight: () => invoke('ok:terminal:claude-assist', { action: 'preflight' }),
    cliPreflight: (cli) => invoke('ok:terminal:cli-preflight', { cli }),
    cliInstalledMap: () => invoke('ok:terminal:cli-installed-map'),
    windowsShells: () => invoke('ok:terminal:windows-shells'),
  },

  accessibility: {
    isScreenReaderActive: () => screenReaderActive,
    onScreenReaderChanged(cb) {
      const listener = (_event: IpcRendererEvent, info: { screenReaderActive: boolean }) =>
        cb(info.screenReaderActive === true);
      ipcRenderer.on('ok:accessibility:changed', listener);
      return () => ipcRenderer.removeListener('ok:accessibility:changed', listener);
    },
  },

  platform: process.platform as HandoffHostPlatform,
  appVersion: parseArg('app-version') ?? '0.0.0',
  usesLegacyBetaInstallers: usesLegacyBetaInstallersOf(process.argv),
  instanceLabel: parseArg('instance-label') ?? null,
  mcpServerName: parseArg(MCP_SERVER_NAME_ARG_NAME) ?? null,
  cliCommandName: parseArg(CLI_COMMAND_NAME_ARG_NAME) ?? null,

  getPathForFile: (file) => {
    const path = webUtils.getPathForFile(file);
    return path === '' ? null : path;
  },

  setDisplayLockCrashKey: (state) => {
    if (new TextEncoder().encode(state).length > DISPLAY_LOCK_CRASH_KEY_MAX_BYTES) return;
    crashReporter.addExtraParameter(DISPLAY_LOCK_CRASH_KEY, state);
  },
};

if (isUninstallPreload(process.argv)) {
  contextBridge.exposeInMainWorld('okUninstall', createUninstallBridge(invoke));
} else if (windowKind !== undefined) {
  const desktopBridge: OkDesktopBridge = Object.assign(bridge, { windowKind });
  contextBridge.exposeInMainWorld('okDesktop', desktopBridge);
}
