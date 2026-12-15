import type { PairedWriteOrigin } from './server-observers.ts';

export const STAGED_DERIVE_ORIGIN = {
  source: 'local',
  skipStoreHooks: true,
  context: { origin: 'staged-derive', paired: true },
} as const satisfies PairedWriteOrigin;

export const STAGED_SOURCE_ORIGIN = {
  source: 'local',
  skipStoreHooks: true,
  context: { origin: 'staged-source' },
} as const;
