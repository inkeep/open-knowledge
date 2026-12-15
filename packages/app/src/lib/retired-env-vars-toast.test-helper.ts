import type { OkOnboardingToastPayload } from '@/lib/desktop-bridge-types';

export const startupWarning = {
  kind: 'retired-env-vars',
  renames: [
    {
      kind: 'renamed',
      retired: 'OK_RECLAIM_DISABLE',
      replacement: 'OPENKNOWLEDGE_RECLAIM_DISABLE',
    },
    {
      kind: 'renamed',
      retired: 'OK_UPDATER_FEED_URL',
      replacement: 'OPENKNOWLEDGE_UPDATER_FEED_URL',
    },
  ],
} as const satisfies OkOnboardingToastPayload;
