import { useSetting } from '@/settings/root/use-setting';
import { readCachedLanguagePreference, useApplyConfigLanguage } from './use-apply-config-language';

export function useApplyCachedLanguage(): void {
  const { entry } = useSetting('appearance.language');
  useApplyConfigLanguage({
    preference: readCachedLanguagePreference(),
    userConfigSynced: entry === undefined,
  });
}
