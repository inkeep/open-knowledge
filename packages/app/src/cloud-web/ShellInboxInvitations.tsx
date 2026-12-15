import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { use, useEffect, useId, useReducer, useRef } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import type { InvitationForYou } from '@/lib/invitations-for-you';
import {
  declineInvitationForYou,
  type InvitationAnswerFailure,
  joinInvitedWorkspace,
  useSentOrJoinedWorkspaceJoins,
} from '@/lib/invitations-for-you-actions';
import { invitationAnswerMessage } from '@/lib/invitations-for-you-messages';
import { messageContent } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { InboxHeadingContext } from '@/notifications/inbox-heading';
import { openPageThrough } from './brain-switch';
import {
  answeringInvitation,
  IDLE_INBOX_ANSWER,
  type InboxAnswerAction,
  inboxAnswerFailure,
  shownInvitations,
  transitionInboxAnswer,
} from './inbox-answer-state';
import { WorkspaceAvatar } from './ShellAvatar';
import { shellAccountApi, shellQueries } from './shell-data';

function InvitationSentence({ invitation }: { readonly invitation: InvitationForYou }) {
  const inviter = invitation.invitedBy.name;
  const workspace = invitation.workspaceName;
  return invitation.workspaceRole === 'admin' ? (
    <Trans>
      {renderEntityName(inviter)} invited you to the {renderEntityName(workspace)} workspace as an
      admin
    </Trans>
  ) : (
    <Trans>
      {renderEntityName(inviter)} invited you to the {renderEntityName(workspace)} workspace
    </Trans>
  );
}

export function ShellInboxInvitations({
  accountId,
  shownWorkspaceId,
}: {
  readonly accountId: string;
  readonly shownWorkspaceId: string;
}) {
  const { t } = useLingui();
  const headingId = useId();
  const inboxHeading = use(InboxHeadingContext);
  const heading = useRef<HTMLHeadingElement>(null);
  const router = useRouter();
  const invitations = useQuery(shellQueries(accountId).invitationsForYou());
  const [inbox, dispatchAnswer] = useReducer(transitionInboxAnswer, IDLE_INBOX_ANSWER);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const sentOrJoined = useSentOrJoinedWorkspaceJoins(accountId);
  const failure = inboxAnswerFailure(inbox);
  useFailureToast(failure);
  const items = shownInvitations(inbox, invitations.data?.items ?? []);
  const joinedElsewhere = sentOrJoined.find((join) =>
    items.some((invitation) => invitation.id === join.id),
  );
  const busy =
    answeringInvitation(inbox) ??
    (joinedElsewhere === undefined
      ? null
      : { invitationId: joinedElsewhere.id, action: 'join' as const });
  if (items.length === 0 && failure === null) return null;

  const answered = (action: InboxAnswerAction, invitation: InvitationForYou) => {
    dispatchAnswer({ kind: 'answered' });
    if (items.length === 1) inboxHeading.current?.focus();
    else heading.current?.focus();
    const name = invitation.workspaceName;
    toast.show({
      title:
        action === 'join'
          ? renderLocalizedMessage(msg({ message: 'You accepted the invitation to {name}.' }), {
              name: renderEntityName(name),
            })
          : renderLocalizedMessage(msg({ message: 'You declined the invitation to {name}.' }), {
              name: renderEntityName(name),
            }),
      tone: 'success',
    });
  };

  const refused = (
    action: InboxAnswerAction,
    invitation: InvitationForYou,
    reason: InvitationAnswerFailure,
  ) => {
    const message = invitationAnswerMessage(action, invitation, reason);
    if (!mounted.current) {
      if (message !== null) toast.show({ title: messageContent(message), tone: 'error' });
      return;
    }
    heading.current?.focus();
    dispatchAnswer({ kind: 'failed', message });
  };

  const answer = async (action: InboxAnswerAction, invitation: InvitationForYou) => {
    dispatchAnswer({
      kind: 'started',
      invitationId: invitation.id,
      action,
      shown: items,
    });
    if (action === 'decline') {
      const result = await declineInvitationForYou(
        shellAccountApi(accountId),
        accountId,
        invitation.id,
      );
      if (result.ok) answered(action, invitation);
      else refused(action, invitation, result.reason);
      return;
    }
    const result = await joinInvitedWorkspace(shellAccountApi(accountId), accountId, invitation);
    if (!result.ok) {
      refused(action, invitation, result.reason);
      return;
    }
    answered(action, invitation);
    if (invitation.workspaceId === shownWorkspaceId) return;
    await openPageThrough(router, { name: invitation.workspaceName, href: result.href });
  };

  const locked = busy !== null;
  const joiningName =
    busy?.action === 'join'
      ? items.find((invitation) => invitation.id === busy.invitationId)?.workspaceName
      : undefined;

  return (
    <section aria-labelledby={headingId} data-testid="inbox-invitations">
      <h3
        id={headingId}
        ref={heading}
        tabIndex={-1}
        className="px-2 pt-2.5 pb-1 font-medium font-mono text-2xs text-muted-foreground uppercase tracking-widest outline-none"
      >
        <Trans>Invitations</Trans>
      </h3>
      <ul className="flex flex-col">
        {items.map((invitation) => {
          const name = invitation.workspaceName;
          const busyThis = busy?.invitationId === invitation.id;
          const joiningThis = busyThis && busy.action === 'join';
          return (
            <li
              key={invitation.id}
              className="flex items-start gap-2.5 rounded-md px-2 py-2"
              data-testid="inbox-invitation"
            >
              <span aria-hidden="true" className="mt-0.5 inline-flex shrink-0">
                <WorkspaceAvatar seed={invitation.workspaceId} name={name} surface="popover" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                <span
                  data-testid="inbox-invitation-sentence"
                  className="break-words text-muted-foreground text-sm leading-snug"
                >
                  <InvitationSentence invitation={invitation} />
                </span>
                <span className="flex items-center gap-2">
                  <Button
                    variant="outline-mono"
                    size="xs"
                    disabled={locked}
                    focusableWhenDisabled
                    aria-label={t`Decline the invitation to ${name}`}
                    onClick={() => void answer('decline', invitation)}
                  >
                    <Trans>Decline</Trans>
                  </Button>
                  <Button
                    size="xs"
                    disabled={locked}
                    focusableWhenDisabled
                    aria-busy={busyThis}
                    aria-label={joiningThis ? t`Joining ${name}` : t`Join ${name}`}
                    onClick={() => void answer('join', invitation)}
                  >
                    {busyThis ? <Spinner aria-hidden="true" /> : null}
                    <span>{joiningThis ? <Trans>Joining</Trans> : <Trans>Join</Trans>}</span>
                  </Button>
                </span>
              </span>
            </li>
          );
        })}
      </ul>
      <div role="status" aria-live="polite" className="sr-only" data-testid="inbox-join-status">
        {joiningName === undefined
          ? null
          : t`Joining ${{ joiningName: escapeNameForDisplay(joiningName) }}…`}
      </div>
      {failure === null ? null : (
        <p role="alert" className="px-2 pb-2 text-destructive text-xs">
          {messageContent(failure)}
        </p>
      )}
    </section>
  );
}
