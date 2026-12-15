import { BrainIcon } from '@/components/icons/BrainIcon';
import { SidebarGroup, SidebarMenu, SidebarMenuItem } from '@/components/ui/base-sidebar';
import { ShellSidebarRailSeparator } from '@/components/ui/shell-sidebar';

export function RailBrains({ active }: { active: boolean }) {
  return (
    <>
      <ShellSidebarRailSeparator />
      <SidebarGroup aria-hidden="true">
        <SidebarMenu>
          <SidebarMenuItem>
            <div
              data-active={active ? '' : undefined}
              className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-opacity duration-(--shell-sidebar-duration) ease-linear data-active:bg-desk-selected data-active:text-foreground motion-reduce:transition-none starting:opacity-0 [&_svg]:size-4"
            >
              <BrainIcon />
            </div>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarGroup>
    </>
  );
}
