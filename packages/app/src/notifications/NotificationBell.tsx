import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { cloudOrigin } from '@/lib/account-links';
import { routeHref } from '@/lib/app-route';
import { useControlPlane } from '@/lib/brain-capabilities';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { hashFromThreadId } from '@/lib/doc-hash';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { InboxPanel, type InboxTargetOf } from './InboxPanel';
import { InboxPopover } from './InboxPopover';
import { notificationWorkspacePath } from './inbox-entry-target';
import { workspaceBrainsOptions } from './notification-queries';
import type { HostedWorkspaceInbox } from './use-hosted-notifications';

const BELL_BADGE_MAX = 99;

function notificationBadgeText(unread: number): string {
  return unread > BELL_BADGE_MAX ? `${BELL_BADGE_MAX}+` : String(unread);
}

export function NotificationCountBadge({
  unread,
  className,
}: {
  readonly unread: number;
  readonly className?: string;
}) {
  if (unread <= 0) return null;
  return (
    <Badge
      variant="default"
      aria-hidden="true"
      data-testid="notification-count-badge"
      className={cn(
        'pointer-events-none absolute -top-1 -end-1.5 pointer-coarse:top-0.5 pointer-coarse:end-0 h-3.5 min-w-3.5 rounded-full border-0 py-0 font-sans text-[9px] leading-none tabular-nums',
        unread < 10 ? 'w-3.5 px-0' : 'px-1',
        className,
      )}
    >
      {notificationBadgeText(unread)}
    </Badge>
  );
}

export function NotificationBell({ inbox }: { readonly inbox: HostedWorkspaceInbox | null }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  if (inbox === null) return null;
  const { unread } = inbox;
  const label =
    unread > 0 ? t`Inbox (${plural(unread, { one: '# unread', other: '# unread' })})` : t`Inbox`;

  return (
    <Tooltip>
      <InboxPopover
        open={open}
        onOpenChange={setOpen}
        label={t`Inbox`}
        trigger={
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label={label}
                data-testid="notification-bell"
                className="relative size-7 shrink-0 text-muted-foreground hover:bg-accent pointer-coarse:size-10"
              />
            }
          >
            <Bell aria-hidden="true" className="size-4" />
            <NotificationCountBadge unread={unread} />
          </TooltipTrigger>
        }
      >
        <BrainWindowInbox inbox={inbox} onNavigate={() => setOpen(false)} />
      </InboxPopover>
      <TooltipContent hidden={open}>
        <Trans>Inbox</Trans>
      </TooltipContent>
    </Tooltip>
  );
}

function BrainWindowInbox({
  inbox,
  onNavigate,
}: {
  readonly inbox: HostedWorkspaceInbox;
  readonly onNavigate: () => void;
}) {
  const { t } = useLingui();
  const controlPlane = useControlPlane();
  const siteOrigin =
    controlPlane.kind === 'cloud' && controlPlane.links !== null ? cloudOrigin() : null;
  const brains =
    useQuery(workspaceBrainsOptions(inbox.source.accountId, inbox.workspaceId)).data ?? null;

  const targetOf: InboxTargetOf = (entry, markRead) => {
    const { subject } = entry;
    const brain = brains?.find((candidate) => candidate.brainId === entry.brainId);
    const place = brain?.name;
    if (subject === null || subject.kind === 'document') return { kind: 'inert', place };
    const readOnOpen = () => void markRead();
    const workspacePath = notificationWorkspacePath(entry);
    if (workspacePath !== null) {
      if (siteOrigin === null) return { kind: 'inert', place };
      const href = new URL(workspacePath, siteOrigin).href;
      return {
        kind: 'link',
        href,
        place,
        external: true,
        onOpen: (event) => {
          readOnOpen();
          dispatchExternalLinkClick(event, href);
          onNavigate();
        },
      };
    }
    const thread = subject.kind === 'comment_thread' ? subject.id : undefined;
    if (entry.brainId === inbox.brainId && thread !== undefined)
      return {
        kind: 'link',
        href: routeHref(hashFromThreadId(thread)),
        place,
        onOpen: () => {
          readOnOpen();
          onNavigate();
        },
      };
    const landing = window.okDesktop?.landing;
    const brainId = entry.brainId === null ? undefined : parseCloudBrainId(entry.brainId);
    if (landing === undefined || brainId === undefined) return { kind: 'inert', place };
    const target: WindowTarget = {
      kind: 'notice',
      account: { server: configuredClients().cloudServer, accountId: inbox.source.accountId },
      workspaceId: entry.workspaceId,
      brainId,
      subject,
    };
    return {
      kind: 'action',
      place,
      onActivate: () => {
        onNavigate();
        landing.land(target).then(readOnOpen, (error: unknown) => {
          console.warn('[notifications] main did not land the notification', error);
          toast.show({ title: t`Failed to open brain.`, tone: 'error' });
        });
      },
    };
  };

  return (
    <InboxPanel
      key={inbox.workspaceId}
      source={inbox.source}
      scope={{ workspaceId: inbox.workspaceId }}
      unread={inbox.unread}
      targetOf={targetOf}
    />
  );
}
