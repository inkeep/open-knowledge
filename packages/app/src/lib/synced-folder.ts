import {
  type AssetOpenRevealInsteadReason,
  assetOpenRefusalRevealsInstead,
  type BackgroundHostStatus,
  type CloudSyncedFile,
  type CloudSyncedItem,
  type CloudSyncedOpenResult,
  type CloudSyncedRevealResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { t } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import { desktopWindowRouter } from '@/cloud-web/desktop-window/window-router';
import { SETTINGS_FOLDER_SYNC_SECTION } from '@/cloud-web/settings-sections';
import { assetFileName } from '@/lib/asset-file-name';
import { getCloudBrain } from '@/lib/brain-capabilities';
import { getBrainScope } from '@/lib/brain-scope';
import {
  cloudFolderCommandFailureCopy,
  getCloudFolderState,
  subscribeCloudFolderState,
} from '@/lib/cloud-folder-state';
import { desktopWindowKind } from '@/lib/note-window-mode';
import { type ToastAction, toast } from '@/lib/toast';
import { cloudFolderSettingsTarget } from '@/lib/use-settings-route';

const BRIDGE_FAILED = { ok: false, reason: 'bridge-failed' } as const;

type SyncedRevealOutcome = CloudSyncedRevealResult | typeof BRIDGE_FAILED;
type SyncedOpenOutcome = CloudSyncedOpenResult | typeof BRIDGE_FAILED;
type SyncedRefusal = Extract<SyncedOpenOutcome, { readonly ok: false }>['reason'];
type SafeOpenRefusal = Extract<SyncedRefusal, AssetOpenRevealInsteadReason>;
type MissingCopyRefusal = Extract<
  SyncedRefusal,
  'not-in-folder' | 'not-found' | 'folder-missing' | 'not-bound' | 'not-running'
>;

interface SyncedAttempt {
  readonly action: 'reveal' | 'open';
  readonly item: CloudSyncedItem;
  readonly brainPath: string | null;
}

interface SyncedOpenOptions {
  readonly whenNotSynced?: () => void;
}

interface SyncedFileBridge {
  revealSyncedItem(item: CloudSyncedItem): Promise<CloudSyncedRevealResult>;
  openSyncedFile(item: CloudSyncedFile): Promise<CloudSyncedOpenResult>;
}

interface BackgroundHostBridge {
  status(): Promise<BackgroundHostStatus | null>;
  onStatus(listener: (status: BackgroundHostStatus) => void): () => void;
}

const listeners = new Set<() => void>();
let detach: (() => void) | null = null;
let hostStatus: BackgroundHostStatus | null = null;
let lastKnownStatus: BackgroundHostStatus | null = null;
let statusChanges = 0;
let agentUnavailableAt: number | null = null;

function notify(): void {
  for (const listener of listeners) listener();
}

function windowBrainUrl(): string | null {
  return getCloudBrain()?.projectUrl ?? null;
}

function backgroundHostBridge(): BackgroundHostBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.okDesktop?.cloud?.backgroundHost;
}

function recordHostStatus(next: BackgroundHostStatus, changed: boolean): void {
  if (changed) statusChanges += 1;
  hostStatus = next;
  lastKnownStatus = next;
  notify();
}

function followHostStatus(host: BackgroundHostBridge): () => void {
  let attached = true;
  let heard = false;
  const stop = host.onStatus((next) => {
    heard = true;
    recordHostStatus(next, true);
  });
  void host.status().then(
    (current) => {
      if (!attached || heard || current === null) return;
      recordHostStatus(current, current !== lastKnownStatus);
    },
    () => {},
  );
  return () => {
    attached = false;
    stop();
    hostStatus = null;
  };
}

function attach(): () => void {
  const brainUrl = windowBrainUrl();
  const host = backgroundHostBridge();
  if (brainUrl === null || host === undefined) return () => {};
  const stopFolder = subscribeCloudFolderState(brainUrl, notify);
  const stopHost = followHostStatus(host);
  return () => {
    stopFolder();
    stopHost();
  };
}

export function subscribeSyncedFolderActive(listener: () => void): () => void {
  listeners.add(listener);
  if (detach === null) detach = attach();
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || detach === null) return;
    const stop = detach;
    detach = null;
    stop();
  };
}

export function syncedFolderActive(): boolean {
  if (hostStatus !== 'running' || agentUnavailableAt === statusChanges) return false;
  const brainUrl = windowBrainUrl();
  if (brainUrl === null) return false;
  const state = getCloudFolderState(brainUrl);
  return state !== null && state !== undefined;
}

export function useSyncedFolderActive(): boolean {
  return useSyncExternalStore(subscribeSyncedFolderActive, syncedFolderActive, () => false);
}

function syncedFileBridge(): SyncedFileBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.okDesktop?.cloud;
}

function markSyncAgentUnavailable(): void {
  if (agentUnavailableAt === statusChanges) return;
  agentUnavailableAt = statusChanges;
  notify();
}

function isSafeOpenRefusal(reason: SyncedRefusal): reason is SafeOpenRefusal {
  return reason !== 'bridge-failed' && assetOpenRefusalRevealsInstead(reason);
}

function isMissingCopyRefusal(reason: SyncedRefusal): reason is MissingCopyRefusal {
  return (
    reason === 'not-in-folder' ||
    reason === 'not-found' ||
    reason === 'folder-missing' ||
    reason === 'not-bound' ||
    reason === 'not-running'
  );
}

function itemName(item: CloudSyncedItem): string | null {
  switch (item.kind) {
    case 'document':
      return assetFileName(item.documentPath);
    case 'asset':
    case 'folder':
      return assetFileName(item.relPath);
    case 'root':
      return null;
  }
}

function diskFailureCopy({ action, item }: SyncedAttempt): string {
  const fileName = itemName(item);
  if (fileName === null) return cloudFolderCommandFailureCopy('error');
  if (action === 'reveal') return t`Couldn't read ${fileName}.`;
  const target = fileName;
  return t`Could not open ${target}. Try opening it manually.`;
}

function refusalNotice(
  reason: Exclude<SyncedRefusal, SafeOpenRefusal>,
  attempt: SyncedAttempt,
): {
  readonly tone: 'info' | 'error';
  readonly text: string;
  readonly action?: ToastAction;
} {
  switch (reason) {
    case 'not-in-folder':
    case 'not-found':
      return { tone: 'info', text: t`This item isn't on this computer yet` };
    case 'not-bound':
    case 'not-running':
      return { tone: 'info', text: cloudFolderCommandFailureCopy('not-bound') };
    case 'folder-missing': {
      const text = t`Folder not found. Locate it in Folder sync settings.`;
      const { brainPath } = attempt;
      if (brainPath === null || desktopWindowKind() !== 'main') return { tone: 'error', text };
      const router = desktopWindowRouter();
      const match = router
        .matchRoutes(brainPath)
        .find((route) => route.routeId === '/$workspace/$brain');
      const target = match === undefined ? null : cloudFolderSettingsTarget(match.params);
      if (target === null) return { tone: 'error', text };
      const name = t`Folder sync`;
      const navigate = () => router.navigate(target);
      return {
        tone: 'error',
        text,
        action: {
          kind: 'page',
          label: t`Open settings`,
          onSelect: () => {
            if (getBrainScope().brainPath === brainPath)
              void import('@/cloud-web/brain-settings-navigation').then(
                ({ openBrainSettingsSection }) =>
                  openBrainSettingsSection(router, SETTINGS_FOLDER_SYNC_SECTION),
              );
            else
              void import('@/cloud-web/brain-switch')
                .then(({ openShellPage }) =>
                  openShellPage(router, {
                    name,
                    arrivalPath: brainPath,
                    focus: 'heading',
                    navigate,
                  }),
                )
                .catch((error: unknown) => {
                  console.warn('[synced-folder] could not open Folder sync settings', error);
                });
          },
        },
      };
    }
    case 'path-escape':
      return { tone: 'error', text: t`This path points outside the folder, so it's left alone` };
    case 'disk':
      return { tone: 'error', text: diskFailureCopy(attempt) };
    case 'busy':
      return { tone: 'error', text: cloudFolderCommandFailureCopy('busy') };
    case 'not-cloud-window':
    case 'invalid-request':
    case 'error':
    case 'bridge-failed':
      return { tone: 'error', text: cloudFolderCommandFailureCopy('error') };
  }
}

async function askMain<R>(
  action: string,
  call: (bridge: SyncedFileBridge) => Promise<R>,
): Promise<R | typeof BRIDGE_FAILED> {
  const bridge = syncedFileBridge();
  if (bridge === undefined) return BRIDGE_FAILED;
  try {
    return await call(bridge);
  } catch (error) {
    console.error(`[synced-folder] ${action} failed`, error);
    return BRIDGE_FAILED;
  }
}

function settle<R extends SyncedOpenOutcome>(
  result: R,
  attempt: SyncedAttempt,
  options: SyncedOpenOptions = {},
): R {
  if (result.ok) return result;
  if (result.reason === 'not-running') markSyncAgentUnavailable();
  if (isSafeOpenRefusal(result.reason)) return result;
  if (options.whenNotSynced !== undefined && isMissingCopyRefusal(result.reason)) {
    options.whenNotSynced();
    return result;
  }
  const { tone, text, action } = refusalNotice(result.reason, attempt);
  toast.show({ title: text, tone, actions: action === undefined ? undefined : { main: action } });
  return result;
}

export async function revealSyncedItem(item: CloudSyncedItem): Promise<SyncedRevealOutcome> {
  const { brainPath } = getBrainScope();
  return settle(await askMain('revealing the item', (bridge) => bridge.revealSyncedItem(item)), {
    action: 'reveal',
    item,
    brainPath,
  });
}

export async function openSyncedFile(
  item: CloudSyncedFile,
  options: SyncedOpenOptions = {},
): Promise<SyncedOpenOutcome> {
  const { brainPath } = getBrainScope();
  return settle(
    await askMain('opening the file', (bridge) => bridge.openSyncedFile(item)),
    { action: 'open', item, brainPath },
    options,
  );
}

export async function openSyncedFileOrReveal(
  item: CloudSyncedFile,
  options: SyncedOpenOptions = {},
): Promise<SyncedOpenOutcome> {
  const opened = await openSyncedFile(item, options);
  if (opened.ok || !isSafeOpenRefusal(opened.reason)) return opened;
  await revealSyncedItem(item);
  return opened;
}

export function _resetSyncedFolder(): void {
  const stop = detach;
  detach = null;
  listeners.clear();
  if (stop !== null) stop();
  hostStatus = null;
  lastKnownStatus = null;
  statusChanges = 0;
  agentUnavailableAt = null;
}
