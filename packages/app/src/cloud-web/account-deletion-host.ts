import { useRouter } from '@tanstack/react-router';
import { beginCommentDraftSignOut } from '@/comments/comment-draft-lifecycle';
import { purgeSignedOutCommentDrafts } from '@/comments/comment-draft-sign-out';
import { signOutBrowser } from '@/components/launcher/web-launcher-data';
import { accountDeletedWelcomeHref } from '@/components/welcome/welcome';
import { endAccountSession } from '@/lib/data/resource';
import type { AccountDeletionPlace } from '@/settings/sections/AccountDeletionSection';
import { ACCOUNT_WORKSPACES_PATH, accountReturnState, useAccountReturn } from './account-return';
import { findListedBrain, openBrainPeople } from './brain-people-link';
import { requestArrivalFocus } from './brain-switch';
import { openWorkspaceSettings, openWorkspaceSettingsById } from './open-workspace-settings';
import { SETTINGS_STORAGE_SECTION } from './settings-sections';
import {
  handleShellAccountAnswer,
  holdShellForAccountExit,
  readShellQuery,
  shellQueries,
} from './shell-data';
import { type ShellWorkspace, shellWorkspaces } from './shell-lists';

export function useAccountDeletionHost() {
  const router = useRouter();
  const accountReturn = useAccountReturn();
  const listedWorkspace = (accountId: string, workspaceId: string) =>
    readShellQuery(shellQueries(accountId).workspaces()).then(
      (page) => shellWorkspaces(page).find((entry) => entry.workspaceId === workspaceId),
      () => undefined,
    );
  const openSettingsIn = (
    workspace: ShellWorkspace | undefined,
    workspaceId: string,
    section: string,
  ): Promise<void> =>
    workspace === undefined
      ? openWorkspaceSettingsById(router, { workspaceId, section })
      : openWorkspaceSettings(router, { workspace: workspace.alias, section });
  const open = async (accountId: string, place: AccountDeletionPlace): Promise<void> => {
    switch (place.kind) {
      case 'account-workspaces':
        requestArrivalFocus(ACCOUNT_WORKSPACES_PATH);
        await router.navigate({
          to: ACCOUNT_WORKSPACES_PATH,
          state: accountReturnState(accountReturn),
        });
        return;
      case 'brain-sharing': {
        const { workspaceId, brainId } = place;
        const workspace = await listedWorkspace(accountId, workspaceId);
        const brain =
          workspace === undefined
            ? undefined
            : await findListedBrain(accountId, workspace, brainId).catch((error: unknown) => {
                console.warn('[account-deletion] brain lookup failed', {
                  workspaceId,
                  brainId,
                  error,
                });
                return undefined;
              });
        if (workspace === undefined || brain === undefined) {
          await openSettingsIn(workspace, workspaceId, SETTINGS_STORAGE_SECTION);
          return;
        }
        await openBrainPeople(router, accountId, workspace, brain).catch((error: unknown) => {
          console.warn('[account-deletion] opening brain sharing failed', {
            workspaceId,
            brainId,
            error,
          });
        });
        return;
      }
      default:
        return place satisfies never;
    }
  };
  return {
    open: (accountId: string, place: AccountDeletionPlace) => void open(accountId, place),
    deleted: leaveDeletedAccount,
    handlesAccountAnswer: handleShellAccountAnswer,
  };
}

async function leaveDeletedAccount(accountId: string): Promise<void> {
  holdShellForAccountExit();
  if ((await signOutBrowser()) === null) await endAccountSession();
  beginCommentDraftSignOut();
  await purgeSignedOutCommentDrafts(accountId);
  window.location.assign(accountDeletedWelcomeHref());
}
