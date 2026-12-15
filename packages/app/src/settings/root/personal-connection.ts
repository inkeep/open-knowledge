import type { LocalSettingsThemeResource } from '@inkeep/openknowledge-core/user-settings-api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  PersonalSettingsClient,
  PersonalSettingsReading,
} from '@/lib/data/clients/personal-settings-client';
import { personalSettingsReadOptions } from './personal-settings';
import { useSettingsPlaces } from './settings-root';

export type PersonalThemeLibrary = Pick<
  PersonalSettingsClient,
  'listThemes' | 'createTheme' | 'updateTheme' | 'deleteTheme'
>;

const NO_SAVED_THEMES: readonly LocalSettingsThemeResource[] = [];

function connectionDetails(reading: PersonalSettingsReading) {
  return {
    cloudUnreachable: reading.cloudUnreachable,
    savedThemesInUse: reading.savedThemesInUse ?? NO_SAVED_THEMES,
  };
}

export function usePersonalConnection() {
  const place = useSettingsPlaces().account;
  const options = personalSettingsReadOptions(place ?? null);
  const queries = useQueryClient();
  const { data } = useQuery({ ...options, enabled: false, select: connectionDetails });
  const themeLibrary: PersonalThemeLibrary | null = place?.client ?? null;
  return {
    host: place?.client.host,
    person: place?.person,
    cloudUnreachable: data?.cloudUnreachable,
    savedThemesInUse: data?.savedThemesInUse ?? NO_SAVED_THEMES,
    readSavedThemesInUse() {
      const held = queries.getQueryData(options.queryKey);
      return held === undefined ? undefined : (held.savedThemesInUse ?? NO_SAVED_THEMES);
    },
    themeLibrary,
    followsBrowser: place === undefined,
  };
}
