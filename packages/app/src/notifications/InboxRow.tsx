import { useLingui } from '@lingui/react/macro';
import { AtSign, Check, FolderPlus, Mail, MessageSquare, UserPlus } from 'lucide-react';
import { type MouseEvent, type ReactNode, useId, useRef } from 'react';
import { NamedAgentIcon } from '@/components/icons/AgentIcon';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/base-avatar';
import { Button } from '@/components/ui/base-button';
import { avatarTone } from '@/lib/avatar-tone';
import { nameInitial } from '@/lib/name-initial';
import { cn } from '@/lib/utils';
import type { InboxEntry } from './inbox-entries';
import {
  type NotificationKind,
  NotificationSentence,
  notificationActivity,
  notificationActorName,
  notificationKind,
  notificationSummary,
} from './notification-copy';

export type InboxRowTarget =
  | {
      readonly kind: 'link';
      readonly place?: string;
      readonly href: string;
      readonly external?: boolean;
      readonly onOpen?: (event: MouseEvent<HTMLAnchorElement>) => void;
    }
  | { readonly kind: 'action'; readonly place?: string; readonly onActivate: () => void }
  | { readonly kind: 'inert'; readonly place?: string };

const AGENT_TONE = 'bg-muted text-foreground';

const KIND_ICONS: Record<NotificationKind, typeof AtSign> = {
  mention: AtSign,
  reply: MessageSquare,
  added: FolderPlus,
  invite: Mail,
  joined: UserPlus,
  activity: MessageSquare,
};

export function ActorAvatar({ entry }: { readonly entry: InboxEntry }) {
  const credit = entry.actors[0];
  const person = credit?.createdBy ?? null;
  const kind = notificationKind(entry);
  const KindIcon = KIND_ICONS[kind];
  const isAgent = credit !== undefined && credit.actor !== null;
  const name = notificationActorName(entry);
  const image = isAgent ? null : (person?.image ?? null);
  return (
    <span className="relative mt-0.5 inline-flex shrink-0">
      <Avatar size="sm" aria-hidden="true" className="after:border-0">
        {image === null ? null : <AvatarImage src={image} alt="" referrerPolicy="no-referrer" />}
        <AvatarFallback
          className={cn(
            'font-semibold text-[11px]',
            isAgent ? AGENT_TONE : cn('text-avatar-foreground', avatarTone(person?.userId ?? name)),
          )}
        >
          {isAgent ? (
            <NamedAgentIcon agentName={credit.actor?.name} className="size-3" />
          ) : (
            nameInitial(person?.name || name) || '?'
          )}
        </AvatarFallback>
      </Avatar>
      <span
        data-testid="inbox-row-kind"
        data-kind={kind}
        aria-hidden="true"
        className="absolute -end-1 -bottom-1 inline-flex size-3.5 items-center justify-center rounded-full bg-muted text-muted-foreground ring-[1.5px] ring-popover"
      >
        <KindIcon className="size-2.5" strokeWidth={2.5} />
      </span>
    </span>
  );
}

export function InboxRow({
  entry,
  entryKey,
  now,
  target,
  onMarkRead,
}: {
  readonly entry: InboxEntry;
  readonly entryKey: string;
  readonly now: number;
  readonly target: InboxRowTarget;
  readonly onMarkRead: ((row: HTMLElement | null) => void) | undefined;
}) {
  const { t } = useLingui();
  const rowRef = useRef<HTMLDivElement>(null);
  const summaryId = useId();
  const unread = entry.unreadCount > 0;
  const summary = notificationSummary(entry);
  const when = notificationActivity(entry, now);
  const { place } = target;
  const activity = place === undefined ? when : t`${place}, ${when}`;
  const label = unread ? t`Unread: ${summary}, ${activity}` : t`${summary}, ${activity}`;
  const canMark = unread && onMarkRead !== undefined;

  const content = (
    <>
      <ActorAvatar entry={entry} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          className={cn(
            'line-clamp-2 break-words text-sm leading-snug',
            unread
              ? 'text-foreground/80 **:data-[slot=entity-name]:text-foreground'
              : 'text-muted-foreground',
          )}
        >
          <NotificationSentence entry={entry} />
        </span>
        {place === undefined ? null : (
          <span className="truncate text-muted-foreground text-xs">{place}</span>
        )}
      </span>
      <span
        className={cn(
          'flex shrink-0 items-center gap-1.5 pt-0.5',
          canMark &&
            'pointer-fine:group-focus-within/inbox-row:invisible pointer-fine:group-hover/inbox-row:invisible pointer-coarse:me-11',
        )}
      >
        <span className="whitespace-nowrap text-muted-foreground text-xs tabular-nums">{when}</span>
        <span
          aria-hidden="true"
          data-testid="inbox-row-unread"
          className={cn('size-2 rounded-full', unread ? 'bg-primary' : 'invisible')}
        />
      </span>
    </>
  );

  const rowClassName = 'flex w-full items-start gap-2.5 rounded-md px-2 py-2 text-start';
  const activeClassName =
    'outline-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring';

  let row: ReactNode;
  if (target.kind === 'action') {
    row = (
      <Button
        id={summaryId}
        type="button"
        variant="ghost"
        aria-label={label}
        onClick={target.onActivate}
        data-notification-entry=""
        className={cn(
          rowClassName,
          activeClassName,
          'h-auto justify-start whitespace-normal font-normal',
        )}
      >
        {content}
      </Button>
    );
  } else if (target.kind === 'inert') {
    row = (
      <div className={rowClassName}>
        <span id={summaryId} className="sr-only">
          {label}
        </span>
        <span aria-hidden="true" className="contents">
          {content}
        </span>
      </div>
    );
  } else {
    row = (
      <a
        id={summaryId}
        href={target.href}
        target={target.external ? '_blank' : undefined}
        rel={target.external ? 'noopener noreferrer' : undefined}
        aria-label={label}
        onClick={target.onOpen}
        data-notification-entry=""
        className={cn(rowClassName, activeClassName)}
      >
        {content}
      </a>
    );
  }

  return (
    <div
      ref={rowRef}
      data-inbox-row=""
      data-entry-key={entryKey}
      className="group/inbox-row relative"
    >
      {row}
      {canMark ? (
        <Button
          type="button"
          variant="outline"
          size="icon-xs"
          aria-label={t`Mark as read`}
          aria-describedby={summaryId}
          onClick={() => onMarkRead(rowRef.current)}
          data-testid="inbox-row-mark-read"
          className="pointer-events-none absolute end-2 top-1.5 bg-popover opacity-0 focus-visible:pointer-events-auto focus-visible:opacity-100 group-focus-within/inbox-row:pointer-events-auto group-focus-within/inbox-row:opacity-100 group-hover/inbox-row:pointer-events-auto group-hover/inbox-row:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 motion-safe:transition-opacity"
        >
          <Check aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}
