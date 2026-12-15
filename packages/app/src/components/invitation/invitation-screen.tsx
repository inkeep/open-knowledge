import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, type RefObject, useEffect, useRef } from 'react';
import { SetupShell } from '@/components/setup/SetupShell';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

export function InvitationLoading({
  testId = 'invitation-loading',
  embedded = false,
}: {
  testId?: string;
  embedded?: boolean;
}) {
  const { t } = useLingui();
  return (
    <SetupShell testId={testId} title={t`Opening your invitation`} embedded={embedded}>
      <Spinner className="size-5" />
    </SetupShell>
  );
}

export function FailureAlert({
  testId,
  children,
  alertRef,
}: {
  testId: string;
  children: ReactNode;
  alertRef?: RefObject<HTMLDivElement | null>;
}) {
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    alert.current?.focus();
  }, []);
  return (
    <Alert
      ref={(node) => {
        alert.current = node;
        if (alertRef) alertRef.current = node;
      }}
      tabIndex={-1}
      variant="destructive"
      data-testid={testId}
    >
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

function InvitationText({ children, spaced }: { children: ReactNode; spaced: boolean }) {
  return (
    <div
      className={cn(
        'text-muted-foreground text-sm wrap-break-word **:data-[slot=entity-name]:text-foreground',
        spaced && 'mb-2',
      )}
    >
      {children}
    </div>
  );
}

export function InvitationActions({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col-reverse gap-3 *:h-11 sm:grid sm:auto-cols-fr sm:grid-flow-col">
      {children}
    </div>
  );
}

export function MessageScreen({
  title,
  description,
  accountMenu,
  actions,
  testId,
  focus = false,
  embedded = false,
  children,
}: {
  title: ReactNode;
  description: ReactNode;
  accountMenu?: ReactNode;
  actions?: ReactNode;
  testId: string;
  focus?: boolean;
  embedded?: boolean;
  children?: ReactNode;
}) {
  return (
    <SetupShell
      testId={testId}
      title={title}
      focusTitle={focus}
      embedded={embedded}
      description={
        <InvitationText spaced={accountMenu !== undefined}>{description}</InvitationText>
      }
      accountMenu={accountMenu}
    >
      {children}
      {actions === undefined ? null : <InvitationActions>{actions}</InvitationActions>}
    </SetupShell>
  );
}

export function SignedInAs({ email }: { email: string }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 py-0.5 text-muted-foreground text-sm">
      <span>
        <Trans>Signed in as</Trans>
      </span>
      <span className="font-medium text-foreground wrap-anywhere">{email}</span>
    </p>
  );
}
