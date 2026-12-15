import type { FileOpCapability, FileOpsCapabilities } from '@inkeep/openknowledge-core/schemas/api';
import { t } from '@lingui/core/macro';
import { brainSetupUnavailableCopy } from './cloud-connection-copy';
import { type FileMutationVerb, fileOpForTarget } from './file-ops-capability-store';

export function duplicateUnavailableHint(): string {
  return t`Unavailable on this server`;
}

export function duplicateUnavailableMessage(): string {
  return t`Duplicate is unavailable on this server`;
}

export function linkOnlyDeletableMessage(): string {
  return t`A link can only be deleted. Move or copy what it points to instead.`;
}

/**
 * STOP: every verb `requiredFileOp` can return needs a sentence here, or its row greys
 * with no accessible name. The fallback stays generic rather than naming the wrong verb.
 */
export function fileOpUnavailableMessage(verb: FileOpCapability): string {
  if (verb === 'duplicate' || verb === 'assetDuplicate') return duplicateUnavailableMessage();
  if (verb === 'rename' || verb === 'assetRename') return t`Rename is unavailable on this server`;
  if (verb === 'delete' || verb === 'assetDelete') return t`Delete is unavailable on this server`;
  if (verb === 'createFolder') return t`New folder is unavailable on this server`;
  return t`This action is unavailable on this server`;
}

export interface GatedRowAction {
  disabled?: boolean;
  hint?: string;
  ariaLabel?: string;
  onSelect: () => void;
}

export function fileOpWaitsForSetupMessage(verb: FileOpCapability): string {
  const words = brainSetupUnavailableCopy();
  if (verb === 'duplicate' || verb === 'assetDuplicate') return t`Duplicate. ${words}`;
  if (verb === 'createFolder') return t`New folder. ${words}`;
  return words;
}

export function gatedRowAction(
  granted: boolean,
  verb: FileOpCapability,
  onSelect: () => void,
  waitsForSetup = false,
): GatedRowAction {
  if (granted) return { onSelect };
  if (waitsForSetup)
    return {
      disabled: true,
      hint: brainSetupUnavailableCopy(),
      ariaLabel: fileOpWaitsForSetupMessage(verb),
      onSelect,
    };
  return {
    disabled: true,
    hint: duplicateUnavailableHint(),
    ariaLabel: fileOpUnavailableMessage(verb),
    onSelect,
  };
}

export function mutationRowAction(
  fileOps: FileOpsCapabilities,
  verb: Exclude<FileMutationVerb, 'duplicate'>,
  targetKind: 'asset' | 'doc' | 'file' | 'folder',
  onSelect: () => void,
): GatedRowAction | undefined {
  const fileOp = fileOpForTarget(verb, targetKind);
  const granted = fileOps[fileOp] === true;
  if (targetKind === 'asset') return gatedRowAction(granted, fileOp, onSelect);
  return granted ? { onSelect } : undefined;
}
