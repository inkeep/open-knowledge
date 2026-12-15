import type { LocalTransactionOrigin } from '@hocuspocus/server';

export const EMPTY_FRAGMENT_SEED_ORIGIN = {
  source: 'local',
  skipStoreHooks: true,
  context: { origin: 'empty-fragment-seed' },
} as const satisfies LocalTransactionOrigin;
