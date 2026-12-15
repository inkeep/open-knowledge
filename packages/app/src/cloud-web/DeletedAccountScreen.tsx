import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { type ReactNode, useEffect, useEffectEvent, useState } from 'react';
import { renderEntityNameList } from '@/components/entity-name';
import { SetupShell } from '@/components/setup/SetupShell';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { queryClient } from '@/lib/data/query-client';
import { renderOnLocaleChange } from '@/lib/render-localized-message';
import { absoluteTime } from '@/lib/time-display';
import { toast } from '@/lib/toast';
import { type AccountReactivationFailure, reactivateSignedInAccount } from './account-reactivation';
import { ShellCachedLanguage } from './ShellCachedLanguage';
import { ShellDirection } from './ShellDirection';
import { type SignedInAccount, useSignedInAccount } from './shell-data';
import { useShellSignOut } from './use-shell-sign-out';

type ReactivationState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'reactivating' }
  | AccountReactivationFailure;

export function DeletedAccountGate({ children }: { children: ReactNode }) {
  const account = useSignedInAccount().data;
  if (account === undefined || account.deactivatedAt === null) return children;
  return <DeletedAccountScreen account={account} deactivatedAt={account.deactivatedAt} />;
}

function DeletedAccountScreen({
  account,
  deactivatedAt,
}: {
  account: SignedInAccount;
  deactivatedAt: string;
}) {
  const { t, i18n } = useLingui();
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | null;
  const [reactivation, setReactivation] = useState<ReactivationState>({ kind: 'idle' });
  const {
    busy: signingOut,
    requestSignOut,
    dialogs,
    dismissFailure,
  } = useShellSignOut(account.userId, null);
  useEffect(() => {
    toast.clearAccountNotices();
  }, []);
  const leaveScreen = useEffectEvent(dismissFailure);
  useEffect(() => () => leaveScreen(), []);

  const deletedOn = absoluteTime(deactivatedAt, i18n.locale, 'longDate') ?? '';
  const reactivating = reactivation.kind === 'reactivating';
  const busy = reactivating || signingOut;
  const email = (
    <bdi dir="ltr" translate="no" className="font-medium text-foreground wrap-anywhere">
      {account.email}
    </bdi>
  );

  const continueIntoApp = () => {
    void queryClient.invalidateQueries();
    void router?.invalidate();
  };

  const reactivate = async () => {
    if (busy) return;
    setReactivation({ kind: 'reactivating' });
    const outcome = await reactivateSignedInAccount(account);
    switch (outcome.kind) {
      case 'reactivated':
        continueIntoApp();
        if (outcome.leftWorkspaces.length > 0) {
          const names = outcome.leftWorkspaces.map(({ name }) => name);
          toast.show({
            title: <Trans>Your account is active again.</Trans>,
            tone: 'success',
            description: renderOnLocaleChange(({ i18n: active }) => {
              const workspaces = renderEntityNameList(names, active.locale);
              return (
                <Trans>
                  You left {workspaces} when you deleted it. To come back to one, its members invite
                  you again.
                </Trans>
              );
            }),
            lifetime: { kind: 'until-closed' },
          });
        }
        return;
      case 'already-active':
        continueIntoApp();
        toast.show({ title: t`Your account is already active.`, tone: 'success' });
        return;
      default:
        setReactivation(outcome);
    }
  };

  const reactivationProblem = (): string | null => {
    switch (reactivation.kind) {
      case 'idle':
      case 'reactivating':
        return null;
      case 'signed-in-before-deletion':
        return t`This browser signed in before the account was deleted. Sign out, then sign in again to reactivate it.`;
      case 'offline':
        return t`You appear to be offline. Check your connection and try again.`;
      case 'unconfirmed':
        return t`OpenKnowledge did not confirm whether your account was reactivated. Trying again is safe.`;
      case 'failed':
        return t`Your account couldn't be reactivated. Try again.`;
    }
  };
  const problem = reactivationProblem();

  return (
    <ShellDirection>
      <ShellCachedLanguage />
      <SetupShell
        title={t`This account was deleted on ${deletedOn}`}
        focusTitle
        accountMenu={
          <p className="text-muted-foreground text-sm">
            <Trans>Signed in as {email}</Trans>
          </p>
        }
      >
        <p className="text-sm">
          <Trans>Reactivate your account to use it again.</Trans>
        </p>
        {problem === null ? null : (
          <Alert variant="destructive">
            <AlertDescription>{problem}</AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            onClick={() => void reactivate()}
            // oxlint-disable-next-line shadcn/no-restyle -- Reactivate account stays focusable while a request runs, so it dims through aria-disabled. Button has no aria-disabled style yet.
            className="aria-disabled:pointer-events-none aria-disabled:opacity-50 aria-disabled:active:translate-y-0"
            aria-disabled={busy || undefined}
            aria-busy={reactivating}
          >
            {reactivating ? <Spinner data-icon="inline-start" /> : null}
            <span>
              <Trans>Reactivate account</Trans>
            </span>
          </Button>
          <Button
            type="button"
            variant="outline-mono"
            onClick={requestSignOut}
            disabled={busy}
            focusableWhenDisabled
            aria-busy={signingOut}
          >
            {signingOut ? <Spinner data-icon="inline-start" /> : null}
            <span>
              <Trans>Sign out</Trans>
            </span>
          </Button>
        </div>
      </SetupShell>
      {dialogs}
    </ShellDirection>
  );
}
