import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { INVITATION_LIFETIME_DAYS } from '@inkeep/openknowledge-core/public-api-values';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { PersonAvatar } from '@/components/PersonAvatar';
import { PendingPersonAvatar } from '@/components/PersonRow';
import { Badge } from '@/components/ui/base-badge';
import { TableCell } from '@/components/ui/table';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { toDate } from '@/lib/time';
import { SettingsMemberRole } from './settings-member-role';
import { SettingsPersonCell } from './settings-person-cell';

type ListedInvitation = PublicApiOutputs['workspaces']['invitations']['list']['items'][number];
type WorkspaceInvitation = Extract<ListedInvitation, { readonly workspaceRole: unknown }>;

export interface InvitedPerson {
  readonly email: string;
  readonly image: string | null;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

interface InvitationPersonProps {
  readonly invitation: Pick<WorkspaceInvitation, 'email' | 'status' | 'createdAt' | 'expiresAt'>;
  readonly person: InvitedPerson | undefined;
  readonly name: string;
  readonly now: number;
}

function useInvitationPresentation({ invitation, person, name, now }: InvitationPersonProps) {
  const { t, i18n } = useLingui();
  const locale = i18n.locale || undefined;
  const day = (at: number) =>
    new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      year: new Date(at).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric',
    }).format(at);
  const resentWhen = (at: number) => {
    const elapsed = now - at;
    if (elapsed < MINUTE_MS) return t`just now`;
    if (elapsed < HOUR_MS) {
      const mins = Math.floor(elapsed / MINUTE_MS);
      return t`${plural(mins, { one: '# min ago', other: '# min ago' })}`;
    }
    if (new Date(at).toDateString() === new Date(now).toDateString()) {
      const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(at);
      return t`today at ${time}`;
    }
    return day(at);
  };
  const createdAtMs = toDate(invitation.createdAt)?.getTime() ?? Number.NaN;
  const expiresAtMs = toDate(invitation.expiresAt)?.getTime() ?? Number.NaN;
  const resentAtMs = expiresAtMs - INVITATION_LIFETIME_DAYS * DAY_MS;
  const expired = invitation.status === 'expired';
  const invited = day(createdAtMs);
  const resent = resentWhen(resentAtMs);
  const ends = day(expiresAtMs);
  const dates = [
    resentAtMs > createdAtMs ? t`Resent ${resent}` : t`Invited ${invited}`,
    expired ? t`Expired ${ends}` : t`Expires ${ends}`,
  ].join(' · ');
  const email = hasDistinctPersonDetail(name, invitation.email) ? invitation.email : null;
  const avatar =
    person === undefined ? (
      <PendingPersonAvatar email={invitation.email} />
    ) : (
      <PersonAvatar seed={person.email} name={name} image={person.image} className="size-7" />
    );
  const statusVariant = expired ? 'warning' : 'gray';
  const statusLabel = expired ? <Trans>Expired</Trans> : <Trans>Invited</Trans>;
  const tag = (
    <Badge variant={statusVariant} size="sm">
      {statusLabel}
    </Badge>
  );
  const wrappingTag = (
    <Badge
      variant={statusVariant}
      size="sm"
      className="h-auto max-w-full whitespace-normal wrap-anywhere"
    >
      {statusLabel}
    </Badge>
  );
  return { avatar, tag, wrappingTag, email, dates };
}

export function SettingsInvitationPersonCell(props: InvitationPersonProps) {
  const { avatar, tag, email, dates } = useInvitationPresentation(props);
  return (
    <TableCell>
      <SettingsPersonCell
        avatar={avatar}
        name={props.name}
        tag={tag}
        detail={email === null ? dates : [email, dates].join(' · ')}
      />
    </TableCell>
  );
}

export function CompactWorkspaceInvitationCells({
  roleLabel,
  ...props
}: InvitationPersonProps & { readonly roleLabel: string }) {
  const { avatar, wrappingTag, email, dates } = useInvitationPresentation(props);
  return (
    <>
      <TableCell className="whitespace-normal">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span aria-hidden="true" className="flex shrink-0">
            {avatar}
          </span>
          <div className="flex min-w-0 flex-auto flex-col wrap-anywhere">
            <span title={props.name} className="font-medium">
              {props.name}
            </span>
            {email !== null && (
              <span title={email} className="text-muted-foreground">
                {email}
              </span>
            )}
            <span title={dates} className="truncate text-muted-foreground">
              {dates}
            </span>
          </div>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex flex-col items-start">
          <SettingsMemberRole label={roleLabel} />
          {wrappingTag}
        </div>
      </TableCell>
    </>
  );
}
