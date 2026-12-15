import { useLingui } from '@lingui/react/macro';
import { thisComputerLabel } from '@/lib/platform-labels';
import type { SettingsLayer } from './settings-sections';

export function useSettingsLayerLabel(): (layer: SettingsLayer) => string {
  const { t } = useLingui();
  return (layer) => {
    switch (layer) {
      case 'account':
        return t`You`;
      case 'device':
        return thisComputerLabel(window.okDesktop?.platform);
      case 'workspace':
        return t`Workspace`;
      case 'you-in-workspace':
        return t`You in this workspace`;
      case 'project':
        return t`Brain`;
      case 'you-in-project':
        return t`You in this brain`;
    }
  };
}
