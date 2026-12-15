import {
  commandAvailabilitySpecById,
  requiredFileOp,
} from '@inkeep/openknowledge-core/commands/command-identity';
import {
  ALL_FILE_OPS_CAPABILITIES,
  FILE_OP_CAPABILITY_KEYS,
  type FileOpCapability,
  type FileOpsCapabilities,
} from '@inkeep/openknowledge-core/schemas/api';
import { useSyncExternalStore } from 'react';
import { isAppUpdateRequired, subscribeAppUpdateRequired } from './app-update-required';
import {
  accessWithoutHold,
  getBrowserBrainEditAccess,
  subscribeBrowserBrain,
} from './brain-capabilities';
import { registerBrainScopeReset, subscribeShownBrain } from './brain-scope';
import { accountSessionEndedForShownBrain, subscribeAccountSession } from './brain-session-ended';
import {
  presentedPendingBrain,
  subscribePresentedPendingBrain,
} from './pending-brain-presentation';

const FILE_MUTATION_COMMANDS = {
  rename: commandAvailabilitySpecById('rename'),
  duplicate: commandAvailabilitySpecById('duplicate'),
  delete: commandAvailabilitySpecById('move-to-trash'),
} as const;

export type FileMutationVerb = keyof typeof FILE_MUTATION_COMMANDS;

export const DISK_FILE_OPS_CAPABILITIES = ALL_FILE_OPS_CAPABILITIES;

const LEGACY_STORE_FILE_OPS_CAPABILITIES: FileOpsCapabilities = Object.freeze({
  createPage: true,
  createFolder: true,
  rename: true,
  delete: true,
  duplicate: false,
  upload: false,
  assetRename: false,
  assetDelete: false,
  assetDuplicate: false,
});

const VIEW_ONLY_FILE_OPS_CAPABILITIES: FileOpsCapabilities = Object.freeze({
  createPage: false,
  createFolder: false,
  rename: false,
  delete: false,
  duplicate: false,
  upload: false,
  assetRename: false,
  assetDelete: false,
  assetDuplicate: false,
});

const SETTING_UP_FILE_OPS_CAPABILITIES: FileOpsCapabilities = Object.freeze({
  createPage: true,
  createFolder: false,
  rename: true,
  delete: true,
  duplicate: false,
  upload: false,
  assetRename: false,
  assetDelete: false,
  assetDuplicate: false,
});

let snapshot: FileOpsCapabilities = DISK_FILE_OPS_CAPABILITIES;
const listeners = new Set<() => void>();

export function inferLegacyFileOpsCapabilities(storeOwnsDocIdentity: boolean): FileOpsCapabilities {
  return storeOwnsDocIdentity ? LEGACY_STORE_FILE_OPS_CAPABILITIES : DISK_FILE_OPS_CAPABILITIES;
}

function fileOpsHold(): 'view-only' | 'setting-up' | null {
  if (
    accountSessionEndedForShownBrain() ||
    isAppUpdateRequired() ||
    !accessWithoutHold(getBrowserBrainEditAccess()).canEdit
  )
    return 'view-only';
  return presentedPendingBrain() === null ? null : 'setting-up';
}

export function getFileOpsCapabilities(): FileOpsCapabilities {
  switch (fileOpsHold()) {
    case 'view-only':
      return VIEW_ONLY_FILE_OPS_CAPABILITIES;
    case 'setting-up':
      return SETTING_UP_FILE_OPS_CAPABILITIES;
    case null:
      return snapshot;
  }
}

export function fileOpsWaitForSetup(): boolean {
  return fileOpsHold() === 'setting-up';
}

export function setFileOpsCapabilities(
  next: FileOpsCapabilities | undefined,
  storeOwnsDocIdentity: boolean,
): void {
  const value = next ?? inferLegacyFileOpsCapabilities(storeOwnsDocIdentity);
  if (FILE_OP_CAPABILITY_KEYS.every((key) => snapshot[key] === value[key])) return;
  snapshot = value;
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn('[file-ops-capability-store] subscriber threw:', error);
    }
  }
}

registerBrainScopeReset(() => {
  setFileOpsCapabilities(DISK_FILE_OPS_CAPABILITIES, false);
});

export function subscribeToFileOpsCapabilities(listener: () => void): () => void {
  listeners.add(listener);
  const unsubscribeAccess = subscribeBrowserBrain(listener);
  const unsubscribeSession = subscribeAccountSession(listener);
  const unsubscribeShownBrain = subscribeShownBrain(listener);
  const unsubscribeUpdateRequired = subscribeAppUpdateRequired(listener);
  const unsubscribePending = subscribePresentedPendingBrain(listener);
  return () => {
    listeners.delete(listener);
    unsubscribeAccess();
    unsubscribeSession();
    unsubscribeShownBrain();
    unsubscribeUpdateRequired();
    unsubscribePending();
  };
}

export function fileOpForTarget(
  verb: FileMutationVerb,
  targetKind: 'asset' | 'doc' | 'file' | 'folder',
): FileOpCapability {
  return (
    requiredFileOp(FILE_MUTATION_COMMANDS[verb], targetKind === 'file' ? 'doc' : targetKind) ?? verb
  );
}

export function useFileOpsCapabilities(): FileOpsCapabilities {
  return useSyncExternalStore(
    subscribeToFileOpsCapabilities,
    getFileOpsCapabilities,
    getFileOpsCapabilities,
  );
}

export function useFileOpsWaitForSetup(): boolean {
  return useSyncExternalStore(
    subscribeToFileOpsCapabilities,
    fileOpsWaitForSetup,
    fileOpsWaitForSetup,
  );
}

export function __resetFileOpsCapabilityStoreForTests(): void {
  snapshot = DISK_FILE_OPS_CAPABILITIES;
  listeners.clear();
}
