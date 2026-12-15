import type { SyncStatus } from './use-sync-status';

export type ForcedCloseProviderEvent =
  | { event: 'status'; status: 'connecting' | 'connected' | 'disconnected' }
  | { event: 'disconnect' }
  | { event: 'synced'; state: boolean };

export type ForcedCloseStep = ForcedCloseProviderEvent & { shows: SyncStatus };

export const HALF_OPEN_FORCED_CLOSE_AND_RESYNC: readonly ForcedCloseStep[] = [
  { event: 'status', status: 'disconnected', shows: 'disconnected' },
  { event: 'disconnect', shows: 'disconnected' },
  { event: 'status', status: 'connecting', shows: 'connecting' },
  { event: 'status', status: 'connected', shows: 'connected' },
  { event: 'status', status: 'connected', shows: 'connected' },
  { event: 'synced', state: true, shows: 'synced' },
];
