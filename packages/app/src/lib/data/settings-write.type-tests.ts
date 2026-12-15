import type { BrainSettingsAccess } from './settings-access';
import {
  brainDetailsWrite,
  type UnrevisionedSettingsWrite,
  type WorkspaceDetailsIntent,
  workspaceDetailsWrite,
} from './settings-write';

type BrainDetails = typeof brainDetailsWrite;

export const brainDetailsAsWorkspaceWrite: BrainDetails = {
  ...brainDetailsWrite,
  // @ts-expect-error -- a write's operation belongs to its scope's layer, so a project write cannot declare a workspace operation.
  operation: 'workspaces.update',
};

export const workspaceRenameAsAccountWrite: UnrevisionedSettingsWrite<
  Parameters<typeof workspaceDetailsWrite.resource>[0],
  WorkspaceDetailsIntent,
  Awaited<ReturnType<typeof workspaceDetailsWrite.send>>,
  Awaited<ReturnType<typeof workspaceDetailsWrite.reread>>
> = {
  ...workspaceDetailsWrite,
  // @ts-expect-error -- a workspace write cannot declare an account operation.
  operation: 'me.settings.update',
};

declare const brainAccess: Extract<BrainSettingsAccess, { readonly status: 'known' }>;

export const allowsTheBrainDetailsWrite: boolean = brainAccess.allows(brainDetailsWrite);

// @ts-expect-error -- project access answers only for the project layer's writes.
export const allowsAWorkspaceWrite: boolean = brainAccess.allows(workspaceDetailsWrite);

export const allowsATrashRestore: boolean = brainAccess.allowsAction('brains.trash.restore');

// @ts-expect-error -- a read declares no action, so no decision offers it.
export const allowsATrashList: boolean = brainAccess.allowsAction('brains.trash.list');
