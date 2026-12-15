import { Trans } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { renderEntityName } from '@/components/entity-name';
import { HOME_HEADING_CLASS } from '@/components/home/home-heading';
import { useGreeting } from '@/components/home/use-greeting';
import { buttonVariants } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import { ArrivalHeading } from './ArrivalHeading';
import { SharedWithYou } from './SharedWithYou';
import { ShellPage, ShellPageColumn } from './ShellPage';
import type { GuestWorkspace } from './shared-files';
import { workspaceHomePath } from './shell-paths';

const GUEST_GREETING_CLASS = `${HOME_HEADING_CLASS} text-center`;

export function GuestWorkspaceHome({
  accountName,
  workspace,
}: {
  accountName: string;
  workspace: GuestWorkspace;
}) {
  const greeting = useGreeting(accountName);
  const name = renderEntityName(workspace.name);
  return (
    <ShellPage className="overflow-y-auto">
      <ShellPageColumn className="my-auto gap-8">
        <div className="flex flex-col items-center gap-2">
          <ArrivalHeading
            brainPath={workspaceHomePath(workspace.alias)}
            className={GUEST_GREETING_CLASS}
          >
            {greeting}
          </ArrivalHeading>
          <p className="text-center text-muted-foreground text-sm">
            <Trans>You're a guest in {name}. You see only what's shared with you.</Trans>
          </p>
        </div>
        {workspace.files.length > 0 ? (
          <SharedWithYou files={workspace.files} />
        ) : (
          <div
            role="status"
            className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-6 py-10 text-center"
          >
            <p className="font-medium text-base **:data-[slot=entity-name]:font-semibold">
              <Trans>Nothing's shared with you in {name} anymore</Trans>
            </p>
            <p className="text-muted-foreground text-sm">
              <Trans>When someone shares a page with you here, it will show up on this page.</Trans>
            </p>
            <Link to="/" className={cn(buttonVariants({ variant: 'outline-mono' }))}>
              <Trans>Go to Home</Trans>
            </Link>
          </div>
        )}
      </ShellPageColumn>
    </ShellPage>
  );
}
