import {
  type BrainCapabilityList,
  can,
  type DocumentCapabilityList,
  readBrainCapabilities,
  readDocumentCapabilities,
} from '@inkeep/openknowledge-core/public-api';

export type ShareMode = 'hidden' | 'undecided' | 'copy' | 'share' | 'pending';

export interface ShareModeInputs {
  readonly documentPath: string | null;
  readonly file: { readonly capabilities: DocumentCapabilityList } | null;
  readonly settingUp: boolean;
  readonly brain: { readonly capabilities: BrainCapabilityList | null } | undefined;
  readonly brainFailed: boolean;
}

export function shareMode({
  documentPath,
  file,
  settingUp,
  brain,
  brainFailed,
}: ShareModeInputs): ShareMode {
  if (documentPath === null) return 'hidden';
  if (file !== null && !can(readDocumentCapabilities(file.capabilities), 'share')) return 'hidden';
  if (settingUp) return 'pending';
  if (brain === undefined) return brainFailed ? 'copy' : 'undecided';
  if (brain.capabilities === null) return 'copy';
  return can(readBrainCapabilities(brain.capabilities), 'share') ? 'share' : 'hidden';
}
