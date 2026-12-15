import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useEffectEvent, useState } from 'react';
import { DeletedAccountGate } from '@/cloud-web/DeletedAccountScreen';
import { type SignedInAccount, showSignedInAccount } from '@/cloud-web/shell-data';
import { renderEntityName } from '@/components/entity-name';
import { useSignOut } from '@/components/launcher/use-sign-out';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { welcomeHref } from '@/components/welcome/welcome';
import { connectPublicApi } from '@/lib/public-api-client';
import { REASON_COPY } from '@/lib/reason-copy';
import { useThemeColorTransitions } from '@/lib/theme-color-transitions';
import {
  readCachedLanguagePreference,
  useApplyConfigLanguage,
} from '@/lib/use-apply-config-language';
import { cn } from '@/lib/utils';
import {
  type FileInvitationLink,
  type FileInvitationPreview,
  type FileInvitationView,
  fileInvitationHref,
  loadFileInvitation,
} from './file-invitation-data';
import type { InvitationNavigation as WorkspaceInvitationNavigation } from './InvitationApp';
import { FailureAlert, InvitationLoading, MessageScreen, SignedInAs } from './invitation-screen';

export interface InvitationNavigation extends WorkspaceInvitationNavigation {
  replace(href: string): void;
}

const browserNavigation: InvitationNavigation = {
  assign: (href) => window.location.assign(href),
  replace: (href) => window.location.replace(href),
};

const connectBrowserApi = () => connectPublicApi({ validation: 'except-outputs' });

export function FileInvitationApp({
  link,
  connect = connectBrowserApi,
  navigation = browserNavigation,
}: {
  link: FileInvitationLink;
  connect?: () => Promise<PublicApiClient | undefined>;
  navigation?: InvitationNavigation;
}) {
  const [attempt, setAttempt] = useState(0);
  const [deleted, setDeleted] = useState(false);
  const screen = (
    <FileInvitationScreen
      key={attempt}
      link={link}
      connect={connect}
      navigation={navigation}
      focus={attempt > 0}
      onRetry={() => setAttempt((value) => value + 1)}
      onDeleted={(account) => {
        showSignedInAccount(account);
        setDeleted(true);
      }}
    />
  );
  return deleted ? <DeletedAccountGate>{screen}</DeletedAccountGate> : screen;
}

type ShownFileInvitationView = Exclude<FileInvitationView, { kind: 'deactivated' }>;

function FileInvitationScreen({
  link,
  connect,
  navigation,
  focus,
  onRetry,
  onDeleted,
}: {
  link: FileInvitationLink;
  connect: () => Promise<PublicApiClient | undefined>;
  navigation: InvitationNavigation;
  focus: boolean;
  onRetry: () => void;
  onDeleted: (account: SignedInAccount) => void;
}) {
  const [view, setView] = useState<ShownFileInvitationView | null>(null);
  const showDeletedAccount = useEffectEvent(onDeleted);

  useThemeColorTransitions(true);
  useApplyConfigLanguage({ preference: readCachedLanguagePreference(), userConfigSynced: true });

  const { invitationId, token } = link;
  useEffect(() => {
    const controller = new AbortController();
    const current = { invitationId, token };
    void (async () => {
      const api = await connect().catch((error: unknown) => {
        console.warn('[file-invitation] client setup failed', error);
        return undefined;
      });
      if (controller.signal.aborted) return;
      const next: FileInvitationView =
        api === undefined
          ? { kind: 'unavailable' }
          : await loadFileInvitation(api, current, { signal: controller.signal }).catch(
              (error: unknown): FileInvitationView => {
                if (!controller.signal.aborted)
                  console.warn('[file-invitation] load failed', error);
                return { kind: 'unavailable' };
              },
            );
      if (controller.signal.aborted) return;
      if (next.kind === 'deactivated') {
        showDeletedAccount(next.account);
        return;
      }
      if (next.kind === 'open') navigation.replace(next.href);
      setView(next);
    })();
    return () => controller.abort();
  }, [connect, invitationId, token, navigation]);

  if (view === null || view.kind === 'open') {
    return <InvitationLoading testId="file-invitation-loading" />;
  }
  return (
    <FileInvitationMessage
      view={view}
      link={link}
      navigation={navigation}
      focus={focus}
      onRetry={onRetry}
    />
  );
}

function useNames(preview: FileInvitationPreview) {
  const { t } = useLingui();
  return {
    inviter: preview.inviterName === null ? t`Someone` : renderEntityName(preview.inviterName),
    documentTitle:
      preview.documentTitle === null ? t`a file` : renderEntityName(preview.documentTitle),
  };
}

function signInHref(link: FileInvitationLink, preview: FileInvitationPreview): string {
  return welcomeHref({
    next: fileInvitationHref(link),
    email: preview.email,
    mode: preview.status === 'accepted' ? 'login' : null,
  });
}

function assertNeverFileInvitationView(view: never): never {
  throw new Error(`Unhandled file invitation view: ${JSON.stringify(view)}`);
}

function FileInvitationMessage({
  view,
  link,
  navigation,
  focus,
  onRetry,
}: {
  view: Exclude<ShownFileInvitationView, { kind: 'open' }>;
  link: FileInvitationLink;
  navigation: InvitationNavigation;
  focus: boolean;
  onRetry: () => void;
}) {
  const { t } = useLingui();
  switch (view.kind) {
    case 'unsupported':
      return (
        <MessageScreen
          testId="file-invitation-unsupported"
          focus={focus}
          title={t`We could not load this invitation`}
          description={
            <p>{t`This version of OpenKnowledge can't open this invitation. Reload the page to get the latest version.`}</p>
          }
        />
      );
    case 'not-found':
      return (
        <MessageScreen
          testId="file-invitation-not-found"
          focus={focus}
          title={t`We could not find this invitation`}
          description={
            <p>{t`Check that you opened the complete link from the invitation email. If it still does not open, ask the person who invited you to send a new one.`}</p>
          }
        />
      );
    case 'unavailable':
    case 'workspace-read-only':
      return (
        <MessageScreen
          testId={`file-invitation-${view.kind}`}
          focus={focus}
          title={
            view.kind === 'workspace-read-only'
              ? t`This invitation is still pending`
              : t`We could not load this invitation`
          }
          description={
            <p>
              {view.kind === 'workspace-read-only'
                ? t(REASON_COPY.workspace_read_only())
                : t`OpenKnowledge could not be reached. Check your connection and try again.`}
            </p>
          }
          actions={
            <Button onClick={onRetry} data-testid="file-invitation-retry">
              <Trans>Try again</Trans>
            </Button>
          }
        />
      );
    case 'ended':
      return <EndedFileInvitation preview={view.preview} focus={focus} />;
    case 'signed-out':
      return <SignedOutFileInvitation preview={view.preview} link={link} focus={focus} />;
    case 'wrong-account':
      return (
        <WrongFileInvitationAccount
          preview={view.preview}
          accountEmail={view.accountEmail}
          link={link}
          navigation={navigation}
          focus={focus}
        />
      );
    default:
      return assertNeverFileInvitationView(view);
  }
}

function EndedFileInvitation({
  preview,
  focus,
}: {
  preview: FileInvitationPreview;
  focus: boolean;
}) {
  const { t } = useLingui();
  const inviter = preview.inviterName === null ? null : renderEntityName(preview.inviterName);
  return (
    <MessageScreen
      testId={`file-invitation-ended-${preview.status === 'expired' ? 'expired' : 'invalid'}`}
      focus={focus}
      title={
        preview.status === 'expired'
          ? t`This invitation has expired`
          : t`This invitation is no longer valid`
      }
      description={
        <p>
          {inviter === null ? (
            <Trans>Ask the person who sent this invitation for a new one.</Trans>
          ) : (
            <Trans>Ask {inviter} for a new invitation.</Trans>
          )}
        </p>
      }
    />
  );
}

function SignedOutFileInvitation({
  preview,
  link,
  focus,
}: {
  preview: FileInvitationPreview;
  link: FileInvitationLink;
  focus: boolean;
}) {
  const { inviter, documentTitle } = useNames(preview);
  const email = <span className="font-medium text-foreground">{preview.email}</span>;
  return (
    <MessageScreen
      testId="file-invitation-signed-out"
      focus={focus}
      title={
        <Trans>
          {inviter} shared {documentTitle} with you
        </Trans>
      }
      description={
        <p>
          <Trans>Use {email} to open it.</Trans>
        </p>
      }
      actions={
        <a
          href={signInHref(link, preview)}
          data-testid="file-invitation-sign-in"
          className={cn(buttonVariants())}
        >
          <Trans>Sign in to continue</Trans>
        </a>
      }
    />
  );
}

function WrongFileInvitationAccount({
  preview,
  accountEmail,
  link,
  navigation,
  focus,
}: {
  preview: FileInvitationPreview;
  accountEmail: string;
  link: FileInvitationLink;
  navigation: InvitationNavigation;
  focus: boolean;
}) {
  const { t } = useLingui();
  const { inviter, documentTitle } = useNames(preview);
  const email = <span className="font-medium text-foreground">{preview.email}</span>;
  const {
    busy: switching,
    failed,
    signOut: switchAccount,
  } = useSignOut(() => navigation.assign(signInHref(link, preview)));
  return (
    <MessageScreen
      testId="file-invitation-wrong-account"
      focus={focus}
      title={t`This invitation is for a different email`}
      accountMenu={<SignedInAs email={accountEmail} />}
      description={
        <p>
          <Trans>
            {inviter} shared {documentTitle} with {email}. Switch to that account to open it.
          </Trans>
        </p>
      }
      actions={
        <Button
          onClick={() => void switchAccount()}
          disabled={switching}
          data-testid="file-invitation-switch-account"
        >
          {switching ? <Spinner data-icon="inline-start" /> : null}
          <span>
            <Trans>Switch account</Trans>
          </span>
        </Button>
      }
    >
      {failed ? (
        <FailureAlert testId="file-invitation-sign-out-failed">
          <Trans>Sign-out did not finish. Try again.</Trans>
        </FailureAlert>
      ) : null}
    </MessageScreen>
  );
}
