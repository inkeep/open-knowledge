import { queryOptions } from '@tanstack/react-query';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import type { SettingsSnapshot } from './setting-place';
import type { DeviceSettingsPlace } from './settings-root';

export const DEVICE_SETTINGS_KEY = [DEVICE_ROOT, 'device-settings'] as const;

export function deviceSettingsReadOptions(place: DeviceSettingsPlace | null) {
  return queryOptions<SettingsSnapshot>({
    queryKey: place === null ? ['unserved-device-settings'] : DEVICE_SETTINGS_KEY,
    enabled: place !== null,
    meta: { deviceSettingsPlace: place },
    queryFn: ({ signal }) => {
      if (place === null) throw new Error('This window has no device settings client.');
      return place.client.read(signal);
    },
    networkMode: 'offlineFirst',
    staleTime: Infinity,
    retry: retryTransientOnceWhileOnline,
  });
}
