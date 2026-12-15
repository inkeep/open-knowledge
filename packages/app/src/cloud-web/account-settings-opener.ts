import type { OkSettingsSection } from '@inkeep/openknowledge-core/desktop-bridge';
import { useLingui } from '@lingui/react/macro';
import { useRouteContext, useRouter } from '@tanstack/react-router';
import { accountReturnState, useAccountReturn } from './account-return';
import { openShellPage } from './brain-switch';
import { settingsPageDestination } from './settings-page-destination';
import { useAccountPageHost } from './use-account-settings-pages';
import { usePresentedRoute } from './use-shell-location';

export function useOpenSettingsPage(): (section: OkSettingsSection | null) => Promise<void> {
  const { t } = useLingui();
  const router = useRouter();
  const host = useAccountPageHost();
  const desktop = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind !== undefined,
  });
  const { workspaceAlias, brainAlias } = usePresentedRoute();
  const accountReturn = useAccountReturn({
    workspaceAlias,
    brainAlias,
    workspaceName: null,
    brainName: null,
  });
  return (section) => {
    const page = settingsPageDestination(section, desktop, host);
    const path = page.path;
    return openShellPage(router, {
      name: t(page.label),
      arrivalPath: path,
      focus: 'heading',
      navigate: () => router.navigate({ to: path, state: accountReturnState(accountReturn) }),
    });
  };
}
