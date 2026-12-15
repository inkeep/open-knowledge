import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { WorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeftIcon, ChevronDown, ExternalLink, PlusIcon } from 'lucide-react';
import {
  Activity,
  type ComponentProps,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useShellSignOut } from '@/cloud-web/use-shell-sign-out';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import { useSignOut } from '@/components/launcher/use-sign-out';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { RadioGroup, RadioGroupItem } from '@/components/ui/base-radio-group';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
} from '@/components/ui/field';
import { Spinner } from '@/components/ui/spinner';
import { welcomeHref } from '@/components/welcome/welcome';
import { PlanBadge, TrialLine } from '@/components/workspace-plan/WorkspacePlan';
import { CLOUD_LINKS } from '@/lib/cloud-links';
import {
  fileInvitationsForYouReadOptions,
  invitationsForYouReadOptions,
} from '@/lib/data/settings-reads';
import {
  type JoinRow,
  rowName,
  rowWorkspaceId,
  splitInvitationsForYou,
} from '@/lib/invitations-for-you';
import { useWorkspaceJoinsInFlight } from '@/lib/invitations-for-you-actions';
import type { KindOffer } from '@/lib/plan-offers';
import { connectPublicApi } from '@/lib/public-api-client';
import { subscribeToReturn } from '@/lib/return-refresh';
import { useThemeColorTransitions } from '@/lib/theme-color-transitions';
import { useApplyCachedLanguage } from '@/lib/use-apply-cached-language';
import { workspaceArrivalPath } from '@/lib/workspace-arrival';
import { billingDate } from '@/settings/sections/billing-view';
import { CreateWorkspaceActions, mayCreate } from './CreateWorkspaceActions';
import {
  type CreateFormEvent,
  type CreateFormState,
  hasDetailsStep,
  initialCreateForm,
  transitionCreateForm,
} from './create-form-state';
import { FileInvitationsForYou } from './FileInvitationsForYou';
import { InvitePeopleFields, useInvitePeople } from './InvitePeople';
import { JoinDetailsForm } from './JoinDetailsForm';
import { InvitationDetails } from './JoinWorkspaceForm';
import { JoinWorkspaces } from './JoinWorkspaces';
import { type JoinWorkspacesFailure, joinRow } from './join-row';
import { deriveStartOffer, editsWithoutCard } from './plan-offer-state';
import { noArrival, SetupLoading, SetupShell } from './SetupShell';
import {
  isCreating,
  joiningWorkspaceId,
  SETUP_ACTION_IDLE,
  type SetupActionState,
  transitionSetupAction,
} from './setup-action-state';
import {
  INITIAL_SETUP_PAGE,
  type SignedInSetupAccount,
  transitionSetupPage,
} from './setup-page-state';
import { deriveSetupView, type SetupViewInputs, viewHoldsCreate } from './setup-view-state';
import {
  type CreatedCompanyAccess,
  type CreatedWorkspace,
  loadSetupAccount,
  personNameProblem,
  readSetupJoin,
  readSetupNotice,
  readSetupStart,
  readSetupStep,
  recheckExistingWorkspaces,
  SETUP_PATH,
  type SetupAccountState,
  type SetupNotice,
  type SetupStep,
  type SetupStepNavigation,
  subscribeBeforeLeavingSetup,
  suggestPersonName,
  suggestTeamName,
} from './setup-workspace';
import { useCreateWorkspace } from './use-create-workspace';
import { useSavePersonName } from './use-save-person-name';
import { useSubscribedToMarketing } from './use-subscribed-to-marketing';
import { WorkspaceDetailsForm } from './WorkspaceDetailsForm';

function navigate(href: string): void {
  window.location.assign(href);
}

function signInHref(): string {
  return welcomeHref({ mode: 'login', next: `${SETUP_PATH}${window.location.search}` });
}

function signInAgain(): void {
  navigate(signInHref());
}

function documentStepUrl(step: SetupStep): URL {
  const url = new URL(window.location.href);
  if (step === 'join') url.searchParams.delete('step');
  else url.searchParams.set('step', step);
  return url;
}

function useDocumentSetupStep(): SetupStepNavigation {
  const [step, setStep] = useState(() => readSetupStep(window.location.search));
  useEffect(() => {
    const onHistoryMove = () => setStep(readSetupStep(window.location.search));
    window.addEventListener('popstate', onHistoryMove);
    return () => window.removeEventListener('popstate', onHistoryMove);
  }, []);
  return {
    step,
    go: (next: SetupStep) => {
      window.history.pushState(window.history.state, '', documentStepUrl(next));
      setStep(next);
    },
    replace: (next: SetupStep) => {
      window.history.replaceState(window.history.state, '', documentStepUrl(next));
      setStep(next);
    },
    back: () => window.history.back(),
  };
}

export function LauncherSetupWorkspaceApp() {
  const stepNavigation = useDocumentSetupStep();
  const [requestedJoin] = useState(() => readSetupJoin(window.location.search));
  return <SetupWorkspaceApp stepNavigation={stepNavigation} requestedJoin={requestedJoin} />;
}

export function SetupWorkspaceApp({
  takeArrival = noArrival,
  stepNavigation,
  requestedJoin = null,
  signIn = signInAgain,
  desktopWindow = false,
}: {
  readonly takeArrival?: () => boolean;
  readonly stepNavigation: SetupStepNavigation;
  readonly requestedJoin?: string | null;
  readonly signIn?: () => void;
  readonly desktopWindow?: boolean;
}) {
  const { t } = useLingui();
  const [notice] = useState(() => readSetupNotice(window.location.search));
  const [initialStart] = useState(() => readSetupStart(window.location.search));
  const [page, dispatch] = useReducer(transitionSetupPage, INITIAL_SETUP_PAGE);

  useThemeColorTransitions(true);
  useApplyCachedLanguage();

  const loadingAttempt = page.kind === 'loading' ? page.attempt : null;
  const signInWhenSignedOut = useEffectEvent(signIn);
  useEffect(() => {
    if (loadingAttempt === null) return;
    const controller = new AbortController();
    void (async () => {
      const api = await connectPublicApi({ validation: 'except-outputs' }).catch(
        (error: unknown) => {
          console.warn('[setup] OpenKnowledge Cloud client unavailable', error);
          return undefined;
        },
      );
      if (controller.signal.aborted) return;
      if (api === undefined) {
        dispatch({ kind: 'client-missing' });
        return;
      }
      const account = await loadSetupAccount(api, controller.signal).catch(
        (): SetupAccountState => ({ status: 'unavailable' }),
      );
      if (controller.signal.aborted) return;
      dispatch({ kind: 'account-answered', api, account });
      if (account.status === 'signed-out') signInWhenSignedOut();
    })();
    return () => controller.abort();
  }, [loadingAttempt]);

  const choosingApi = page.kind === 'choosing' ? page.api : null;
  useEffect(() => {
    if (choosingApi === null) return;
    let recheck: AbortController | null = null;
    const unsubscribe = subscribeToReturn(() => {
      recheck?.abort();
      const controller = new AbortController();
      recheck = controller;
      void recheckExistingWorkspaces(choosingApi, controller.signal).then((workspaces) => {
        if (!controller.signal.aborted) dispatch({ kind: 'workspaces-rechecked', workspaces });
      });
    });
    return () => {
      unsubscribe();
      recheck?.abort();
    };
  }, [choosingApi]);

  switch (page.kind) {
    case 'loading':
    case 'signing-in':
      return <SetupLoading />;
    case 'unreachable':
      return (
        <SetupShell takeArrival={takeArrival} title={t`Set up your workspace`}>
          <Alert variant="destructive" data-testid="setup-unavailable">
            <AlertDescription>
              <Trans>
                OpenKnowledge could not be reached. Check your connection and try again.
              </Trans>
            </AlertDescription>
          </Alert>
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="bg-transparent dark:bg-transparent"
              onClick={() => dispatch({ kind: 'retry-chosen' })}
            >
              <Trans>Try again</Trans>
            </Button>
          </div>
        </SetupShell>
      );
    case 'inviting': {
      const { workspace } = page;
      return (
        <SetupShell
          takeArrival={takeArrival}
          title={t`Invite teammates`}
          accountMenu={<AccountMenu account={page.account} desktopWindow={desktopWindow} />}
          focusTitle
        >
          <InviteTeammates
            api={page.api}
            account={page.account}
            workspace={workspace}
            signIn={signIn}
            onDone={() => navigate(workspaceArrivalPath(workspace.id, 'created'))}
          />
        </SetupShell>
      );
    }
    case 'choosing':
      return (
        <SetupSteps
          api={page.api}
          account={page.account}
          notice={notice}
          initialStart={initialStart}
          requestedJoin={requestedJoin}
          navigation={stepNavigation}
          takeArrival={takeArrival}
          signIn={signIn}
          desktopWindow={desktopWindow}
          onTeamCreated={(workspace) => dispatch({ kind: 'team-created', workspace })}
        />
      );
  }
}

function readHasOnlyFailed(read: {
  readonly data: unknown;
  readonly isError: boolean;
  readonly isFetching: boolean;
  readonly errorUpdatedAt: number;
}): boolean {
  return read.data === undefined && (read.isError || (read.isFetching && read.errorUpdatedAt > 0));
}

function SetupSteps({
  api,
  account,
  notice,
  initialStart,
  requestedJoin,
  navigation,
  takeArrival,
  signIn,
  desktopWindow,
  onTeamCreated,
}: {
  api: PublicApiClient;
  account: SignedInSetupAccount;
  notice: SetupNotice | null;
  initialStart: WorkspaceKind;
  requestedJoin: string | null;
  navigation: SetupStepNavigation;
  takeArrival: () => boolean;
  signIn: () => void;
  desktopWindow: boolean;
  onTeamCreated: (workspace: CreatedWorkspace) => void;
}) {
  const { t } = useLingui();
  const pageHeading = useRef<HTMLHeadingElement>(null);
  const focusPageHeading = () => pageHeading.current?.focus();
  const invitations = useQuery({
    ...invitationsForYouReadOptions({ accountApi: api }, { accountId: account.userId }),
    retryOnMount: false,
  });
  const fileInvitations = useQuery({
    ...fileInvitationsForYouReadOptions({ accountApi: api }, { accountId: account.userId }),
    retryOnMount: false,
  });
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [joinFailure, setJoinFailure] = useState<JoinWorkspacesFailure | null>(null);
  const [chosenRow, setChosenRow] = useState<JoinRow | null>(null);
  const [chosenRowFailure, setChosenRowFailure] = useState<JoinWorkspacesFailure | null>(null);
  const [stayOnCreate, setStayOnCreate] = useState(false);
  const [continued, setContinued] = useState(false);
  const [form, dispatchForm] = useReducer(transitionCreateForm, undefined, () => {
    const suggestion = suggestTeamName(account);
    return initialCreateForm({
      start: initialStart,
      asksAboutPerson: account.workspaces !== 'some',
      personName: suggestPersonName(account),
      teamName: suggestion.kind === 'company' ? suggestion.name : t`${suggestion.firstName}'s Team`,
      companyDomain: account.companyDomain,
    });
  });
  const [action, dispatchAction] = useReducer(transitionSetupAction, SETUP_ACTION_IDLE);
  const { asksAboutPerson } = form;
  const subscribedToMarketing = useSubscribedToMarketing(api, asksAboutPerson);
  const saveName = useSavePersonName(api, account.name);
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) dispatchAction({ kind: 'page-restored' });
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);
  const joinsInFlight = useWorkspaceJoinsInFlight(account.userId);
  const { joinable } = account;
  const joiningHere = joiningWorkspaceId(action);
  const rows = splitInvitationsForYou(
    invitations.data?.items ?? [],
    joinable.status === 'loaded' ? joinable.items : [],
  ).joinRows.filter(
    (row) =>
      !gone.has(rowWorkspaceId(row)) &&
      (rowWorkspaceId(row) === joiningHere ||
        !joinsInFlight.some((join) => join.workspaceId === rowWorkspaceId(row))),
  );
  const listedChosenRow =
    chosenRow !== null &&
    (rowWorkspaceId(chosenRow) === joiningHere ||
      rows.some((row) => rowWorkspaceId(row) === rowWorkspaceId(chosenRow)))
      ? chosenRow
      : null;
  const invitationsFailed = readHasOnlyFailed(invitations);
  const fileInvitationsFailed = readHasOnlyFailed(fileInvitations);
  const detailsUnavailable = navigation.step === 'details' && !(continued && hasDetailsStep(form));
  const leaveDetailsUrl = useEffectEvent(() => navigation.replace('create'));
  useEffect(() => {
    if (detailsUnavailable) leaveDetailsUrl();
  }, [detailsUnavailable]);
  const joinDetailsUnavailable = navigation.step === 'join-details' && listedChosenRow === null;
  const leaveJoinDetailsUrl = useEffectEvent(() => navigation.replace('join'));
  useEffect(() => {
    if (joinDetailsUnavailable) leaveJoinDetailsUrl();
  }, [joinDetailsUnavailable]);
  const viewInputs: SetupViewInputs = {
    step: detailsUnavailable ? 'create' : joinDetailsUnavailable ? 'join' : navigation.step,
    checkFailed: joinable.status === 'failed' || invitationsFailed,
    joinHasContent: rows.length > 0 || joinFailure !== null,
    sharedFilesShown: (fileInvitations.data?.items.length ?? 0) > 0 || fileInvitationsFailed,
    stayOnCreate,
  };
  if (viewHoldsCreate(viewInputs)) setStayOnCreate(true);
  const { kind: view, heading } = deriveSetupView(viewInputs);
  const lastView = useRef(view);
  const focusAfterMove = useEffectEvent((from: typeof view) => {
    const listShowsFailure = from === 'join-details' && joinFailure !== null;
    if (!listShowsFailure) focusPageHeading();
  });
  useEffect(() => {
    if (lastView.current === view) return;
    const from = lastView.current;
    lastView.current = view;
    focusAfterMove(from);
  }, [view]);

  const offersNewsletter = asksAboutPerson && !subscribedToMarketing;
  const { submit, personInput, teamInput } = useCreateWorkspace({
    api,
    account,
    form,
    offersNewsletter,
    dispatch: dispatchForm,
    saveName,
    signIn,
    onCreated: (workspace, start) => {
      if (start === 'team') {
        onTeamCreated(workspace);
        return;
      }
      dispatchAction({ kind: 'leaving-page' });
      navigate(workspaceArrivalPath(workspace.id, 'created'));
    },
    onFailed: (submittedFrom) => {
      const shown =
        lastView.current === submittedFrom ||
        (submittedFrom === 'create' && lastView.current === 'both');
      if (!shown) navigation.go(submittedFrom);
    },
    onAction: dispatchAction,
  });

  const removeRow = (workspaceId: string) =>
    setGone((previous) => new Set(previous).add(workspaceId));
  const showListFailure = (failure: JoinWorkspacesFailure | null) => {
    setJoinFailure(failure);
    if (failure !== null && (lastView.current === 'create' || lastView.current === 'details'))
      navigation.go('join');
  };

  const join = async (
    row: JoinRow,
    person: { readonly name: string; readonly newsletter: boolean } | null,
  ) => {
    setJoinFailure(null);
    setChosenRowFailure(null);
    dispatchAction({
      kind: 'action-started',
      action: { kind: 'joining', workspaceId: rowWorkspaceId(row) },
    });
    const signedOut = person !== null && (await saveName(person.name)) === 'signed-out';
    const result = signedOut
      ? ({ kind: 'signed-out' } as const)
      : await joinRow(api, account.userId, row);
    if (result.kind === 'joined') {
      dispatchAction({ kind: 'leaving-page' });
      if (person?.newsletter) await subscribeBeforeLeavingSetup(api, account.email);
      navigate(result.href);
      return;
    }
    dispatchAction({ kind: 'action-settled' });
    if (result.kind === 'signed-out') {
      signIn();
      return;
    }
    if (result.rowGone) {
      removeRow(rowWorkspaceId(row));
      setChosenRow(null);
    }
    if (lastView.current === 'join-details' && !result.rowGone) setChosenRowFailure(result.failure);
    else showListFailure(result.failure);
  };

  const [pendingRequest, setPendingRequest] = useState(requestedJoin);

  const openJoinDetails = (row: JoinRow, move: 'go' | 'replace') => {
    setJoinFailure(null);
    setChosenRowFailure(null);
    setChosenRow(row);
    navigation[move]('join-details');
  };

  const chooseRow = (row: JoinRow) => {
    setPendingRequest(null);
    if (!asksAboutPerson) {
      void join(row, null);
      return;
    }
    openJoinDetails(row, 'go');
  };

  const requestedRow =
    pendingRequest === null
      ? undefined
      : rows.find((row) => rowWorkspaceId(row) === pendingRequest);
  const requestSettled =
    pendingRequest !== null && (requestedRow !== undefined || invitations.data !== undefined);
  const takeRequestedRow = useEffectEvent(() => {
    setPendingRequest(null);
    if (requestedRow !== undefined && asksAboutPerson) openJoinDetails(requestedRow, 'replace');
  });
  useEffect(() => {
    if (requestSettled) takeRequestedRow();
  }, [requestSettled]);

  const joinChosenRow = (row: JoinRow) => {
    dispatchForm({ kind: 'join-submitted' });
    if (personNameProblem(form.personName) !== null) {
      personInput.current?.focus();
      return;
    }
    void join(row, {
      name: form.personName.trim(),
      newsletter: form.newsletter && offersNewsletter,
    });
  };

  const shownRow = view === 'join-details' ? listedChosenRow : null;
  const workspace = shownRow === null ? null : renderEntityName(rowName(shownRow));

  return (
    <SetupShell
      takeArrival={takeArrival}
      description={
        shownRow?.kind === 'invitation' ? (
          <InvitationDetails
            inviterName={shownRow.invitation.invitedBy.name}
            workspaceRole={shownRow.invitation.workspaceRole}
            expiresAt={shownRow.invitation.expiresAt}
          />
        ) : undefined
      }
      title={
        workspace !== null ? (
          <Trans>Join {workspace}</Trans>
        ) : heading === 'join' ? (
          t`Workspaces you can join`
        ) : heading === 'create' ? (
          t`Create a workspace`
        ) : (
          t`Set up your workspace`
        )
      }
      accountMenu={<AccountMenu account={account} desktopWindow={desktopWindow} />}
      headingRef={pageHeading}
      backAction={
        view === 'details' ? (
          <BackLink
            onClick={() => {
              setStayOnCreate(true);
              navigation.back();
            }}
            disabled={isCreating(action)}
            data-testid="setup-details-back"
          >
            <Trans>Back</Trans>
          </BackLink>
        ) : view === 'join-details' ? (
          <BackLink onClick={navigation.back} disabled={action.kind !== 'idle'}>
            <Trans>Back</Trans>
          </BackLink>
        ) : account.workspaces === 'some' ? (
          <BackLink onClick={() => navigate('/')} data-testid="setup-open-projects">
            <Trans>Back to app</Trans>
          </BackLink>
        ) : undefined
      }
    >
      <Activity mode={view === 'details' || view === 'join-details' ? 'hidden' : 'visible'}>
        {notice !== null ? (
          <Alert data-testid="setup-notice">
            <AlertDescription>
              {notice === 'invitation-declined'
                ? t`You declined the invitation.`
                : t`That invitation is no longer available.`}
            </AlertDescription>
          </Alert>
        ) : null}
        <FileInvitationsForYou
          api={api}
          accountId={account.userId}
          invitations={fileInvitations.data?.items ?? []}
          unavailable={fileInvitationsFailed}
          onRetry={() => void fileInvitations.refetch()}
          onOpened={navigate}
          onSignedOut={signIn}
          action={action}
          onAction={dispatchAction}
        />
        {joinable.status === 'failed' ? (
          <Alert data-testid="join-workspaces-unavailable">
            <AlertDescription>
              <Trans>
                We could not check for workspaces you can join. Reload this page to check again
                before you create a new one.
              </Trans>
            </AlertDescription>
          </Alert>
        ) : null}
      </Activity>
      <Activity mode={view === 'join' || view === 'both' ? 'visible' : 'hidden'}>
        <JoinWorkspaces
          api={api}
          accountId={account.userId}
          rows={rows}
          showHeading={heading !== 'join'}
          failure={joinFailure}
          onFailure={showListFailure}
          onRowRemoved={removeRow}
          truncated={joinable.status === 'loaded' && joinable.truncated}
          invitationsUnavailable={invitationsFailed}
          onRetryInvitations={() => void invitations.refetch()}
          onJoin={chooseRow}
          onSignedOut={signIn}
          focusPageHeading={focusPageHeading}
          action={action}
          onAction={dispatchAction}
        />
        {view === 'join' ? (
          <Button
            type="button"
            variant="outline-mono"
            className="h-11 w-full bg-transparent dark:bg-transparent"
            onClick={() => {
              setPendingRequest(null);
              navigation.go('create');
            }}
          >
            <PlusIcon aria-hidden="true" data-icon="inline-start" />
            <Trans>Create new workspace</Trans>
          </Button>
        ) : null}
      </Activity>
      <Activity mode={view === 'create' || view === 'both' ? 'visible' : 'hidden'}>
        <WorkspaceTypeForm
          account={account}
          form={form}
          dispatch={dispatchForm}
          action={action}
          onContinue={() => {
            setPendingRequest(null);
            setContinued(true);
            navigation.go('details');
          }}
          onCreate={() => void submit()}
        />
        {view === 'create' && rows.length > 0 ? (
          <Button
            type="button"
            variant="ghost-mono"
            size="sm"
            className="-mt-3 self-center"
            onClick={() => {
              setStayOnCreate(false);
              if (navigation.step !== 'join') navigation.go('join');
            }}
          >
            <Trans>Join an existing workspace instead</Trans>
          </Button>
        ) : null}
      </Activity>
      {shownRow === null ? null : (
        <JoinDetailsForm
          row={shownRow}
          form={form}
          offersNewsletter={offersNewsletter}
          dispatch={dispatchForm}
          action={action}
          failure={chosenRowFailure}
          personInput={personInput}
          onSubmit={() => joinChosenRow(shownRow)}
        />
      )}
      {view === 'details' ? (
        <WorkspaceDetailsForm
          account={account}
          form={form}
          offersNewsletter={offersNewsletter}
          dispatch={dispatchForm}
          action={action}
          personInput={personInput}
          teamInput={teamInput}
          onSubmit={() => void submit()}
        />
      ) : null}
    </SetupShell>
  );
}

function BackLink({
  children,
  ...props
}: Pick<ComponentProps<typeof Button>, 'children' | 'onClick' | 'disabled'> & {
  'data-testid'?: string;
}) {
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      className="h-auto p-0 text-muted-foreground hover:text-foreground"
      {...props}
    >
      <ArrowLeftIcon aria-hidden="true" className="rtl:rotate-180" />
      {children}
    </Button>
  );
}

function AccountMenu({
  account,
  desktopWindow,
}: {
  account: SignedInSetupAccount;
  desktopWindow: boolean;
}) {
  return desktopWindow ? (
    <SignOutAccountMenu account={account} />
  ) : (
    <SwitchAccountMenu email={account.email} />
  );
}

function SwitchAccountMenu({ email }: { email: string }) {
  const { t } = useLingui();
  const {
    busy: signingOut,
    failed: signOutFailed,
    signOut: switchAccount,
  } = useSignOut(() => navigate(welcomeHref({ mode: 'login' }, { switchAccount: true })));
  useFailureToast(
    signOutFailed ? t`You could not be signed out. Check your connection and try again.` : null,
  );

  return (
    <AccountMenuFrame
      email={email}
      busy={signingOut}
      item={
        <DropdownMenuItem onClick={() => void switchAccount()} data-testid="setup-switch-account">
          <Trans>Switch account</Trans>
        </DropdownMenuItem>
      }
      after={
        signOutFailed ? (
          <p role="alert" className="text-destructive text-sm" data-testid="setup-sign-out-failed">
            {t`You could not be signed out. Check your connection and try again.`}
          </p>
        ) : null
      }
    />
  );
}

function SignOutAccountMenu({ account }: { account: SignedInSetupAccount }) {
  const { busy, requestSignOut, dialogs } = useShellSignOut(account.userId, null);
  return (
    <AccountMenuFrame
      email={account.email}
      busy={busy}
      item={
        <DropdownMenuItem onClick={requestSignOut}>
          <Trans>Sign out</Trans>
        </DropdownMenuItem>
      }
      after={dialogs}
    />
  );
}

function AccountMenuFrame({
  email,
  busy,
  item,
  after,
}: {
  email: string;
  busy: boolean;
  item: ReactNode;
  after: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-1 text-muted-foreground text-sm">
        <span>
          <Trans>Signed in as</Trans>
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger
            disabled={busy}
            data-testid="setup-account"
            render={
              <Button
                variant="ghost"
                size="sm"
                className="h-auto gap-1 px-1 py-0.5 font-medium text-foreground"
              />
            }
          >
            {email}
            <ChevronDown aria-hidden="true" className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">{item}</DropdownMenuContent>
        </DropdownMenu>
      </div>
      {after}
    </div>
  );
}

function WorkspaceTypeForm({
  account,
  form,
  dispatch,
  action,
  onContinue,
  onCreate,
}: {
  account: SignedInSetupAccount;
  form: CreateFormState;
  dispatch: (event: CreateFormEvent) => void;
  action: SetupActionState;
  onContinue: () => void;
  onCreate: () => void;
}) {
  const { t } = useLingui();
  const ids = useId();
  const { start } = form;
  return (
    <form
      className="flex flex-col gap-6"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (hasDetailsStep(form)) onContinue();
        else if (mayCreate(form, action)) onCreate();
      }}
      data-testid="setup-create-form"
    >
      <RadioGroup
        value={start}
        onValueChange={(value) =>
          dispatch({ kind: 'start-chosen', start: value === 'team' ? 'team' : 'personal' })
        }
        aria-label={t`Workspace type`}
        className="gap-3"
        disabled={isCreating(action)}
      >
        <StartChoice
          id={`${ids}-personal`}
          value="personal"
          title={t`Personal`}
          description={t`A private workspace for your own notes and AI tools.`}
          offer={account.offers === null ? null : account.offers.personal}
        />
        <StartChoice
          id={`${ids}-team`}
          value="team"
          title={t`Team`}
          description={t`Invite teammates and collaborate in a shared workspace.`}
          offer={account.offers === null ? null : account.offers.team}
        />
      </RadioGroup>

      {hasDetailsStep(form) ? (
        <Button type="submit" className="h-11 w-full" data-testid="setup-continue">
          <Trans>Continue</Trans>
        </Button>
      ) : (
        <CreateWorkspaceActions form={form} action={action} />
      )}

      {account.offers?.billingConfigured === true ? (
        <p
          className="-mt-3 flex flex-wrap items-center justify-center gap-x-2 text-center text-muted-foreground text-sm"
          data-testid="setup-plans-line"
        >
          {editsWithoutCard(account.offers[start]) ? (
            <>
              <span>
                <Trans>No card required</Trans>
              </span>
              <span aria-hidden="true">·</span>
            </>
          ) : null}
          <a
            href={CLOUD_LINKS.comparePlans}
            target="_blank"
            rel="noreferrer"
            aria-label={t`Compare plans (opens in a new tab)`}
            className="inline-flex items-center gap-1 underline underline-offset-4 hover:text-foreground"
            data-testid="setup-compare-plans"
          >
            <Trans>Compare plans</Trans>
            <ExternalLink aria-hidden="true" className="size-3" />
          </a>
        </p>
      ) : null}
    </form>
  );
}

function StartChoice({
  id,
  value,
  title,
  description,
  offer,
}: {
  id: string;
  value: WorkspaceKind;
  title: string;
  description: string;
  offer: KindOffer | null;
}) {
  const { i18n } = useLingui();
  const shown = deriveStartOffer(offer);
  const trialEnd = shown.kind === 'trial' ? billingDate(shown.trialEndsAt, i18n.locale) : null;
  return (
    <FieldLabel htmlFor={id}>
      <Field orientation="horizontal" data-testid={`setup-start-${value}`}>
        <FieldContent>
          <FieldTitle>
            {title}
            {shown.kind === 'unknown' ? null : <PlanBadge name={shown.badge} />}
          </FieldTitle>
          <FieldDescription className="text-foreground">{description}</FieldDescription>
          {shown.kind === 'trial' ? (
            <FieldDescription>
              {shown.afterTrial === null ? (
                <span>
                  <Trans>
                    Free until {trialEnd}. After that, the workspace is read-only until an owner
                    subscribes.
                  </Trans>
                </span>
              ) : (
                <TrialLine trialEndsAt={shown.trialEndsAt} afterName={shown.afterTrial} />
              )}
            </FieldDescription>
          ) : null}
          {shown.kind === 'read-only' ? (
            <FieldDescription>
              <Trans>Read-only until an owner subscribes in Billing.</Trans>
            </FieldDescription>
          ) : null}
        </FieldContent>
        <RadioGroupItem value={value} id={id} />
      </Field>
    </FieldLabel>
  );
}

type UnsettledCompanyAccess = Exclude<
  CreatedCompanyAccess,
  { readonly kind: 'not-requested' | 'approved' }
>;

function CompanyAccessNotOn({ companyAccess }: { companyAccess: UnsettledCompanyAccess }) {
  const domain = (
    <span dir="ltr" translate="no" className="wrap-anywhere font-medium">
      {companyAccess.domain}
    </span>
  );
  return (
    <Alert data-testid="setup-company-access-not-on">
      <AlertDescription>
        {companyAccess.kind === 'unconfirmed' ? (
          <span>
            <Trans>
              Your workspace was created, but OpenKnowledge did not confirm whether people at{' '}
              {domain} can join on their own. Check Company access in Settings › Members.
            </Trans>
          </span>
        ) : (
          <span>
            <Trans>
              Your workspace was created, but people at {domain} can't join on their own yet.
            </Trans>{' '}
            <CompanyAccessNextStep companyAccess={companyAccess} domain={domain} />
          </span>
        )}
      </AlertDescription>
    </Alert>
  );
}

function CompanyAccessNextStep({
  companyAccess,
  domain,
}: {
  companyAccess: Exclude<UnsettledCompanyAccess, { readonly kind: 'unconfirmed' }>;
  domain: ReactNode;
}) {
  if (companyAccess.kind === 'failed')
    return <Trans>Once your workspace is ready, you can turn that on in Settings › Members.</Trans>;
  if (companyAccess.kind === 'signed-out')
    return <Trans>Sign in again, then turn that on in Settings › Members.</Trans>;
  switch (companyAccess.reason) {
    case 'not_your_email_domain':
      return <Trans>Only the domain of your own email can be approved.</Trans>;
    case 'school_domain':
      return <Trans>School domains can't be used for company access.</Trans>;
    case 'email_unverified':
      return <Trans>Verify your email address, then turn it on in Settings › Members.</Trans>;
    case 'domain_not_proven':
      return (
        <Trans>
          Sign in with Google using your Google Workspace account at {domain}, then turn it on in
          Settings › Members.
        </Trans>
      );
  }
}

function InviteTeammates({
  api,
  account,
  workspace,
  signIn,
  onDone,
}: {
  api: PublicApiClient;
  account: SignedInSetupAccount;
  workspace: CreatedWorkspace;
  signIn: () => void;
  onDone: () => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const invite = useInvitePeople({
    api,
    workspaceId: workspace.id,
    ownEmail: account.email,
    field,
    onSignedOut: signIn,
  });
  const { results, sending, done } = invite;
  const continueButton = useRef<HTMLButtonElement>(null);
  const teamName = renderEntityName(workspace.name);
  const { companyAccess } = workspace;
  const domain = companyAccess.kind === 'approved' ? companyAccess.domain : null;

  useEffect(() => {
    if (done) continueButton.current?.focus();
  }, [done]);

  return (
    <form
      className="flex flex-col gap-6"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!sending && !done) void invite.send();
      }}
      data-testid="setup-invite-form"
    >
      <p className="text-muted-foreground text-sm">
        <Trans>Invite people to {teamName}. Everyone you invite joins as a member.</Trans>
        {domain === null ? null : (
          <>
            {' '}
            <span>
              <Trans>
                People at <span dir="ltr">{domain}</span> can also join on their own.
              </Trans>
            </span>
          </>
        )}
      </p>
      {companyAccess.kind === 'not-requested' || companyAccess.kind === 'approved' ? null : (
        <CompanyAccessNotOn companyAccess={companyAccess} />
      )}
      <InvitePeopleFields invite={invite} fieldRef={field} />
      <div className="flex flex-wrap justify-end gap-3">
        {done ? (
          <Button
            ref={continueButton}
            type="button"
            onClick={onDone}
            data-testid="setup-invite-continue"
          >
            <Trans>Continue</Trans>
          </Button>
        ) : (
          <>
            <Button
              type="button"
              variant="ghost-mono"
              onClick={onDone}
              disabled={sending}
              data-testid="setup-invite-skip"
            >
              {results.length > 0 ? <Trans>Continue</Trans> : <Trans>Skip for now</Trans>}
            </Button>
            <Button type="submit" disabled={sending} data-testid="setup-invite-send">
              {sending ? <Spinner className="size-4" /> : null}
              <span>
                <Trans>Send invites</Trans>
              </span>
            </Button>
          </>
        )}
      </div>
    </form>
  );
}
