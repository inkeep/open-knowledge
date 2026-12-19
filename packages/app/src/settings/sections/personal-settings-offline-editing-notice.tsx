import { useLingui } from '@lingui/react/macro';
import { REASON_COPY } from '@/lib/reason-copy';

export function PersonalSettingsOfflineEditingNotice() {
  const { i18n } = useLingui();
  return i18n._(REASON_COPY.cloud_unreachable());
}

export function canChangeColorThemes(light: boolean, dark: boolean): boolean {
  return light && dark;
}
