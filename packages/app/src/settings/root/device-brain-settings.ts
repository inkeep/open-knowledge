import { queryOptions } from '@tanstack/react-query';
import type { DeviceBrainSettingsPlace } from '@/lib/data/clients/device-brain-settings-client';
import { retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import type { SettingsSnapshot } from './setting-place';
import { deviceBrainSettingsKey } from './settings-root';

export function deviceBrainSettingsReadOptions(place: DeviceBrainSettingsPlace | null) {
  return queryOptions<SettingsSnapshot>({
    queryKey: place
      ? deviceBrainSettingsKey(place.deviceBrain)
      : ['unserved-device-brain-settings'],
    enabled: place !== null && !place.unavailable,
    meta: { deviceBrainSettingsPlace: place },
    queryFn: ({ signal }) => {
      if (place === null) throw new Error('No brain is shown for these settings.');
      return place.client.read(signal);
    },
    networkMode: 'offlineFirst',
    staleTime: Infinity,
    retry: retryTransientOnceWhileOnline,
  });
}
