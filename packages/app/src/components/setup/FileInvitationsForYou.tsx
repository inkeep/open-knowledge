import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useId, useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import { FileEntryIcon } from '@/components/file-entry-icon';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import type { FileInvitationForYou } from '@/lib/invitations-for-you';
import { acceptFileInvitationForYou } from '@/lib/invitations-for-you-actions';
import { fileInvitationOpenMessage } from '@/lib/invitations-for-you-messages';
import { messageContent, type ProseMessage } from '@/lib/named-message';
import {
  openingInvitationId,
  type SetupActionEvent,
  type SetupActionState,
} from './setup-action-state';

export function FileInvitationsForYou({
  api,
  accountId,
  invitations,
  unavailable,
  onRetry,
  onOpened,
  onSignedOut,
  action,
  onAction,
}: {
  api: PublicApiClient;
  accountId: string;
  invitations: readonly FileInvitationForYou[];
  unavailable: boolean;
  onRetry: () => void;
  onOpened: (address: string) => void;
  onSignedOut: () => void;
  action: SetupActionState;
  onAction: (event: SetupActionEvent) => void;
}) {
  const { t } = useLingui();
  const headingId = useId();
  const alert = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<ProseMessage | null>(null);
  useFailureToast(failure);
  useEffect(() => {
    if (failure !== null) alert.current?.focus();
  }, [failure]);
  if (invitations.length === 0 && !unavailable) return null;

  const open = async (invitation: FileInvitationForYou) => {
    setFailure(null);
    onAction({
      kind: 'action-started',
      action: { kind: 'opening-file', invitationId: invitation.id },
    });
    const result = await acceptFileInvitationForYou(api, accountId, invitation.id);
    if (result.ok) {
      onAction({ kind: 'leaving-page' });
      onOpened(result.address);
      return;
    }
    onAction({ kind: 'action-settled' });
    if (result.reason === 'signed-out') {
      onSignedOut();
      return;
    }
    setFailure(fileInvitationOpenMessage(invitation, result.reason));
  };

  const locked = action.kind !== 'idle';
  const opening = openingInvitationId(action);
  const openingFile = invitations.find((invitation) => invitation.id === opening)?.documentTitle;

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3"
      data-testid="file-invitations-for-you"
    >
      <h2 id={headingId} className="font-medium text-base">
        <Trans>Shared with you</Trans>
      </h2>
      {unavailable ? (
        <Alert data-testid="file-invitations-for-you-unavailable">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <Trans>We could not check for files shared with you.</Trans>
            </span>
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              <Trans>Try again</Trans>
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      <ul className="flex flex-col gap-2">
        {invitations.map((invitation) => {
          const file = invitation.documentTitle;
          const inviter = renderEntityName(invitation.invitedBy.name);
          const workspace = renderEntityName(invitation.workspaceName);
          const openingThis = opening === invitation.id;
          return (
            <li
              key={invitation.id}
              className="flex items-center justify-between gap-3 rounded-lg border bg-background px-4 py-3"
              data-testid="file-invitation-for-you"
            >
              <div className="flex min-w-0 items-center gap-3">
                <span
                  aria-hidden="true"
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
                >
                  <FileEntryIcon
                    kind="file"
                    path={file}
                    showExtensionBadge={false}
                    className="size-4"
                  />
                </span>
                <div className="flex min-w-0 flex-col">
                  <span className="truncate font-medium text-sm">{file}</span>
                  <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
                    <span className="truncate">
                      <Trans>
                        Shared by {inviter} · {workspace}
                      </Trans>
                    </span>
                    <Badge variant="gray">
                      <Trans>Guest</Trans>
                    </Badge>
                  </span>
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                aria-disabled={locked}
                aria-busy={openingThis}
                className="shrink-0 aria-disabled:pointer-events-none aria-disabled:opacity-50"
                onClick={() => {
                  if (!locked) void open(invitation);
                }}
                aria-label={openingThis ? t`Opening ${file}` : t`Open ${file}`}
                data-testid="open-file-invitation-button"
              >
                {openingThis ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    <span>
                      <Trans>Opening</Trans>
                    </span>
                  </>
                ) : (
                  <span>
                    <Trans>Open</Trans>
                  </span>
                )}
              </Button>
            </li>
          );
        })}
      </ul>
      <div role="status" aria-live="polite" className="sr-only">
        {openingFile === undefined ? null : t`Opening ${openingFile}…`}
      </div>
      {failure !== null ? (
        <Alert
          ref={alert}
          tabIndex={-1}
          variant="destructive"
          className="outline-none"
          data-testid="file-invitation-for-you-error"
        >
          <AlertDescription>{messageContent(failure)}</AlertDescription>
        </Alert>
      ) : null}
    </section>
  );
}
