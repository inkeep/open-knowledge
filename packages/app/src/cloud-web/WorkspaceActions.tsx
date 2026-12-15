import { Trans } from '@lingui/react/macro';
import { useRouteContext, useRouter } from '@tanstack/react-router';
import { FilePlus, Folder, PlusIcon, UserPlus } from 'lucide-react';
import { use, useRef, useState } from 'react';
import { OpenHomeAgentSetupContext } from '@/components/home/agent-chat/home-agent-setup-context';
import { HomeAction, HomeActions } from '@/components/home/HomeActions';
import { WebNewDocumentDialog } from '@/components/launcher/WebNewDocumentDialog';
import { PANE_ICON } from '@/components/pane-icons';
import { catalogBrainPath } from '@/lib/cloud-brain-catalog';
import { NEW_DOC_HASH } from '@/lib/new-doc-intent';
import { BrainAudienceIcon } from './BrainAudienceIcon';
import { switchToBrain } from './brain-switch';
import { openFolderDialog } from './desktop-window/OpenFolderDialogHost';
import { acceptsNewFiles, homeActionsShown, openFolderInto } from './home-actions';
import { ShellCreateBrainDialog } from './ShellCreateBrainDialog';
import { ShellInviteDialog } from './ShellInviteDialog';
import type { ShellBrain, ShellWorkspace } from './shell-lists';
import { useListedWorkspace } from './use-listed-workspace';

export function WorkspaceActions({
  accountId,
  accountEmail,
  workspace,
  brains,
  refreshBrains,
}: {
  accountId: string;
  accountEmail: string;
  workspace: ShellWorkspace;
  brains: readonly ShellBrain[];
  refreshBrains: () => void;
}) {
  const router = useRouter();
  const openAgentSetup = use(OpenHomeAgentSetupContext);
  const listed = useListedWorkspace(accountId, workspace.workspaceId);
  const desktopMainWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind === 'main',
  });
  const [open, setOpen] = useState<'file' | 'project' | 'invite' | null>(null);
  const [inviteOpening, setInviteOpening] = useState(0);
  const newFile = useRef<HTMLButtonElement>(null);
  const newBrain = useRef<HTMLButtonElement>(null);
  const invite = useRef<HTMLButtonElement>(null);
  const writable = brains.filter(acceptsNewFiles);
  const shown = homeActionsShown(brains, listed, desktopMainWindow);
  const openFolderIn = shown.openFolder ? listed : null;
  const inviteDialogMounted = shown.invite || open === 'invite';
  const inviteDialogOpened = inviteOpening > 0 && inviteDialogMounted;
  const brainDialogMounted = shown.newBrain || open === 'project';
  const inviteReturnFocus = shown.invite ? invite : shown.newBrain ? newBrain : newFile;
  if (
    !shown.newFile &&
    !brainDialogMounted &&
    openFolderIn === null &&
    !inviteDialogMounted &&
    openAgentSetup === null
  )
    return null;
  const setOpenTo = (dialog: 'file' | 'project' | 'invite') => (next: boolean) =>
    setOpen(next ? dialog : null);

  return (
    <>
      <HomeActions>
        {shown.newFile ? (
          <HomeAction ref={newFile} icon={FilePlus} onClick={() => setOpen('file')}>
            <Trans>New file</Trans>
          </HomeAction>
        ) : null}
        {shown.newBrain ? (
          <HomeAction ref={newBrain} icon={PlusIcon} onClick={() => setOpen('project')}>
            <Trans>New brain</Trans>
          </HomeAction>
        ) : null}
        {openFolderIn === null ? null : (
          <HomeAction
            icon={Folder}
            onClick={() => openFolderDialog({ destination: openFolderInto(openFolderIn) })}
          >
            <Trans>Open folder</Trans>
          </HomeAction>
        )}
        {openAgentSetup === null ? null : (
          <HomeAction icon={PANE_ICON.agents} onClick={openAgentSetup}>
            <Trans>Use with agents</Trans>
          </HomeAction>
        )}
        {shown.invite ? (
          <HomeAction
            ref={invite}
            icon={UserPlus}
            onClick={() => {
              setInviteOpening((value) => value + 1);
              setOpen('invite');
            }}
          >
            <Trans>Invite people</Trans>
          </HomeAction>
        ) : null}
      </HomeActions>
      {shown.newFile ? (
        <WebNewDocumentDialog
          open={open === 'file'}
          onOpenChange={setOpenTo('file')}
          brains={writable.map((brain) => ({
            ...brain,
            workspaceName: workspace.name,
            path: catalogBrainPath(workspace.alias, brain.alias),
            icon: <BrainAudienceIcon audience={brain.audience} />,
          }))}
          showWorkspaceNames={false}
          returnFocusRef={newFile}
          onChoose={(brain) => {
            setOpen(null);
            void switchToBrain(router, {
              workspace: workspace.alias,
              brain: brain.alias,
              name: brain.name,
              refreshBrains,
              focus: 'heading',
              hash: NEW_DOC_HASH,
            });
          }}
        />
      ) : null}
      {listed !== null && brainDialogMounted ? (
        <ShellCreateBrainDialog
          accountId={accountId}
          workspace={listed}
          open={open === 'project'}
          onOpenChange={setOpenTo('project')}
          returnFocusRef={newBrain}
          refreshBrains={refreshBrains}
        />
      ) : null}
      {inviteDialogOpened ? (
        <ShellInviteDialog
          key={inviteOpening}
          accountId={accountId}
          accountEmail={accountEmail}
          workspaceId={workspace.workspaceId}
          open={open === 'invite'}
          onOpenChange={setOpenTo('invite')}
          returnFocusRef={inviteReturnFocus}
        />
      ) : null}
    </>
  );
}
