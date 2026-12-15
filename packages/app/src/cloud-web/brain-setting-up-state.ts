import type { ShellBrain } from './shell-lists';

export type SettingUpBrainListing = { readonly kind: 'waiting' } | { readonly kind: 'recheck' };

export function classifySettingUpBrain(
  brains: readonly ShellBrain[] | null,
  readFailed: boolean,
  brainId: string,
): SettingUpBrainListing {
  if (readFailed) return { kind: 'recheck' };
  if (brains === null) return { kind: 'waiting' };
  const listed = brains.find((brain) => brain.brainId === brainId);
  return listed?.availability === 'setting-up' ? { kind: 'waiting' } : { kind: 'recheck' };
}
