import { useSettingsPageOpener } from './settings-page-opener';

export function useAgentSettingsOpener(): (() => void) | undefined {
  const openPage = useSettingsPageOpener();
  return openPage === null
    ? undefined
    : () => {
        void openPage('agent-connections');
      };
}
