import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { absoluteTime } from '@/lib/time-display';

export function InvitationDetails({
  inviterName,
  workspaceRole,
  expiresAt,
}: {
  inviterName: string;
  workspaceRole: string;
  expiresAt: string;
}) {
  const { t, i18n } = useLingui();
  const inviter = renderEntityName(inviterName);
  const expiry = absoluteTime(expiresAt, i18n.locale, 'longDate') ?? '';
  return (
    <div className="mb-2 text-muted-foreground text-sm wrap-break-word **:data-[slot=entity-name]:text-foreground">
      <p>
        {workspaceRole === 'admin' ? (
          <Trans>{inviter} invited you to join as an admin.</Trans>
        ) : workspaceRole === 'member' ? (
          <Trans>{inviter} invited you to join as a member.</Trans>
        ) : (
          <Trans>{inviter} invited you to join.</Trans>
        )}
      </p>
      <p>{t`This invitation expires on ${expiry}.`}</p>
    </div>
  );
}

export function JoinWorkspaceForm({
  workspaceName,
  joining,
  disabled,
  fields,
  notices,
  secondaryAction,
  submitTestId,
  onSubmit,
}: {
  workspaceName: string;
  joining: boolean;
  disabled: boolean;
  fields: ReactNode;
  notices: ReactNode;
  secondaryAction?: ReactNode;
  submitTestId: string;
  onSubmit: () => void;
}) {
  const { t } = useLingui();
  const workspace = escapeNameForDisplay(workspaceName);
  return (
    <form
      className="flex flex-col gap-6"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) onSubmit();
      }}
    >
      {fields === null ? null : <div className="flex flex-col gap-4">{fields}</div>}
      {notices}
      <div role="status" aria-live="polite" className="sr-only">
        {joining ? t`Joining ${{ workspace }}…` : null}
      </div>
      <div className="flex flex-col-reverse gap-3 *:h-11 sm:grid sm:auto-cols-fr sm:grid-flow-col">
        {secondaryAction}
        <Button
          type="submit"
          aria-disabled={disabled}
          aria-busy={joining}
          className="min-w-0 aria-disabled:pointer-events-none aria-disabled:opacity-50"
          data-testid={submitTestId}
        >
          {joining ? (
            <>
              <Spinner data-icon="inline-start" />
              <span>
                <Trans>Joining</Trans>
              </span>
            </>
          ) : (
            <span className="min-w-0 truncate">{t`Join ${{ workspace }}`}</span>
          )}
        </Button>
      </div>
    </form>
  );
}
