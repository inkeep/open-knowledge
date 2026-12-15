import { brainKey, type CloudBrainId } from '@inkeep/openknowledge-core/names';
import { BRAIN_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { type QueryKey, queryOptions } from '@tanstack/react-query';
import type { DeviceBrainRef } from '@/lib/data/clients/clients';
import { channelReadPolicy } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { readKey } from '@/lib/data/settings-keys';
import { decodeSettingsResponse } from '@/lib/data/settings-reads';
import type { SettingsSnapshot } from './setting-place';
import {
  type BrainConnection,
  type BrainSettingsPlace,
  connectSettingsPlace,
} from './settings-root';

type BrainReadSubject =
  | { readonly brain: DeviceBrainRef; readonly accountId?: never }
  | { readonly brain: { readonly brainId: CloudBrainId }; readonly accountId: string };

export function brainSettingsKey(place: BrainReadSubject): QueryKey {
  return place.accountId === undefined
    ? [DEVICE_ROOT, 'ok-brain-settings', brainKey(place.brain)]
    : readKey(place.accountId, ['brains', 'settings', 'get'], { brainId: place.brain.brainId });
}

export async function readBrainSettings(connection: BrainConnection, signal?: AbortSignal) {
  const answer = await connection.api.brains.settings.get(
    { brainId: connection.brainId },
    { signal },
  );
  return decodeSettingsResponse(BRAIN_SETTINGS, answer, 'brains.settings.get');
}

export function brainSettingsReadOptions(place: BrainSettingsPlace | null) {
  return queryOptions<SettingsSnapshot>({
    queryKey: place === null ? ['ok-brain-settings'] : brainSettingsKey(place),
    queryFn: async ({ signal }) => readBrainSettings(await connectSettingsPlace(place), signal),
    enabled: place !== null,
    ...channelReadPolicy(['settings']),
  });
}
