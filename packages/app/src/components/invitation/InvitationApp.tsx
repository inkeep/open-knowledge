import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, useEffect, useEffectEvent, useReducer, useRef, useState } from 'react';
import { DeletedAccountGate } from '@/cloud-web/DeletedAccountScreen';
import { showSignedInAccount } from '@/cloud-web/shell-data';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import { useSignOut } from '@/components/launcher/use-sign-out';
import { InvitationDetails, JoinWorkspaceForm } from '@/components/setup/JoinWorkspaceForm';
import { NewsletterField, PersonNameField } from '@/components/setup/PersonFields';
import { SetupShell } from '@/components/setup/SetupShell';
import {
  type PersonNameProblem,
  personNameProblem,
  subscribeBeforeLeavingSetup,
  suggestPersonName,
} from '@/components/setup/setup-workspace';
import { useSavePersonName } from '@/components/setup/use-save-person-name';
import { useSubscribedToMarketing } from '@/components/setup/use-subscribed-to-marketing';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { welcomeHref } from '@/components/welcome/welcome';
import { invitationHoldUpMessage } from '@/lib/invitation-hold-up';
import { messageContent, namedMessage, type ProseMessage } from '@/lib/named-message';
import { connectPublicApi } from '@/lib/public-api-client';
import { useThemeColorTransitions } from '@/lib/theme-color-transitions';
import {
  readCachedLanguagePreference,
  useApplyConfigLanguage,
} from '@/lib/use-apply-config-language';
import { cn } from '@/lib/utils';
import { workspaceArrivalPath } from '@/lib/workspace-arrival';
import {
  INITIAL_INVITATION_CARD,
  type ShownInvitationActionFailure,
  transitionInvitationCard,
} from './invitation-card-state';
import {
  type InvitationAccount,
  type InvitationActionResult,
  type InvitationAnswers,
  type InvitationEnding,
  type InvitationPreview,
  type InvitationRefusalAdvice,
  type InvitationView,
  type InvitationViewer,
  invitationAnswers,
  loadInvitation,
} from './invitation-data';
import { FailureAlert, InvitationLoading, MessageScreen, SignedInAs } from './invitation-screen';

export interface InvitationNavigation {
  assign(href: string): void;
}

const browserNavigation: InvitationNavigation = {
  assign: (href) => window.location.assign(href),
};

const connectBrowserApi = () => connectPublicApi({ validation: 'except-outputs' });

export function InvitationApp({
  invitationId,
  connect = connectBrowserApi,
  navigation = browserNavigation,
}: {
  invitationId: string;
  connect?: () => Promise<PublicApiClient | undefined>;
  navigation?: InvitationNavigation;
}) {
  const [attempt, setAttempt] = useState(0);
  const [reload, setReload] = useState<InvitationReload | null>(null);
  const [deleted, setDeleted] = useState(false);
  const screen = (
    <InvitationScreen
      key={attempt}
      invitationId={invitationId}
      connect={connect}
      navigation={navigation}
      reload={reload}
      onReload={(next) => {
        setReload(next);
        setAttempt((value) => value + 1);
      }}
      onDeleted={(account) => {
        showSignedInAccount(account);
        setDeleted(true);
      }}
    />
  );
  return deleted ? <DeletedAccountGate>{screen}</DeletedAccountGate> : screen;
}

type PendingView = Extract<InvitationView, { kind: 'pending' }>;
type DeletedAccountView = Extract<InvitationView, { kind: 'deactivated' }>;
type InvitationScreenState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'pending'; readonly api: PublicApiClient; readonly view: PendingView }
  | {
      readonly kind: 'other';
      readonly view: Exclude<InvitationView, PendingView | DeletedAccountView>;
    };

export interface InvitationReload {
  readonly advice: InvitationRefusalAdvice | null;
}

function InvitationScreen({
  invitationId,
  connect,
  navigation,
  reload,
  onReload,
  onDeleted,
}: {
  invitationId: string;
  connect: () => Promise<PublicApiClient | undefined>;
  navigation: InvitationNavigation;
  reload: InvitationReload | null;
  onReload: (reload: InvitationReload | null) => void;
  onDeleted: (account: DeletedAccountView['account']) => void;
}) {
  const [screen, setScreen] = useState<InvitationScreenState>({ kind: 'loading' });
  const showDeletedAccount = useEffectEvent(onDeleted);

  useThemeColorTransitions(true);
  useApplyConfigLanguage({ preference: readCachedLanguagePreference(), userConfigSynced: true });

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const api = await connect().catch((error: unknown) => {
        console.warn('[invitation] client setup failed', error);
        return undefined;
      });
      if (controller.signal.aborted) return;
      if (api === undefined) {
        setScreen({ kind: 'other', view: { kind: 'unavailable' } });
        return;
      }
      const view = await loadInvitation(api, invitationId, { signal: controller.signal }).catch(
        (error: unknown): InvitationView => {
          if (!controller.signal.aborted) console.warn('[invitation] load failed', error);
          return { kind: 'unavailable' };
        },
      );
      if (controller.signal.aborted) return;
      if (view.kind === 'deactivated') {
        showDeletedAccount(view.account);
        return;
      }
      setScreen(view.kind === 'pending' ? { kind: 'pending', api, view } : { kind: 'other', view });
    })();
    return () => controller.abort();
  }, [connect, invitationId]);

  if (screen.kind === 'pending')
    return (
      <PendingInvitation
        api={screen.api}
        answers={invitationAnswers(screen.api, invitationId)}
        view={screen.view}
        navigation={navigation}
        reload={reload}
        onReload={onReload}
      />
    );
  if (screen.kind === 'loading') return <InvitationLoading />;
  return (
    <InvitationMessage
      view={screen.view}
      invitationId={invitationId}
      navigation={navigation}
      reload={reload}
      onReload={onReload}
    />
  );
}

function useWorkspaceName(preview: InvitationPreview) {
  const { t } = useLingui();
  return preview.workspaceName === null
    ? t`an OpenKnowledge workspace`
    : renderEntityName(preview.workspaceName);
}

function GoHome({ variant = 'default' }: { variant?: 'default' | 'outline-mono' }) {
  return (
    <a
      className={cn(
        buttonVariants({ variant }),
        variant === 'outline-mono' && 'bg-transparent dark:bg-transparent',
      )}
      href="/"
      data-testid="invitation-go-home"
    >
      <Trans>Go to Home</Trans>
    </a>
  );
}

function assertNeverInvitationView(view: never): never {
  throw new Error(`Unhandled invitation view: ${JSON.stringify(view)}`);
}

function InvitationMessage({
  view,
  invitationId,
  navigation,
  reload,
  onReload,
}: {
  view: Exclude<InvitationView, PendingView | DeletedAccountView>;
  invitationId: string;
  navigation: InvitationNavigation;
  reload: InvitationReload | null;
  onReload: (reload: InvitationReload | null) => void;
}) {
  const { t } = useLingui();
  switch (view.kind) {
    case 'already-joined': {
      const workspace = renderEntityName(view.workspaceName);
      const workspaceLabel = escapeNameForDisplay(view.workspaceName);
      return (
        <MessageScreen
          testId="invitation-already-joined"
          focus={reload !== null}
          title={<Trans>You're already in {workspace}</Trans>}
          description={<p>{t`This invite was used.`}</p>}
          actions={
            <a
              className={buttonVariants({ className: 'min-w-0' })}
              href={workspaceArrivalPath(view.workspaceId, 'invited')}
            >
              <span className="min-w-0 truncate">{t`Open ${{ workspace: workspaceLabel }}`}</span>
            </a>
          }
        />
      );
    }
    case 'unsupported':
      return (
        <MessageScreen
          testId="invitation-unsupported"
          focus={reload !== null}
          title={t`We could not load this invitation`}
          description={
            <p>{t`This version of OpenKnowledge can't open this invitation. Reload the page to get the latest version.`}</p>
          }
          actions={<GoHome />}
        />
      );
    case 'not-found':
      return (
        <MessageScreen
          testId="invitation-not-found"
          focus={reload !== null}
          title={t`We could not find this invitation`}
          description={
            <p>{t`Check that you opened the complete link from the invitation email. If it still does not open, ask the person who invited you to send a new one.`}</p>
          }
          actions={<GoHome />}
        />
      );
    case 'unavailable':
      return (
        <MessageScreen
          testId="invitation-unavailable"
          focus={reload !== null}
          title={t`We could not load this invitation`}
          description={
            <p>{t`OpenKnowledge could not be reached. Check your connection and try again.`}</p>
          }
          actions={
            <Button onClick={() => onReload(null)} data-testid="invitation-retry">
              <Trans>Try again</Trans>
            </Button>
          }
        />
      );
    case 'ended':
      return (
        <EndedInvitation
          ending={view.ending}
          viewer={view.viewer}
          preview={view.preview}
          focus={reload !== null}
        />
      );
    case 'signed-out':
      return (
        <SignedOutInvitation
          preview={view.preview}
          invitationId={invitationId}
          focus={reload !== null}
        />
      );
    case 'wrong-account':
      return (
        <WrongAccount
          focus={reload !== null}
          preview={view.preview}
          account={view.account}
          invitationId={invitationId}
          navigation={navigation}
        />
      );
    default:
      return assertNeverInvitationView(view);
  }
}

function EndedInvitation({
  ending,
  viewer,
  preview,
  focus,
}: {
  ending: InvitationEnding;
  viewer: InvitationViewer;
  preview: InvitationPreview;
  focus: boolean;
}) {
  const { t } = useLingui();
  const inviter = preview.inviterName === null ? null : renderEntityName(preview.inviterName);
  const workspace = useWorkspaceName(preview);
  const reasons: Record<Exclude<InvitationEnding, 'unknown' | 'expired'>, ReactNode> = {
    canceled: <Trans>This invitation to {workspace} was canceled.</Trans>,
    declined:
      viewer === 'invitee' ? (
        <Trans>You declined this invitation to {workspace}.</Trans>
      ) : (
        <Trans>This invitation to {workspace} was declined.</Trans>
      ),
    used: <Trans>This invitation to {workspace} was already used.</Trans>,
    removed: (
      <Trans>
        This invitation to {workspace} was already used, and you are no longer a member.
      </Trans>
    ),
  };
  const titles: Record<InvitationEnding, string> = {
    expired: t`This invite has expired`,
    canceled: t`This invitation was canceled`,
    declined:
      viewer === 'invitee' ? t`You declined this invitation` : t`This invitation was declined`,
    used: t`This invitation is no longer valid`,
    removed: t`This invitation is no longer valid`,
    unknown: t`This invitation is no longer valid`,
  };
  return (
    <MessageScreen
      testId={`invitation-ended-${ending}`}
      title={titles[ending]}
      description={
        <p>
          {ending === 'unknown' || ending === 'expired' ? null : <span>{reasons[ending]} </span>}
          <span>
            {inviter === null ? (
              <Trans>Ask the person who sent this invitation for a new one.</Trans>
            ) : ending === 'expired' ? (
              <Trans>
                Ask {inviter} to invite you to {workspace} again.
              </Trans>
            ) : (
              <Trans>Ask {inviter} for a new invitation.</Trans>
            )}
          </span>
        </p>
      }
      actions={<GoHome />}
      focus={focus}
    />
  );
}

function invitationSignInHref(invitationId: string, preview: InvitationPreview): string {
  return welcomeHref({
    invitation: invitationId,
    mode: preview.status === 'accepted' ? 'login' : null,
  });
}

function SignedOutInvitation({
  preview,
  invitationId,
  focus,
}: {
  preview: InvitationPreview;
  invitationId: string;
  focus: boolean;
}) {
  const inviter = preview.inviterName === null ? null : renderEntityName(preview.inviterName);
  const workspace = useWorkspaceName(preview);
  const email = <span className="font-medium text-foreground">{preview.email}</span>;
  const accepted = preview.status === 'accepted';
  return (
    <MessageScreen
      testId="invitation-signed-out"
      focus={focus}
      title={
        accepted ? <Trans>Open {workspace}</Trans> : <Trans>Sign in or create an account</Trans>
      }
      description={
        accepted ? (
          <p>
            <Trans>
              This invitation to {email} was already accepted. Sign in with that email address to
              open {workspace}.
            </Trans>
          </p>
        ) : (
          <>
            <p>
              {inviter === null ? (
                <Trans>You were invited to join {workspace}.</Trans>
              ) : (
                <Trans>
                  {inviter} invited you to join {workspace}.
                </Trans>
              )}
            </p>
            <p>
              <Trans>Use {email} to accept.</Trans>
            </p>
          </>
        )
      }
      actions={
        <a
          className={buttonVariants()}
          href={invitationSignInHref(invitationId, preview)}
          data-testid="invitation-sign-in"
        >
          <Trans>Sign in to continue</Trans>
        </a>
      }
    />
  );
}

function WrongAccount({
  preview,
  account,
  invitationId,
  navigation,
  focus,
}: {
  preview: InvitationPreview;
  account: InvitationAccount;
  invitationId: string;
  navigation: InvitationNavigation;
  focus: boolean;
}) {
  const {
    busy: switching,
    failed,
    signOut: switchAccount,
  } = useSignOut(() => navigation.assign(invitationSignInHref(invitationId, preview)));
  const invitedEmail = <span className="font-medium text-foreground">{preview.email}</span>;
  const inviter = preview.inviterName === null ? null : renderEntityName(preview.inviterName);
  const workspace = useWorkspaceName(preview);
  return (
    <MessageScreen
      testId="invitation-wrong-account"
      focus={focus}
      accountMenu={<SignedInAs email={account.email} />}
      title={<Trans>This invite is for {invitedEmail}</Trans>}
      description={
        <p>
          {preview.status === 'accepted' ? (
            <Trans>
              This invitation to {invitedEmail} was already accepted. Switch to that account to open{' '}
              {workspace}.
            </Trans>
          ) : inviter === null ? (
            <Trans>
              {invitedEmail} was invited to join {workspace}. Switch to that account to accept it.
            </Trans>
          ) : (
            <Trans>
              {inviter} invited {invitedEmail} to join {workspace}. Switch to that account to accept
              it.
            </Trans>
          )}
        </p>
      }
      actions={
        <>
          <GoHome variant="outline-mono" />
          <Button
            onClick={() => void switchAccount()}
            disabled={switching}
            data-testid="invitation-switch-account"
          >
            {switching ? <Spinner data-icon="inline-start" /> : null}
            <span>
              <Trans>Switch account</Trans>
            </span>
          </Button>
        </>
      }
    >
      {failed ? (
        <FailureAlert testId="invitation-sign-out-failed">
          <Trans>Sign-out did not finish. Try again.</Trans>
        </FailureAlert>
      ) : null}
    </MessageScreen>
  );
}

const ACTION_FAILURE_TEST_IDS: Record<ShownInvitationActionFailure['reason'], string> = {
  'seat-payment-failed': 'invitation-seat-payment-failed',
  'seat-billing-blocked': 'invitation-seat-billing-blocked',
  'seat-billing-unavailable': 'invitation-seat-billing-unavailable',
  busy: 'invitation-busy',
  'administrator-required': 'invitation-administrator-required',
  'workspace-read-only': 'invitation-workspace-read-only',
  'brain-access-blocked': 'invitation-brain-access-blocked',
  'brain-setting-up': 'invitation-brain-setting-up',
  'membership-limit': 'invitation-membership-limit',
  unknown: 'invitation-unconfirmed',
  unavailable: 'invitation-action-unavailable',
};

function useActionFailureText(
  failure: ShownInvitationActionFailure | null,
  workspace: string,
): ProseMessage | null {
  const { t } = useLingui();
  switch (failure?.reason) {
    case 'seat-payment-failed':
      return t`This workspace's payment didn't go through. We've let the owners know. Try again later.`;
    case 'seat-billing-blocked':
      return t`This workspace's billing needs attention, so you can't join yet. Ask a workspace owner to contact support at support@inkeep.com; trying again won't help.`;
    case 'seat-billing-unavailable':
      return namedMessage(
        msg({ message: 'We could not add you to {workspace} right now. Try again in a moment.' }),
        { workspace },
      );
    case 'busy':
    case 'administrator-required':
    case 'workspace-read-only':
    case 'brain-access-blocked':
    case 'brain-setting-up':
      return invitationHoldUpMessage(failure.reason, workspace);
    case 'membership-limit':
      return t`You've reached the workspace membership limit.`;
    case 'unknown':
      return t`We could not confirm your answer. It may have been saved. Reload the page to check before trying again.`;
    case 'unavailable':
      return t`Your answer was not saved. Try again in a moment.`;
    case undefined:
      return null;
  }
}

function useRefusalText(
  refusal: InvitationRefusalAdvice | null,
  inviter: string,
): ProseMessage | null {
  const { t } = useLingui();
  switch (refusal) {
    case 'new-invitation':
      return namedMessage(
        msg({
          message:
            'This invitation cannot be accepted right now. Ask {inviter} for a new invitation.',
        }),
        { inviter },
      );
    case 'contact-support':
      return t`This invitation cannot be accepted right now. If this keeps happening, contact support at support@inkeep.com.`;
    case null:
      return null;
  }
}

export function PendingInvitation({
  api,
  answers,
  view,
  navigation,
  reload,
  onReload,
  embedded = false,
}: {
  api: PublicApiClient;
  answers: InvitationAnswers;
  view: Extract<InvitationView, { kind: 'pending' }>;
  navigation: InvitationNavigation;
  reload: InvitationReload | null;
  onReload: (reload: InvitationReload | null) => void;
  embedded?: boolean;
}) {
  const [card, dispatch] = useReducer(transitionInvitationCard, INITIAL_INVITATION_CARD);
  const declineButton = useRef<HTMLButtonElement>(null);
  const failureAlert = useRef<HTMLDivElement>(null);
  const accepting = card.kind === 'accepting';
  const declining = card.kind === 'declining';
  const answering = accepting || declining;
  const failure = card.kind === 'ready' || card.kind === 'confirming-decline' ? card.failure : null;
  const { detail, account, person } = view;
  const asksAboutPerson = person !== null;
  const nameInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(() =>
    person === null ? '' : suggestPersonName({ name: person.name, email: account.email }),
  );
  const [nameProblem, setNameProblem] = useState<PersonNameProblem | null>(null);
  const [newsletter, setNewsletter] = useState(false);
  const saveName = useSavePersonName(api, person === null ? null : person.name);
  const offersNewsletter = !useSubscribedToMarketing(api, asksAboutPerson) && asksAboutPerson;
  const inviter = renderEntityName(detail.invitedBy.name);
  const workspace = renderEntityName(detail.workspaceName);
  const failureText = useActionFailureText(failure, detail.workspaceName);
  const refusalText = useRefusalText(reload?.advice ?? null, detail.invitedBy.name);
  useFailureToast(embedded ? null : (failureText ?? refusalText));
  const answered = useRef(false);
  const readAgainAfterReturn = useEffectEvent(() => onReload({ advice: null }));
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && answered.current) readAgainAfterReturn();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  const settle = (result: InvitationActionResult) => {
    if (result.ok) {
      answered.current = true;
      navigation.assign(result.href);
      return;
    }
    if (result.reason === 'refused') {
      dispatch({ kind: 'answer-refused' });
      onReload({ advice: result.advice });
      return;
    }
    if (result.reason === 'signed-out') {
      dispatch({ kind: 'answer-refused' });
      onReload({ advice: null });
      return;
    }
    dispatch({ kind: 'action-failed', failure: result });
  };

  const accept = async () => {
    if (card.kind !== 'ready') return;
    if (person !== null) {
      const problem = personNameProblem(name);
      setNameProblem(problem);
      if (problem !== null) {
        nameInput.current?.focus();
        return;
      }
    }
    dispatch({ kind: 'accept-started' });
    if (person !== null && (await saveName(name.trim())) === 'signed-out') {
      settle({ ok: false, reason: 'signed-out' });
      return;
    }
    const result = await answers.accept();
    if (result.ok && newsletter && offersNewsletter)
      await subscribeBeforeLeavingSetup(api, account.email);
    settle(result);
  };

  const decline = async () => {
    if (card.kind !== 'confirming-decline') return;
    dispatch({ kind: 'decline-started' });
    settle(await answers.decline());
  };

  return (
    <SetupShell
      embedded={embedded}
      testId="invitation-pending"
      title={<Trans>Join {workspace}</Trans>}
      focusTitle={reload !== null}
      description={
        <InvitationDetails
          inviterName={detail.invitedBy.name}
          workspaceRole={detail.workspaceRole}
          expiresAt={detail.expiresAt}
        />
      }
      accountMenu={<SignedInAs email={account.email} />}
    >
      <JoinWorkspaceForm
        workspaceName={detail.workspaceName}
        joining={accepting}
        disabled={answering}
        submitTestId="invitation-accept"
        onSubmit={() => void accept()}
        fields={
          person === null ? null : (
            <>
              <PersonNameField
                name={name}
                problem={nameProblem}
                readOnly={answering}
                inputRef={nameInput}
                onNameChange={(next) => {
                  setName(next);
                  if (nameProblem !== null) setNameProblem(personNameProblem(next));
                }}
              />
              {offersNewsletter ? (
                <NewsletterField
                  checked={newsletter}
                  disabled={answering}
                  onCheckedChange={setNewsletter}
                />
              ) : null}
            </>
          )
        }
        notices={
          <>
            {detail.member ? (
              <p className="text-sm" data-testid="invitation-already-member">
                <Trans>You are already a member of {workspace}.</Trans>
              </p>
            ) : null}
            {refusalText === null ? null : (
              <Alert variant="destructive" data-testid="invitation-refused">
                <AlertDescription>{messageContent(refusalText)}</AlertDescription>
              </Alert>
            )}
            {failure === null || failureText === null ? null : (
              <FailureAlert
                testId={ACTION_FAILURE_TEST_IDS[failure.reason]}
                alertRef={failureAlert}
              >
                {messageContent(failureText)}
              </FailureAlert>
            )}
          </>
        }
        secondaryAction={
          <Button
            ref={declineButton}
            type="button"
            variant="outline-mono"
            className="bg-transparent dark:bg-transparent"
            onClick={() => dispatch({ kind: 'decline-opened' })}
            disabled={answering}
            data-testid="invitation-decline"
          >
            <Trans>Decline</Trans>
          </Button>
        }
      />
      <AlertDialog
        open={card.kind === 'confirming-decline' || declining}
        onOpenChange={(open) => dispatch({ kind: open ? 'decline-opened' : 'decline-dismissed' })}
      >
        <AlertDialogContent
          finalFocus={() =>
            card.kind === 'ready' && card.dialogReturnFocus === 'failure'
              ? failureAlert.current
              : declineButton.current
          }
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="min-w-0 wrap-break-word">
              <Trans>Decline the invitation to {workspace}?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription className="min-w-0 wrap-break-word">
              <Trans>
                This link will stop working. To join later, you need a new invitation from {inviter}
                , unless {workspace} lets people from your company join.
              </Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={declining}>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={declining}
              onClick={() => void decline()}
              data-testid="invitation-confirm-decline"
            >
              {declining ? <Spinner data-icon="inline-start" /> : null}
              <span>
                <Trans>Decline</Trans>
              </span>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SetupShell>
  );
}
