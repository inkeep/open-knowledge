import { BrainSettingsIconLink } from './BrainSettingsLink';
import { useRouteFileAccess } from './file-access';
import { SETTINGS_GENERAL_SECTION } from './settings-sections';
import { usePresentedRoute } from './use-shell-location';

export function BrainSettingsToolbarLink() {
  const { workspaceAlias, brainAlias, settingsView } = usePresentedRoute();
  const fileAccess = useRouteFileAccess();
  if (workspaceAlias === null || brainAlias === null || settingsView !== null) return null;
  if (fileAccess !== null) return null;
  return <BrainSettingsIconLink section={SETTINGS_GENERAL_SECTION} />;
}
