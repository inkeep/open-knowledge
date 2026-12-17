import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { HomeAgentChatPage } from '@/components/home/agent-chat/HomeAgentChatPage';
import { BrainCardList } from '@/components/home/BrainCard';
import { HomeBlobStage } from '@/components/home/blob/HomeBlobStage';
import { useHomeBlob } from '@/components/home/blob/use-home-blob';
import { listCloudBrainPages } from '@/components/home/composer/brain-pages';
import { HomeComposer } from '@/components/home/composer/HomeComposer';
import { HOME_GREETING_CLASS } from '@/components/home/home-heading';
import {
  JUMP_BACK_IN_CARDS,
  JumpBackIn,
  JumpBackInPlaceholders,
} from '@/components/home/JumpBackIn';
import { useGreeting } from '@/components/home/use-greeting';
import { AnnounceText, LiveRegion, useAnnouncement } from '@/components/LiveAnnouncement';
import { noteCreation, useWatchedCreations } from '@/components/launcher/creation-watch';
import {
  type CreationPrefill,
  failedCreationsIn,
} from '@/components/launcher/creation-watch-state';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { catalogBrainPath } from '@/lib/cloud-brain-catalog';
import { ASK_HASH } from '@/lib/home-ask';
import { REASON_COPY } from '@/lib/reason-copy';
import { cloudAccountRef } from '@/lib/storage-scope';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { ArrivalHeading } from './ArrivalHeading';
import { switchToBrain } from './brain-switch';
import { EmptyWorkspaceHome } from './EmptyWorkspaceHome';
import { failedWritingOf, usePendingBrainRecords, withFailedWriting } from './failed-writing';
import { GuestWorkspaceHome } from './GuestWorkspaceHome';
import { acceptsNewFiles, homeActionsShown } from './home-actions';
import { MoveSetupWritingButton } from './MoveSetupWritingButton';
import { RecentBrainCard } from './RecentBrainCard';
import { RestoringSupport } from './RestoringSupport';
import { WorkspaceSharedWithYou } from './SharedWithYou';
import { ShellCreateBrainDialog } from './ShellCreateBrainDialog';
import { ShellInviteDialog } from './ShellInviteDialog';
import { ShellLoadError } from './ShellLoadError';
import { ShellPage, ShellPageColumn } from './ShellPage';
import { ShellPageLoading } from './ShellPageState';
import { ShellPageError } from './ShellUnavailablePage';
import { writingMoveEligibility } from './setup-writing-move';
import { useGuestWorkspace, useSharedFiles } from './shared-files';
import { shellQueries, useSignedInAccount } from './shell-data';
import {
  type ShellBrain,
  type ShellWorkspace,
  shellBrains,
  shellWorkspaces,
  withFailedCreations,
} from './shell-lists';
import { workspaceHomePath } from './shell-paths';
import { useListedWorkspace } from './use-listed-workspace';
import { useReopeningBrains } from './use-reopening-brains';
import { WorkspaceAccessNotice } from './WorkspaceAccessNotice';
import { WorkspaceActions } from './WorkspaceActions';
import { WorkspaceGate } from './WorkspaceGate';
import { WorkspaceSignedOutPage } from './WorkspaceSignedOutPage';
import { WorkspaceStorageNotice } from './WorkspaceStorageNotice';
import { classifyWorkspaceHome } from './workspace-home-state';

function HomeContent({
  accountId,
  accountName,
  accountEmail,
  workspace,
}: {
  accountId: string;
  accountName: string;
  accountEmail: string;
  workspace: ShellWorkspace;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const blob = useHomeBlob();
  const queryClient = useQueryClient();
  const [restoringStatus, announceRestoring] = useAnnouncement();
  const options = shellQueries(accountId).brains(workspace.workspaceId);
  const query = useQuery(options);
  const pendingRecords = usePendingBrainRecords(accountId);
  const failedCreations = withFailedWriting(
    failedCreationsIn(useWatchedCreations(), workspace.workspaceId),
    pendingRecords,
    workspace.workspaceId,
  );
  const brainsWait = useReopeningBrains(accountId, workspace.workspaceId);
  const sharedFiles = useSharedFiles(accountId);
  const [brainsListed, setBrainsListed] = useState(false);
  const view = classifyWorkspaceHome(
    query.data === undefined ? null : withFailedCreations(shellBrains(query.data), failedCreations),
    query.isError,
    brainsWait,
    sharedFiles.status === 'pending' && !brainsListed,
  );
  if (view.kind === 'listed' && !brainsListed) setBrainsListed(true);
  const listed = useListedWorkspace(accountId, workspace.workspaceId);
  const shownActions = homeActionsShown([], listed);
  const createIn = shownActions.newBrain ? listed : null;
  const inviteTo = shownActions.invite ? listed : null;
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteOpening, setInviteOpening] = useState(0);
  const invite = useRef<HTMLButtonElement>(null);
  const [newBrainOpen, setNewBrainOpen] = useState(false);
  const [prefill, setPrefill] = useState<CreationPrefill | null>(null);
  const [carryWritingFrom, setCarryWritingFrom] = useState<string | null>(null);
  const brainDialogMounted = createIn !== null || newBrainOpen;
  const newBrain = useRef<HTMLButtonElement>(null);
  const dialogOpenedFrom = useRef<HTMLButtonElement>(null);
  const emptyHomeHeldFocus = useRef(false);
  const jumpHeading = useRef<HTMLHeadingElement>(null);
  const departedRetryFocus = useRef<HTMLElement>(null);
  const dismissedLast = useRef(false);
  const homePage = useRef<HTMLElement>(null);
  const greeting = useGreeting(accountName);
  const [now] = useState(() => Date.now());
  const refreshBrains = () => void queryClient.invalidateQueries({ queryKey: options.queryKey });
  const listedBrains = query.data === undefined ? undefined : shellBrains(query.data);
  const moveWritingAction = (brain: ShellBrain) => {
    const eligibility = writingMoveEligibility(
      brain.failedCreation === undefined
        ? undefined
        : failedWritingOf(pendingRecords, brain.failedCreation),
      pendingRecords,
      listedBrains,
      workspace.alias,
    );
    if (eligibility.kind === 'create') return null;
    if (eligibility.kind === 'deciding') return false;
    return (
      <MoveSetupWritingButton
        accountId={accountId}
        writing={eligibility.writing}
        target={eligibility.target}
        refreshBrains={refreshBrains}
        size="sm"
        variant="outline"
        description={brain.name}
      />
    );
  };

  useLayoutEffect(() => {
    const departed = departedRetryFocus.current;
    departedRetryFocus.current = null;
    if (!departed || departed.isConnected) return;
    const doc = departed.ownerDocument;
    if (doc.activeElement !== doc.body) return;
    if (view.kind === 'empty') {
      const welcome = homePage.current?.querySelector<HTMLElement>('[data-slot="arrival-heading"]');
      if (welcome) {
        welcome.dataset.retryFocus = '';
        welcome.focus();
      }
    } else if (jumpHeading.current) {
      jumpHeading.current.tabIndex = -1;
      jumpHeading.current.focus();
    }
  });

  useLayoutEffect(() => {
    if (view.kind !== 'listed' || !emptyHomeHeldFocus.current) return;
    emptyHomeHeldFocus.current = false;
    if (document.activeElement !== document.body) return;
    homePage.current
      ?.querySelector<HTMLElement>('[data-slot="arrival-heading"]')
      ?.focus({ preventScroll: true });
  }, [view.kind]);

  useLayoutEffect(() => {
    if (view.kind !== 'empty' || !dismissedLast.current) return;
    dismissedLast.current = false;
    if (document.activeElement === document.body)
      triggerOrArrivalHeading(null)?.focus({ preventScroll: true });
  }, [view.kind]);

  return (
    <>
      <HomeAgentChatPage
        ref={homePage}
        home={{
          host: 'cloud',
          account: cloudAccountRef(accountId),
          workspaceId: workspace.workspaceId,
        }}
        className="overflow-y-auto"
      >
        {view.kind === 'empty' ? (
          <EmptyWorkspaceHome
            pageRef={homePage}
            accountId={accountId}
            accountEmail={accountEmail}
            workspace={workspace}
            newBrainRef={newBrain}
            inviteRef={invite}
            heldFocusOnLeaveRef={emptyHomeHeldFocus}
            onNewBrain={() => {
              dialogOpenedFrom.current = newBrain.current;
              setNewBrainOpen(true);
            }}
            onInvite={() => {
              setInviteOpening((value) => value + 1);
              setInviteOpen(true);
            }}
          />
        ) : (
          <ShellPageColumn className="my-auto gap-8">
            <WorkspaceAccessNotice workspace={workspace} />
            <WorkspaceStorageNotice accountId={accountId} workspace={workspace} />
            {view.kind === 'loading' ? (
              <h1 className={HOME_GREETING_CLASS}>{greeting}</h1>
            ) : (
              <ArrivalHeading
                brainPath={workspaceHomePath(workspace.alias)}
                className={HOME_GREETING_CLASS}
              >
                {greeting}
              </ArrivalHeading>
            )}
            {view.kind === 'listed' ? (
              <HomeComposer
                blob={blob}
                brains={view.brains.filter(acceptsNewFiles).map((brain) => {
                  const brainId = parseCloudBrainId(brain.brainId);
                  return {
                    id: brain.brainId,
                    name: brain.name,
                    path: catalogBrainPath(workspace.alias, brain.alias),
                    ...(brainId === undefined
                      ? {}
                      : {
                          listPages: (signal: AbortSignal) =>
                            listCloudBrainPages(
                              {
                                host: 'cloud',
                                account: cloudAccountRef(accountId),
                                workspaceId: workspace.workspaceId,
                                brainId,
                              },
                              brain.name,
                              signal,
                            ),
                        }),
                  };
                })}
                onOpen={(brain) => {
                  const found = view.brains.find((p) => p.brainId === brain.id);
                  if (found === undefined) return;
                  void switchToBrain(router, {
                    workspace: workspace.alias,
                    brain: found.alias,
                    name: found.name,
                    refreshBrains,
                    focus: 'stay',
                    hash: ASK_HASH,
                  });
                }}
              />
            ) : null}
            {view.kind === 'listed' ? (
              <WorkspaceActions
                accountId={accountId}
                accountEmail={accountEmail}
                workspace={workspace}
                brains={view.brains}
                refreshBrains={refreshBrains}
              />
            ) : null}
            <JumpBackIn
              headingRef={(heading) => {
                jumpHeading.current = heading;
                if (!heading) return;
                const retireTabIndex = () => {
                  if (heading.ownerDocument.activeElement !== heading)
                    heading.removeAttribute('tabindex');
                };
                heading.addEventListener('blur', retireTabIndex);
                return () => {
                  if (heading.ownerDocument.activeElement === heading)
                    departedRetryFocus.current = heading;
                  heading.removeEventListener('blur', retireTabIndex);
                  jumpHeading.current = null;
                };
              }}
            >
              <div>
                <LiveRegion role="status" className="text-muted-foreground text-sm">
                  {restoringStatus?.text}
                </LiveRegion>
                <AnnounceText
                  text={
                    view.kind === 'membership-pending'
                      ? t(REASON_COPY.membership_pending())
                      : view.kind === 'restoring'
                        ? t`Restoring brains`
                        : ''
                  }
                  announce={announceRestoring}
                />
                <LiveRegion aria-live="polite">
                  {view.kind === 'restoring' ? (
                    <p className="mt-1 text-muted-foreground text-sm">
                      <RestoringSupport />
                    </p>
                  ) : null}
                </LiveRegion>
                {view.kind === 'failed' ? (
                  <ShellLoadError
                    message={<Trans>Brains couldn't be loaded.</Trans>}
                    onRetry={() => void query.refetch()}
                    onFocusedRetryLeave={(button) => {
                      departedRetryFocus.current = button;
                    }}
                  />
                ) : view.kind === 'loading' ? (
                  <JumpBackInPlaceholders />
                ) : view.kind === 'listed' ? (
                  <HomeBlobStage blob={blob} onRageStreak={blob.run}>
                    <BrainCardList>
                      {view.brains.slice(0, JUMP_BACK_IN_CARDS).map((brain) => (
                        <RecentBrainCard
                          key={brain.brainId}
                          accountId={accountId}
                          workspace={workspace}
                          brain={brain}
                          now={now}
                          refreshBrains={refreshBrains}
                          writingWaits={
                            brain.failedCreation !== undefined &&
                            failedWritingOf(pendingRecords, brain.failedCreation) !== undefined
                          }
                          moveWriting={moveWritingAction(brain)}
                          onCreateAgain={
                            createIn === null
                              ? undefined
                              : (failed, trigger) => {
                                  dialogOpenedFrom.current = trigger;
                                  setPrefill({
                                    name: failed.name,
                                    description: failed.description,
                                    audience: failed.audience,
                                  });
                                  setCarryWritingFrom(
                                    failedWritingOf(pendingRecords, failed)?.brainId ?? null,
                                  );
                                  setNewBrainOpen(true);
                                }
                          }
                          onDismiss={(failed) => {
                            triggerOrArrivalHeading(null)?.focus({ preventScroll: true });
                            dismissedLast.current = true;
                            noteCreation({ kind: 'dismissed', brainId: failed.brainId });
                            refreshBrains();
                          }}
                        />
                      ))}
                    </BrainCardList>
                  </HomeBlobStage>
                ) : null}
              </div>
            </JumpBackIn>
            <WorkspaceSharedWithYou accountId={accountId} workspaceId={workspace.workspaceId} />
          </ShellPageColumn>
        )}
      </HomeAgentChatPage>
      {listed === null || !brainDialogMounted ? null : (
        <ShellCreateBrainDialog
          accountId={accountId}
          workspace={listed}
          open={newBrainOpen}
          onOpenChange={(open) => {
            setNewBrainOpen(open);
            if (!open) {
              setPrefill(null);
              setCarryWritingFrom(null);
            }
          }}
          returnFocusRef={dialogOpenedFrom}
          refreshBrains={refreshBrains}
          prefill={prefill}
          carryWritingFrom={carryWritingFrom}
        />
      )}
      {inviteOpening > 0 && (inviteTo !== null || inviteOpen) ? (
        <ShellInviteDialog
          key={inviteOpening}
          accountId={accountId}
          accountEmail={accountEmail}
          workspaceId={workspace.workspaceId}
          open={inviteOpen}
          onOpenChange={setInviteOpen}
          returnFocusRef={inviteTo !== null ? invite : newBrain}
        />
      ) : null}
    </>
  );
}

function SignedOutHome({ alias }: { alias: string }) {
  const greeting = useGreeting('');
  const arrivalPath = workspaceHomePath(alias);
  return (
    <WorkspaceSignedOutPage arrivalPath={arrivalPath}>
      <ArrivalHeading brainPath={arrivalPath} className={HOME_GREETING_CLASS}>
        {greeting}
      </ArrivalHeading>
    </WorkspaceSignedOutPage>
  );
}

export function WorkspaceHome({ alias }: { alias: string }) {
  const { t } = useLingui();
  const account = useSignedInAccount();
  const ended = useAccountSessionEnded();
  if (ended) return <SignedOutHome alias={alias} />;
  if (account.data === undefined)
    return account.isError ? (
      <ShellPageError
        title={t`Your account couldn't be loaded.`}
        failure={{ read: 'account', error: account.error }}
        onRetry={() => void account.refetch()}
        workspaceAlias={alias}
      />
    ) : (
      <ShellPageLoading className="justify-center-safe" />
    );
  const { id: userId, name, email } = account.data;
  return (
    <GuestOrMemberHome accountId={userId} accountName={name} alias={alias}>
      <MemberHome accountId={userId} accountName={name} accountEmail={email} alias={alias} />
    </GuestOrMemberHome>
  );
}

function GuestOrMemberHome({
  accountId,
  accountName,
  alias,
  children,
}: {
  accountId: string;
  accountName: string;
  alias: string;
  children: ReactNode;
}) {
  const workspaces = useQuery(shellQueries(accountId).workspaces());
  const memberships = workspaces.data === undefined ? null : shellWorkspaces(workspaces.data);
  const guest = useGuestWorkspace(accountId, alias, memberships);
  if (memberships === null) return children;
  switch (guest.kind) {
    case 'none':
      return children;
    case 'pending':
      return <ShellPageLoading className="justify-center-safe" />;
    case 'failed':
      return (
        <ShellPage>
          <ShellPageColumn>
            <ShellLoadError
              message={<Trans>Files shared with you couldn't be loaded.</Trans>}
              onRetry={guest.retry}
            />
          </ShellPageColumn>
        </ShellPage>
      );
    case 'guest':
      return <GuestWorkspaceHome accountName={accountName} workspace={guest.workspace} />;
  }
}

function MemberHome({
  accountId: userId,
  accountName: name,
  accountEmail: email,
  alias,
}: {
  accountId: string;
  accountName: string;
  accountEmail: string;
  alias: string;
}) {
  return (
    <WorkspaceGate
      accountId={userId}
      alias={alias}
      loading={<ShellPageLoading className="justify-center-safe" />}
    >
      {(workspace) => (
        <HomeContent
          key={workspace.workspaceId}
          accountId={userId}
          accountName={name}
          accountEmail={email}
          workspace={workspace}
        />
      )}
    </WorkspaceGate>
  );
}
