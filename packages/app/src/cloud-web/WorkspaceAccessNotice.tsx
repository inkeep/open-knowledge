import { Trans, useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { LockIcon } from 'lucide-react';
import { LiveRegion } from '@/components/LiveAnnouncement';
import { buttonVariants } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import { workspaceAccessNotice } from '@/lib/workspace-access-notice';
import { WORKSPACE_BILLING_SECTION } from './settings-sections';
import type { ShellWorkspace } from './shell-lists';

export function WorkspaceAccessNotice({ workspace }: { readonly workspace: ShellWorkspace }) {
  const { t } = useLingui();
  if (workspace.access === undefined) return null;
  const notice = workspaceAccessNotice({
    access: workspace.access,
    canManageBilling: workspace.canManageBilling,
  });
  return (
    <LiveRegion role="status" data-testid="workspace-access-notice" className="empty:absolute">
      {notice === null ? null : (
        <div className="flex items-center gap-3 rounded-lg border border-destructive/20 bg-destructive/5 py-2 ps-3.5 pe-2 text-sm">
          <LockIcon aria-hidden="true" className="size-4 shrink-0 text-destructive" />
          <p className="min-w-0 flex-1 font-medium">{t(notice)}</p>
          {workspace.canManageBilling ? (
            <Link
              to="/$workspace/~/settings/$"
              params={{ workspace: workspace.alias, _splat: WORKSPACE_BILLING_SECTION.id }}
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'shrink-0')}
            >
              <Trans>Open Billing</Trans>
            </Link>
          ) : null}
        </div>
      )}
    </LiveRegion>
  );
}
