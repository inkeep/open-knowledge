import { Trans } from '@lingui/react/macro';
import { useRouteContext } from '@tanstack/react-router';
import { Folder, PlusIcon, UserPlus } from 'lucide-react';
import { type RefObject, use, useLayoutEffect } from 'react';
import { OpenHomeAgentSetupContext } from '@/components/home/agent-chat/home-agent-setup-context';
import { HomeComposer } from '@/components/home/composer/HomeComposer';
import { EMPTY_HOME_HEADING_CLASS, EmptyHome, EmptyHomeWelcome } from '@/components/home/EmptyHome';
import { EmptyHomeCard, EmptyHomeCards } from '@/components/home/EmptyHomeCard';
import { EarlierVersionNotice } from '@/components/home/upgrade/EarlierVersionNotice';
import { useEarlierVersion } from '@/components/home/upgrade/use-earlier-version';
import { PANE_ICON } from '@/components/pane-icons';
import { isMobileBrowser } from '@/lib/mobile-browser';
import { emailDomain } from '@/lib/validate-email';
import { ArrivalHeading } from './ArrivalHeading';
import { openFolderDialog } from './desktop-window/OpenFolderDialogHost';
import { homeActionsShown, openFolderInto } from './home-actions';
import { WorkspaceSharedWithYou } from './SharedWithYou';
import type { ShellWorkspace } from './shell-lists';
import { workspaceHomePath } from './shell-paths';
import { useListedWorkspace } from './use-listed-workspace';
import { WorkspaceAccessNotice } from './WorkspaceAccessNotice';

export function EmptyWorkspaceHome({
  accountId,
  accountEmail,
  workspace,
  newBrainRef,
  inviteRef,
  heldFocusOnLeaveRef,
  pageRef,
  onNewBrain,
  onInvite,
}: {
  accountId: string;
  accountEmail: string;
  workspace: ShellWorkspace;
  newBrainRef: RefObject<HTMLButtonElement | null>;
  inviteRef: RefObject<HTMLButtonElement | null>;
  heldFocusOnLeaveRef: RefObject<boolean>;
  pageRef: RefObject<HTMLElement | null>;
  onNewBrain: () => void;
  onInvite: () => void;
}) {
  const listed = useListedWorkspace(accountId, workspace.workspaceId);
  const desktopMainWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind === 'main',
  });
  const shown = homeActionsShown([], listed, desktopMainWindow);
  const createIn = shown.newBrain ? listed : null;
  const openFolderIn = shown.openFolder ? listed : null;
  const inviteTo = shown.invite ? listed : null;
  const memberDomain = emailDomain(accountEmail);
  const earlier = useEarlierVersion();
  const openAgentSetup = use(OpenHomeAgentSetupContext);

  useLayoutEffect(() => {
    const root = pageRef.current;
    return () => {
      heldFocusOnLeaveRef.current = root?.contains(document.activeElement) === true;
    };
  }, [heldFocusOnLeaveRef, pageRef]);

  return (
    <>
      <EmptyHome
        heading={
          <ArrivalHeading
            brainPath={workspaceHomePath(workspace.alias)}
            className={`${EMPTY_HOME_HEADING_CLASS} data-retry-focus:focus-visible:outline-2 data-retry-focus:focus-visible:outline-solid`}
            onBlur={({ currentTarget }) => {
              if (currentTarget.ownerDocument.activeElement !== currentTarget)
                delete currentTarget.dataset.retryFocus;
            }}
          >
            <EmptyHomeWelcome />
          </ArrivalHeading>
        }
      >
        <WorkspaceAccessNotice workspace={workspace} />
        {earlier.shown ? <EarlierVersionNotice onDismiss={earlier.dismiss} /> : null}
        <HomeComposer
          brains={[]}
          onOpen={() => {}}
          seedText={earlier.prefill}
          onChatStarted={earlier.shown ? earlier.dismiss : undefined}
        />
        {createIn === null && openFolderIn === null && inviteTo === null ? (
          <p className="text-center text-foreground/70 text-sm">
            <Trans>
              Nothing's shared with you here yet. When someone shares a brain with you, it shows up
              on this page.
            </Trans>
          </p>
        ) : (
          <EmptyHomeCards>
            {createIn === null ? null : (
              <EmptyHomeCard
                ref={newBrainRef}
                icon={PlusIcon}
                title={<Trans>New brain</Trans>}
                description={<Trans>Start a new brain from scratch.</Trans>}
                onClick={onNewBrain}
              />
            )}
            {openFolderIn === null ? null : (
              <EmptyHomeCard
                icon={Folder}
                title={<Trans>Open folder</Trans>}
                description={
                  <Trans>Turn a folder on this computer into a brain in this workspace.</Trans>
                }
                onClick={() => openFolderDialog({ destination: openFolderInto(openFolderIn) })}
              />
            )}
            {inviteTo === null ? null : (
              <EmptyHomeCard
                ref={inviteRef}
                icon={UserPlus}
                title={<Trans>Invite people</Trans>}
                description={
                  inviteTo.canManageMembers ? (
                    <Trans>Collaborate with your team in a shared workspace.</Trans>
                  ) : (
                    <Trans>
                      Invite colleagues with an <span dir="ltr">@{memberDomain}</span> email
                      address.
                    </Trans>
                  )
                }
                onClick={onInvite}
              />
            )}
            {openAgentSetup === null ? null : (
              <EmptyHomeCard
                icon={PANE_ICON.agents}
                title={<Trans>Use with agents</Trans>}
                description={
                  isMobileBrowser(navigator) ? (
                    <Trans>Connect your AI tool.</Trans>
                  ) : (
                    <Trans>Connect your AI tool or get the desktop app.</Trans>
                  )
                }
                onClick={openAgentSetup}
              />
            )}
          </EmptyHomeCards>
        )}
        <WorkspaceSharedWithYou accountId={accountId} workspaceId={workspace.workspaceId} />
      </EmptyHome>
    </>
  );
}
