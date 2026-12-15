import { psQuoteArg, shellSingleQuote } from '@inkeep/openknowledge-core/handoff';
import type { RELAYED_FOLDER_METHODS } from '@inkeep/openknowledge-daemon/bindings';
import { z } from 'zod';

export const FOLDER_SYNC_RUNNING_REQUEST = 'folder-sync-running';

export const FOLDER_SYNC_HOLD_REQUEST = 'folder-sync-hold';

export const FOLDER_SYNC_RELEASE_REQUEST = 'folder-sync-release';

export const FolderSyncReleaseReplySchema = z.object({
  syncing: z.boolean(),
  released: z.boolean(),
});

export const FOLDER_SYNC_RELEASE_TIMEOUT_MS = 120_000;

export const FOLDER_SYNC_LINGER_MS = 120_000;

export const FolderSyncRunningReplySchema = z.object({ running: z.boolean() });

export const SAVED_STATE_FOLDER_METHODS: ReadonlySet<unknown> = new Set([
  'unbind',
  'retiredFolders',
] satisfies (typeof RELAYED_FOLDER_METHODS)[number][]);

export const FOLDER_SYNC_NOT_RUNNING =
  'Folder sync is not running now: the app is closed and the icon is off. It runs while the app is open or the icon is on (setting: Show icon). Without the app open, `brains sync_folder` in the CLI runs it for about two minutes after it answers, and `brains sync_folder --watch` until Ctrl-C.';

export const FOLDER_SYNC_NOT_RUNNING_APP_ACCOUNT =
  'Folder sync is not running now: the app is closed and the icon is off. The app is signed in on this computer, so folder sync runs with its account, while the app is open or the icon is on (setting: Show icon). Open the app.';

export const NO_FOLDER_KEPT_IN_STEP =
  'No folder is being kept in step: the app is closed and the icon is off.';

export function commandWord(text: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[\w./:-]+$/.test(text)) return text;
  return platform === 'win32' ? psQuoteArg(text) : shellSingleQuote(text);
}

export function folderNotKeptInStep(
  folder: string,
  cliCommand: string,
  appOwnsSync: boolean,
): string {
  return appOwnsSync
    ? `Synced folder ${folder} is not being kept in step: the app, which syncs it with the account signed in there, is closed and its icon is off (setting: Show icon). Ask the user to open the app.`
    : `Synced folder ${folder} is not being kept in step: the app is closed and the icon is off (setting: Show icon). Run \`${cliCommand} brains sync_folder --op.folder ${commandWord(folder)}\` to sync it now.`;
}
