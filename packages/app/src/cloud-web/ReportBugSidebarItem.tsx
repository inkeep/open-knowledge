import { Trans } from '@lingui/react/macro';
import { isMacOS } from '@tiptap/core';
import { Bug } from 'lucide-react';
import { SidebarMenuItem } from '@/components/ui/base-sidebar';
import { Kbd } from '@/components/ui/kbd';
import {
  ShellSidebarMenuButton,
  ShellSidebarMenuIcon,
  useShellSidebar,
} from '@/components/ui/shell-sidebar';
import { formatShortcut } from '@/lib/keyboard-shortcuts';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { useOfferCloudReportInSidebar, useReportBug } from '@/lib/report-bug';

export function ReportBugSidebarItem() {
  const report = useReportBug();
  const { dismissDrawer } = useShellSidebar();
  useOfferCloudReportInSidebar(report.kind === 'web' && report.available);
  if (!report.available) return null;
  return (
    <SidebarMenuItem>
      <ShellSidebarMenuButton
        aria-keyshortcuts={isMacOS() ? 'Meta+Shift+D' : 'Control+Shift+D'}
        onClick={() => {
          if (report.kind === 'web') {
            report.start({ launcherBorne: false }, dismissDrawer);
            return;
          }
          dismissDrawer();
          emitLocalMenuAction('report-bug', { launcherBorne: false });
        }}
      >
        <ShellSidebarMenuIcon>
          <Bug aria-hidden="true" />
        </ShellSidebarMenuIcon>
        <span className="truncate">
          <Trans>Report a bug</Trans>
        </span>
        <span
          aria-hidden="true"
          className="ms-auto flex shrink-0 transition-opacity max-sm:pointer-coarse:hidden duration-(--shell-sidebar-duration) ease-linear group-data-[collapsible=icon]:opacity-0 motion-reduce:transition-none"
        >
          <Kbd>{formatShortcut('report-bug')}</Kbd>
        </span>
      </ShellSidebarMenuButton>
    </SidebarMenuItem>
  );
}
