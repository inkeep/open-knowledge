import { createRootRouteWithContext } from '@tanstack/react-router';
import { BrainScopeOutlet } from '@/cloud-web/BrainScopeOutlet';
import { DeletedAccountGate } from '@/cloud-web/DeletedAccountScreen';
import { DesktopMainWindowParts } from '@/cloud-web/desktop-window/DesktopMainWindowParts';
import { DesktopWindowThemeReport } from '@/cloud-web/desktop-window/DesktopWindowThemeReport';
import { PageNotFound } from '@/cloud-web/PageNotFound';
import type { ShellRouterContext } from '@/cloud-web/router-context';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { ShellFrame } from '@/cloud-web/ShellFrame';

import { usePresentedRoute } from '@/cloud-web/use-shell-location';
import { SlidevPluginAutoInstall } from '@/components/slidev-plugin';
import { BrowserDeviceSettingsHost, DeviceSettingsHost } from '@/settings/root/DeviceSettingsHost';

export const Route = createRootRouteWithContext<ShellRouterContext>()({
  component: ShellTopLayout,
  notFoundComponent: PageNotFound,
});

function BrainNoteSlidevInstall() {
  const { place } = usePresentedRoute();
  const brain =
    place.kind === 'cloud-brain-by-identity' ||
    place.kind === 'project' ||
    place.kind === 'local-brain';
  return brain ? <SlidevPluginAutoInstall /> : null;
}

function ShellTopLayout() {
  const { windowKind } = Route.useRouteContext();
  switch (windowKind) {
    case undefined:
      return (
        <BrowserDeviceSettingsHost>
          <ShellAccountSettings>
            <DeletedAccountGate>
              <ShellFrame />
            </DeletedAccountGate>
          </ShellAccountSettings>
        </BrowserDeviceSettingsHost>
      );
    case 'main':
      return (
        <DeviceSettingsHost>
          <SlidevPluginAutoInstall />
          <DesktopWindowThemeReport />
          <ShellAccountSettings>
            <DeletedAccountGate>
              <ShellFrame desktopWindow />
            </DeletedAccountGate>
          </ShellAccountSettings>
          <DesktopMainWindowParts />
        </DeviceSettingsHost>
      );
    case 'note':
    case 'lone-file':
      return (
        <DeviceSettingsHost>
          {windowKind === 'note' && <BrainNoteSlidevInstall />}
          <DesktopWindowThemeReport />
          <ShellAccountSettings>
            <BrainScopeOutlet />
          </ShellAccountSettings>
        </DeviceSettingsHost>
      );
  }
}
