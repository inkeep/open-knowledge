import type {
  CloudAssetRemoveRefusal,
  CloudAssetRemoveResult,
  CloudAssetRevealResult,
  CloudAssetRoot,
  CloudFolderCommandResult,
  CloudFolderStuckReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { I18n } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { getBrainScopeGeneration, registerBrainScopeReset } from '@/lib/brain-scope';
import { cloudFolderCommandFailureCopy } from '@/lib/cloud-folder-state';
import { revealInFileManagerMessage } from '@/lib/platform-labels';
import { type ToastAction, toast } from '@/lib/toast';

export interface OwnDaemonLink {
  readonly remove: () => void;
}

interface DaemonFileBridge {
  removeAsset?: (input: { relPath: string }) => Promise<CloudAssetRemoveResult>;
  revealAsset?: (input: { relPath: string }) => Promise<CloudAssetRevealResult>;
  retryAsset?: (input: { relPath: string }) => Promise<CloudFolderCommandResult>;
}

export type DaemonFileAction = 'retry' | 'remove' | 'reveal';

export function daemonFileActions(
  root: CloudAssetRoot,
  hold: CloudFolderStuckReason | null,
  cloudCopyKept: boolean,
): readonly DaemonFileAction[] {
  const retry = hold !== null && !(root === 'staging' && hold === 'local-copy-damaged');
  return [
    ...(retry ? (['retry'] as const) : []),
    ...(cloudCopyKept ? [] : (['remove'] as const)),
    ...(root === 'staging' ? [] : (['reveal'] as const)),
  ];
}

function specificRetryLabel(hold: CloudFolderStuckReason | null): string | undefined {
  switch (hold) {
    case 'cloud-removed-by-member':
    case 'cloud-folder-deleted':
      return t`Upload again`;
    case 'not-uploader':
      return t`Upload with this account`;
    case 'cloud-copy-damaged':
    case 'cloud-redirected':
      return t`Download again`;
    default:
      return undefined;
  }
}

export function daemonRetryLabel(hold: CloudFolderStuckReason | null): string {
  return specificRetryLabel(hold) ?? t`Retry`;
}

export function fileRetryLabel(hold: CloudFolderStuckReason | null): string {
  return specificRetryLabel(hold) ?? t`Try again`;
}

export function heldFileRecoveryActions(
  file: {
    root: CloudAssetRoot;
    reason: CloudFolderStuckReason;
    relPath: string;
    cloudCopyKept?: true;
  },
  i18n: I18n,
  fileName?: string,
) {
  const eligible = daemonFileActions(file.root, file.reason, file.cloudCopyKept === true);
  const bridge = window.okDesktop;
  const revealLabel = i18n._(
    bridge ? revealInFileManagerMessage(bridge.platform) : msg`Show in folder`,
  );
  const retryLabel = fileRetryLabel(file.reason);
  const qualifiedName = (label: string) =>
    fileName === undefined ? undefined : () => t`${label}: ${fileName}`;
  return {
    remove: eligible.includes('remove')
      ? {
          key: 'remove',
          kind: 'act',
          label: i18n._(msg`Remove`),
          ariaLabel: fileName === undefined ? undefined : () => t`Remove ${fileName}`,
          completion: 'keep',
          onSelect: () => void removeDaemonUpload(file.relPath),
        }
      : undefined,
    reveal: eligible.includes('reveal')
      ? {
          key: 'reveal',
          kind: 'leave-app',
          label: revealLabel,
          ariaLabel: qualifiedName(revealLabel),
          completion: 'keep',
          onSelect: () => void revealDaemonUpload(file.relPath),
        }
      : undefined,
    retry: eligible.includes('retry')
      ? {
          key: 'retry',
          kind: 'retry',
          label: retryLabel,
          ariaLabel: qualifiedName(retryLabel),
          completion: 'keep',
          onSelect: () => void retryDaemonUpload(file.relPath),
        }
      : undefined,
  } satisfies Record<DaemonFileAction, (ToastAction & { key: DaemonFileAction }) | undefined>;
}

const ownLinks = new Map<string, Set<OwnDaemonLink>>();
const removals = new Map<string, number>();
const retryingUploads = new Set<string>();

registerBrainScopeReset(() => retryingUploads.clear());

function daemonFileBridge(): DaemonFileBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.okDesktop?.cloud;
}

export function trackOwnDaemonLink(relPath: string, link: OwnDaemonLink): () => void {
  let links = ownLinks.get(relPath);
  if (links === undefined) {
    links = new Set();
    ownLinks.set(relPath, links);
  }
  const own = links;
  own.add(link);
  return () => {
    own.delete(link);
    if (own.size === 0 && ownLinks.get(relPath) === own) ownLinks.delete(relPath);
  };
}

export function daemonUploadRemovalPending(relPath: string): boolean {
  return removals.has(relPath);
}

function fileActionFailureCopy(reason: CloudAssetRemoveRefusal): string {
  switch (reason) {
    case 'not-bound':
      return cloudFolderCommandFailureCopy('not-bound');
    case 'folder-missing':
      return t`The folder is missing`;
    case 'not-found':
      return t`This file is no longer in the synced folder`;
    case 'not-pending':
      return cloudFolderCommandFailureCopy('not-stuck');
    case 'not-cloud-window':
    case 'invalid-request':
    case 'path-escape':
    case 'not-a-file':
    case 'not-an-asset':
    case 'not-a-drop':
    case 'disk':
      return cloudFolderCommandFailureCopy('error');
  }
}

function holdRemoval(relPath: string): () => void {
  removals.set(relPath, (removals.get(relPath) ?? 0) + 1);
  return () => {
    const left = (removals.get(relPath) ?? 1) - 1;
    if (left > 0) removals.set(relPath, left);
    else removals.delete(relPath);
  };
}

function reportFileActionError(generation: number, operation: string, error: unknown): void {
  console.error(`[daemon-upload-actions] ${operation} the file failed`, error);
  if (generation === getBrainScopeGeneration())
    toast.show({ title: cloudFolderCommandFailureCopy('error'), tone: 'error' });
}

export async function removeDaemonUpload(relPath: string): Promise<void> {
  const removeAsset = daemonFileBridge()?.removeAsset;
  if (typeof removeAsset !== 'function') return;
  const generation = getBrainScopeGeneration();
  const links = [...(ownLinks.get(relPath) ?? [])];
  const release = holdRemoval(relPath);
  try {
    const result = await removeAsset({ relPath });
    if (generation !== getBrainScopeGeneration()) return;
    if (result.ok || result.reason === 'not-found') {
      for (const link of links) link.remove();
      return;
    }
    if (result.reason === 'not-pending')
      toast.show({ title: fileActionFailureCopy(result.reason), tone: 'info' });
    else toast.show({ title: fileActionFailureCopy(result.reason), tone: 'error' });
  } catch (error) {
    reportFileActionError(generation, 'removing', error);
  } finally {
    release();
  }
}

export async function revealDaemonUpload(relPath: string): Promise<void> {
  const revealAsset = daemonFileBridge()?.revealAsset;
  if (typeof revealAsset !== 'function') return;
  const generation = getBrainScopeGeneration();
  try {
    const result = await revealAsset({ relPath });
    if (!result.ok && generation === getBrainScopeGeneration())
      toast.show({ title: fileActionFailureCopy(result.reason), tone: 'error' });
  } catch (error) {
    reportFileActionError(generation, 'showing', error);
  }
}

export async function retryDaemonUpload(relPath: string): Promise<void> {
  const retryAsset = daemonFileBridge()?.retryAsset;
  if (typeof retryAsset !== 'function' || retryingUploads.has(relPath)) return;
  retryingUploads.add(relPath);
  const generation = getBrainScopeGeneration();
  try {
    const result = await retryAsset({ relPath });
    if (result.ok || generation !== getBrainScopeGeneration()) return;
    if (result.reason === 'not-stuck')
      toast.show({ title: cloudFolderCommandFailureCopy(result.reason), tone: 'info' });
    else toast.show({ title: cloudFolderCommandFailureCopy(result.reason), tone: 'error' });
  } catch (error) {
    reportFileActionError(generation, 'retrying', error);
  } finally {
    if (generation === getBrainScopeGeneration()) retryingUploads.delete(relPath);
  }
}
