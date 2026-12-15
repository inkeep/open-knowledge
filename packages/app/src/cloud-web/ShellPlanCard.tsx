import { useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { HourglassIcon, LockIcon, SparklesIcon } from 'lucide-react';
import { useState } from 'react';
import { SidebarMenuItem } from '@/components/ui/base-sidebar';
import { ShellSidebarMenuButton, ShellSidebarMenuIcon } from '@/components/ui/shell-sidebar';
import { planCardState } from './plan-card-state';
import { WORKSPACE_BILLING_SECTION } from './settings-sections';
import type { ShellWorkspace } from './shell-lists';
import { usePlanOffers } from './use-billing-configured';

export function ShellPlanCard({ workspace }: { workspace: ShellWorkspace }) {
  const { t } = useLingui();
  const plans = usePlanOffers();
  const [renderedAt] = useState(() => Date.now());
  if (plans === undefined) return null;
  const state = planCardState(workspace, plans, renderedAt);
  const { plan, kind } = workspace;
  if (state === null || plan === undefined || kind === undefined) return null;
  const name = plan.name ?? plan.id;
  const opensBilling = workspace.canUpdate;
  const offered = plans[kind].paid.name;
  const label =
    state === 'free' ? name : state === 'read-only' ? t`${offered} · Read-only` : t`${name} trial`;
  const Icon = state === 'free' ? SparklesIcon : state === 'read-only' ? LockIcon : HourglassIcon;
  if (!opensBilling) {
    return (
      <SidebarMenuItem>
        <div
          className="flex h-9 w-full items-center gap-2 overflow-hidden p-2 text-muted-foreground text-sm group-data-[collapsible=icon]:my-0.5 group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-1.25"
          data-testid="shell-plan-card"
          title={label}
        >
          <ShellSidebarMenuIcon>
            <Icon aria-hidden="true" />
          </ShellSidebarMenuIcon>
          <span className="truncate font-medium">{label}</span>
        </div>
      </SidebarMenuItem>
    );
  }
  return (
    <SidebarMenuItem>
      <ShellSidebarMenuButton
        size="md"
        // oxlint-disable-next-line shadcn/no-restyle -- The plan card is outlined in the open sidebar and drops the outline when collapsed, and its start padding gives back the outline's pixel so its icon lines up with the other footer rows. ShellSidebarMenuButton has no outline variant yet.
        className="border border-sidebar-border ps-1.75 group-data-[collapsible=icon]:border-0"
        data-testid="shell-plan-card"
        render={
          <Link
            to="/$workspace/~/settings/$"
            params={{ workspace: workspace.alias, _splat: WORKSPACE_BILLING_SECTION.id }}
            aria-label={t`${label}. Open billing`}
          />
        }
      >
        <ShellSidebarMenuIcon>
          <Icon aria-hidden="true" />
        </ShellSidebarMenuIcon>
        <span className="truncate font-medium text-foreground">{label}</span>
      </ShellSidebarMenuButton>
    </SidebarMenuItem>
  );
}
