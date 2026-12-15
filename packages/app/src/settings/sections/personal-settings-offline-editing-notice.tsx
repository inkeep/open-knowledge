import { Trans } from '@lingui/react/macro';

export function PersonalSettingsOfflineEditingNotice() {
  return <Trans>You can change these settings when you reconnect.</Trans>;
}

export function canChangeColorThemes(light: boolean, dark: boolean): boolean {
  return light && dark;
}
