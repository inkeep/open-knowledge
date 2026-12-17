import { invitationPath } from '@inkeep/openknowledge-core/notifications-api';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation } from '@tanstack/react-query';
import { MoreHorizontalIcon } from 'lucide-react';
import { type ReactNode, useRef } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import {
  type ConfirmationRequest,
  confirmationReturnFocus,
} from '@/components/confirmation/confirmation-request';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { copyLinkWithToast } from '@/lib/copy-text-with-toast';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import {
  invitationResend,
  invitationRevocation,
  type SentInvitationTarget,
  WorkspaceActionError,
  workspaceActionOptions,
} from '@/lib/data/workspace-actions';
import { announceInvitationEmail } from '@/lib/invitation-email-toast';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { unconfirmedResendMessage, useInvitationFailure } from './invitation-failure';

export interface InvitationRowChoices {
  readonly copy: boolean;
  readonly resend: boolean;
  readonly cancel: ((trigger: HTMLElement | null) => void) | null;
}

export function offersInvitationAction(choices: InvitationRowChoices): boolean {
  return choices.copy || choices.resend || choices.cancel !== null;
}

export function InvitationRowActions({
  host,
  scope,
  invitation,
  name,
  choices,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly invitation: SentInvitationTarget;
  readonly name: string;
  readonly choices: InvitationRowChoices;
}) {
  const { t } = useLingui();
  const failureMessage = useInvitationFailure();
  const trigger = useRef<HTMLButtonElement>(null);
  const { email, invitationId } = invitation;
  const resend = useMutation({
    ...workspaceActionOptions(host, invitationResend, scope),
    onSuccess: (delivery) => {
      if (delivery.kind === 'unknown') {
        toast.show({ title: t(unconfirmedResendMessage(email)), tone: 'warning' });
        return;
      }
      announceInvitationEmail('renewed', email, delivery);
    },
    onError: (error) => {
      const message = failureMessage(error, invitationResend.action, email);
      if (message !== null) toast.show({ title: message, tone: 'error' });
    },
  });
  const { cancel } = choices;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            ref={trigger}
            variant="ghost"
            size="icon-sm"
            aria-label={t`More actions for ${name}`}
          />
        }
      >
        <MoreHorizontalIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuGroup>
          {choices.copy ? (
            <DropdownMenuItem
              onClick={() =>
                copyLinkWithToast(
                  new URL(invitationPath(invitationId), configuredClients().cloudServer).href,
                )
              }
            >
              <Trans>Copy link</Trans>
            </DropdownMenuItem>
          ) : null}
          {choices.resend ? (
            <DropdownMenuItem
              disabled={resend.isPending}
              onClick={() => resend.mutate({ invitationId, email })}
            >
              <Trans>Resend invite</Trans>
            </DropdownMenuItem>
          ) : null}
          {cancel === null ? null : (
            <>
              {choices.copy || choices.resend ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem variant="destructive" onClick={() => cancel(trigger.current)}>
                <Trans>Cancel invitation</Trans>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function InvitationCancellation({
  host,
  scope,
  request,
  title,
  description,
  fallbackFocus,
  close,
  settle,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly request: ConfirmationRequest<SentInvitationTarget>;
  readonly title: string;
  readonly description: ReactNode;
  readonly fallbackFocus: () => HTMLElement | null;
  readonly close: () => void;
  readonly settle: () => void;
}) {
  const { t } = useLingui();
  const { email } = request.target;
  const cancellation = useMutation({
    ...workspaceActionOptions(host, invitationRevocation, scope),
    onSuccess: () => {
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'Invitation for {email} canceled' }), {
          email: renderEntityName(email),
        }),
        tone: 'success',
      });
      settle();
    },
    onError: (error) => {
      if (!(error instanceof WorkspaceActionError && error.failure.kind === 'invitation-answered'))
        return;
      toast.show({
        title: renderLocalizedMessage(
          msg({ message: '{email} already accepted or declined the invitation.' }),
          { email: renderEntityName(email) },
        ),
        tone: 'error',
      });
      settle();
    },
  });
  const failure = (): string | null => {
    if (!cancellation.isError) return null;
    const kind =
      cancellation.error instanceof WorkspaceActionError
        ? cancellation.error.failure.kind
        : 'failed';
    switch (kind) {
      case 'superseded':
      case 'invitation-answered':
        return null;
      case 'refused':
        return t`You can't manage invites in this workspace.`;
      case 'workspace-unavailable':
        return t`This workspace is no longer available.`;
      case 'invitation-unavailable':
        return t`This invitation is no longer available.`;
      case 'unanswered':
        return t`It isn't clear whether the invitation for ${email} was canceled. Reload the page to check.`;
      default:
        return t`Couldn't cancel the invitation for ${email}. Try again.`;
    }
  };
  return (
    <ConfirmationDialog
      open={request.open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={title}
      description={description}
      action={t`Cancel invitation`}
      pendingAction={t`Canceling`}
      cancel={t`Keep invitation`}
      destructive
      pending={cancellation.isPending}
      failure={failure()}
      onConfirm={() => cancellation.mutate(request.target)}
      finalFocus={() => confirmationReturnFocus(request, fallbackFocus())}
    />
  );
}
