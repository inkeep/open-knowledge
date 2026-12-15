import type { ShellBrain } from './shell-lists';

export type WorkspaceBrainsWait = 'membership' | 'restoring' | null;

export const SETTING_UP_POLL_MS = 2000;
export const SETTING_UP_POLL_AFTER_FAILURE_MS = 30_000;

export type WorkspaceHomeView =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'membership-pending' }
  | { readonly kind: 'restoring' }
  | { readonly kind: 'listed'; readonly brains: readonly ShellBrain[] };

export function classifyWorkspaceHome(
  brains: readonly ShellBrain[] | null,
  readFailed: boolean,
  wait: WorkspaceBrainsWait,
  sharedFilesPending = false,
): WorkspaceHomeView {
  if (wait === 'membership' && (brains === null ? !readFailed : brains.length === 0))
    return { kind: 'membership-pending' };
  const view = classifyBrainsRead(brains, readFailed, wait === 'restoring');
  return sharedFilesPending && view.kind !== 'restoring' && wait !== 'membership'
    ? { kind: 'loading' }
    : view;
}

export function classifyBrainsRead(
  brains: readonly ShellBrain[] | null,
  readFailed: boolean,
  brainsReopening: boolean,
): Exclude<WorkspaceHomeView, { kind: 'membership-pending' }> {
  if (brains === null) {
    if (readFailed) return { kind: 'failed' };
    return brainsReopening ? { kind: 'restoring' } : { kind: 'loading' };
  }
  if (brains.length > 0) return { kind: 'listed', brains };
  if (brainsReopening) return { kind: 'restoring' };
  return readFailed ? { kind: 'failed' } : { kind: 'empty' };
}

export function settingUpPollInterval(lastReadFailed: boolean): number {
  return lastReadFailed ? SETTING_UP_POLL_AFTER_FAILURE_MS : SETTING_UP_POLL_MS;
}

export function settingUpPoll(
  brains: readonly ShellBrain[] | null,
  lastReadFailed: boolean,
): number | false {
  if (brains?.some((brain) => brain.availability === 'setting-up') !== true) return false;
  return settingUpPollInterval(lastReadFailed);
}
