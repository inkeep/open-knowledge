import {
  ACCOUNT_SETTINGS_POLL_MS,
  accountSettingsPollDelayMs,
} from '@inkeep/openknowledge-core/settings';
import { type QueryKey, queryOptions } from '@tanstack/react-query';
import { retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import { pageAccountChangeNoted } from '@/lib/page-account';
import type { SettingsSnapshot } from './setting-place';
import { type PersonalSettingsPlace, settingsPlaceKey } from './settings-root';

export function personalSettingsKey(place: PersonalSettingsPlace | null): QueryKey {
  return [...(place === null ? [] : settingsPlaceKey(place)), 'personal-settings'];
}

export function personalSettingsReadOptions(place: PersonalSettingsPlace | null) {
  return queryOptions<SettingsSnapshot>({
    queryKey: personalSettingsKey(place),
    meta: { personalSettingsPlace: place },
    queryFn: ({ signal }) => {
      if (place === null) throw new Error('Personal settings have no place yet.');
      return place.client.read(signal);
    },
    enabled: () => place !== null && (place.person === 'device' || !pageAccountChangeNoted()),
    networkMode: 'offlineFirst',
    staleTime: place?.client.host === 'web' ? ACCOUNT_SETTINGS_POLL_MS : 10_000,
    retry: retryTransientOnceWhileOnline,
    refetchInterval: (query) =>
      place?.client.host === 'web'
        ? accountSettingsPollDelayMs(
            () => (Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt) % 997) / 997,
          )
        : false,
    refetchOnWindowFocus: (query) =>
      query.state.data?.cloudUnreachable === undefined ? true : 'always',
    refetchOnReconnect: (query) =>
      query.state.data?.cloudUnreachable === undefined ? true : 'always',
  });
}
