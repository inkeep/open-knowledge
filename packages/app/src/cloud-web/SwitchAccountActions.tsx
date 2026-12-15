import { Trans } from '@lingui/react/macro';
import { useRouteContext, useRouterState } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { beginCommentDraftSignOut } from '@/comments/comment-draft-lifecycle';
import { purgeSignedOutCommentDrafts } from '@/comments/comment-draft-sign-out';
import { useSignOut } from '@/components/launcher/use-sign-out';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { welcomeHref } from '@/components/welcome/welcome';
import { GoToHome } from './ShellUnavailablePage';
import { useSignedInAccount } from './shell-data';
import { useShellSignOut } from './use-shell-sign-out';

export function SwitchAccountActions({ workspaceAlias }: { workspaceAlias: string | null }) {
  const account = useSignedInAccount();
  const desktopWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind !== undefined,
  });
  const home = <GoToHome workspaceAlias={workspaceAlias} homeFallback="setup" />;
  if (account.data === undefined)
    return <div className="flex flex-wrap justify-center gap-2">{home}</div>;
  const Offer = desktopWindow ? SignOutOffer : SwitchAccountOffer;
  return <Offer accountId={account.data.userId} email={account.data.email} home={home} />;
}

interface OfferProps {
  readonly accountId: string;
  readonly email: string;
  readonly home: ReactNode;
}

function SwitchAccountOffer({ accountId, email, home }: OfferProps) {
  const here = useRouterState({ select: (state) => state.location.href });
  const {
    busy: switching,
    failed,
    signOut: switchAccount,
  } = useSignOut(async () => {
    beginCommentDraftSignOut();
    await purgeSignedOutCommentDrafts(accountId);
    window.location.assign(welcomeHref({ mode: 'login', next: here }, { switchAccount: true }));
  });
  return (
    <AccountOffer
      email={email}
      home={home}
      busy={switching}
      onPress={() => void switchAccount()}
      action={<Trans>Switch account</Trans>}
      after={
        failed ? (
          <p role="alert" className="text-destructive">
            <Trans>Sign-out did not finish. Try again.</Trans>
          </p>
        ) : null
      }
    />
  );
}

function SignOutOffer({ accountId, email, home }: OfferProps) {
  const { busy, requestSignOut, dialogs } = useShellSignOut(accountId, null);
  return (
    <AccountOffer
      email={email}
      home={home}
      busy={busy}
      onPress={requestSignOut}
      action={<Trans>Sign out</Trans>}
      after={dialogs}
    />
  );
}

function AccountOffer({
  email,
  home,
  busy,
  onPress,
  action,
  after,
}: {
  email: string;
  home: ReactNode;
  busy: boolean;
  onPress: () => void;
  action: ReactNode;
  after: ReactNode;
}) {
  return (
    <>
      <p className="text-muted-foreground">
        <Trans>
          You're signed in as{' '}
          <span className="font-medium text-foreground wrap-anywhere">{email}</span>
        </Trans>
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button onClick={onPress} disabled={busy} focusableWhenDisabled aria-busy={busy}>
          {busy ? <Spinner data-icon="inline-start" /> : null}
          {action}
        </Button>
        {home}
      </div>
      {after}
    </>
  );
}
