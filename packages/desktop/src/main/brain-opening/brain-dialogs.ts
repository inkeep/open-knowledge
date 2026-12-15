import { NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core/constants/native-menu-labels';
import type { BrowserWindow, Dialog } from 'electron';
import { promptForExistingFolder } from '../dialog-helpers.ts';
import type { MenuTranslator } from '../menu-translator.ts';
import type { ShellWindowId } from '../window-states/window-states.ts';

export interface BrainDialogsDeps {
  readonly dialog: Pick<Dialog, 'showOpenDialog' | 'showMessageBox' | 'showErrorBox'>;
  readonly translate: () => MenuTranslator;
  readonly parentOf: (window: ShellWindowId) => BrowserWindow | null;
}

export interface BrainDialogs {
  pickFolder(window: ShellWindowId, startAt: string | undefined): Promise<string | null>;
  confirmReimport(
    window: ShellWindowId,
    input: { readonly folder: string; readonly databasePath: string },
  ): Promise<boolean>;
}

export function createBrainDialogs(deps: BrainDialogsDeps): BrainDialogs {
  return {
    pickFolder(window, startAt) {
      const parent = deps.parentOf(window);
      return promptForExistingFolder(
        deps.dialog,
        {
          errorParent: () => deps.parentOf(window),
          translate: deps.translate(),
          ...(startAt === undefined ? {} : { defaultPath: startAt }),
        },
        parent ?? undefined,
      );
    },
    async confirmReimport(window, { folder, databasePath }) {
      const translate = deps.translate();
      const title = translate(NATIVE_MENU_LABELS.reimportDatabaseTitle);
      const options = {
        type: 'warning' as const,
        title,
        message: title,
        detail: [
          folder,
          translate(NATIVE_MENU_LABELS.reimportDatabaseDetail, { databasePath }),
          translate(NATIVE_MENU_LABELS.reimportDatabaseRecovery),
        ].join('\n\n'),
        buttons: [
          translate(NATIVE_MENU_LABELS.reimportDatabaseConfirm),
          translate(NATIVE_MENU_LABELS.reimportDatabaseCancel),
        ],
        defaultId: 0,
        cancelId: 1,
      };
      const parent = deps.parentOf(window);
      const { response } =
        parent === null
          ? await deps.dialog.showMessageBox(options)
          : await deps.dialog.showMessageBox(parent, options);
      return response === 0;
    },
  };
}
