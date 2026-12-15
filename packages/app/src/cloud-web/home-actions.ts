import { brainCan } from '@/lib/brain-capabilities';
import { type CatalogWorkspace, inviteOffered } from '@/lib/cloud-brain-catalog';
import type { OpenFolderDestination } from './desktop-window/open-folder';
import type { ShellBrain } from './shell-lists';

type WorkspaceRights = Pick<
  CatalogWorkspace,
  'canCreateBrains' | 'atBrainLimit' | 'canInviteMembers' | 'kind'
>;

interface HomeActionsShown {
  readonly newFile: boolean;
  readonly newBrain: boolean;
  readonly openFolder: boolean;
  readonly invite: boolean;
}

export function acceptsNewFiles(brain: Pick<ShellBrain, 'capabilities'>): boolean {
  return brain.capabilities !== undefined && brainCan(brain.capabilities, 'edit');
}

export function homeActionsShown(
  brains: readonly Pick<ShellBrain, 'capabilities'>[],
  workspace: WorkspaceRights | null,
  desktopMainWindow = false,
): HomeActionsShown {
  return {
    newFile: brains.some(acceptsNewFiles),
    newBrain: workspace?.canCreateBrains === true || workspace?.atBrainLimit === true,
    openFolder: desktopMainWindow && workspace?.canCreateBrains === true,
    invite: workspace !== null && inviteOffered(workspace),
  };
}

export function openFolderInto(
  workspace: Pick<CatalogWorkspace, 'workspaceId' | 'name' | 'kind'>,
): OpenFolderDestination {
  return {
    kind: 'workspace',
    workspaceId: workspace.workspaceId,
    workspaceName: workspace.name,
    workspaceKind: workspace.kind === 'personal' ? 'personal' : 'team',
  };
}
