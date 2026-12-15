import { Trans } from '@lingui/react/macro';
import { HomeIcon, SettingsIcon, UsersIcon } from 'lucide-react';
import type { ReactElement } from 'react';
import { SidebarGroup, SidebarMenu, SidebarMenuItem } from '@/components/ui/base-sidebar';
import { ShellSidebarMenuButton, ShellSidebarMenuIcon } from '@/components/ui/shell-sidebar';

export function ShellPlaceLinks({
  home,
  members,
  settings,
}: {
  home: ReactElement;
  members: ReactElement | null;
  settings: ReactElement | null;
}) {
  return (
    <SidebarGroup>
      <SidebarMenu>
        <SidebarMenuItem>
          <ShellSidebarMenuButton render={home}>
            <ShellSidebarMenuIcon>
              <HomeIcon aria-hidden="true" />
            </ShellSidebarMenuIcon>
            <span>
              <Trans>Home</Trans>
            </span>
          </ShellSidebarMenuButton>
        </SidebarMenuItem>
        {members === null ? null : (
          <SidebarMenuItem>
            <ShellSidebarMenuButton render={members}>
              <ShellSidebarMenuIcon>
                <UsersIcon aria-hidden="true" />
              </ShellSidebarMenuIcon>
              <span>
                <Trans>Manage team</Trans>
              </span>
            </ShellSidebarMenuButton>
          </SidebarMenuItem>
        )}
        {settings === null ? null : (
          <SidebarMenuItem>
            <ShellSidebarMenuButton render={settings}>
              <ShellSidebarMenuIcon>
                <SettingsIcon aria-hidden="true" />
              </ShellSidebarMenuIcon>
              <span>
                <Trans>Settings</Trans>
              </span>
            </ShellSidebarMenuButton>
          </SidebarMenuItem>
        )}
      </SidebarMenu>
    </SidebarGroup>
  );
}
