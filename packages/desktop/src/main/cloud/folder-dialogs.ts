import type { BrowserWindow, Dialog } from 'electron';
import type { AppWindowId } from '../app-windows/registry.ts';
import { promptForExistingFolder } from '../dialog-helpers.ts';
import type { MenuTranslator } from '../menu-translator.ts';

export interface DialogParentDeps<W> {
  readonly showing: (brainUrl: string) => readonly AppWindowId[];
  readonly bringToFront: (window: AppWindowId) => void;
  readonly windowOf: (window: AppWindowId) => W | undefined;
}

export function dialogParentFor<W extends { isDestroyed(): boolean }>(
  deps: DialogParentDeps<W>,
): (brainUrl: string) => W | null {
  return (brainUrl) => {
    const [shown] = deps.showing(brainUrl);
    if (shown === undefined) return null;
    deps.bringToFront(shown);
    const win = deps.windowOf(shown);
    return win === undefined || win.isDestroyed() ? null : win;
  };
}

export function createCloudFolderDialogs(deps: {
  readonly dialog: Pick<Dialog, 'showOpenDialog' | 'showMessageBox'>;
  readonly showWindowFor: (brainUrl: string) => BrowserWindow | null;
  readonly translate: () => MenuTranslator;
}) {
  return {
    promptFolder: async (input: { readonly projectUrl: string; readonly defaultPath?: string }) => {
      const parent = deps.showWindowFor(input.projectUrl);
      if (parent === null || parent.isDestroyed()) return null;
      return promptForExistingFolder(
        deps.dialog,
        {
          ...(input.defaultPath === undefined ? {} : { defaultPath: input.defaultPath }),
          errorParent: () => parent,
          translate: deps.translate(),
        },
        parent,
      );
    },
    confirmSeedFolder: confirmCloudSeedFolder,
  };

  async function confirmCloudSeedFolder({
    projectUrl: brainUrl,
    folder,
    projectName: brainName,
  }: {
    projectUrl: string;
    folder: string;
    projectName: string;
  }): Promise<boolean> {
    const parent = deps.showWindowFor(brainUrl);
    if (parent === null || parent.isDestroyed()) return false;
    const { response } = await deps.dialog.showMessageBox(parent, {
      type: 'warning',
      title: 'Upload this folder?',
      message: `Add the existing files in “${brainName}” from this computer?`,
      detail:
        `The cloud brain is empty. All files in ${folder}, including plain text, data files, source code and attachments, will upload and sync unless excluded. ` +
        'Files skipped by ignore rules, credentials files recognized by name (such as .env, .envrc and id_rsa), Git data and local OpenKnowledge state stay on this computer. OpenKnowledge leaves out folders such as node_modules and .worktrees, and agent-folder contents other than recognized skills. Skills in .claude/skills and .agents/skills, for example, upload with their scripts and data files and can include build outputs normally excluded elsewhere. Links to excluded files may not render. ' +
        'If a matching cloud file appears during setup, OpenKnowledge keeps both copies.',
      buttons: ['Upload folder', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    return response === 0;
  }
}
