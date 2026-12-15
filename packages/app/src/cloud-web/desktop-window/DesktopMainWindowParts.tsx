import { BackgroundProcessMessage } from './background-process-message';
import { useKeptFilesNotice } from './kept-files-notice';
import { NewBrainDialogHost } from './NewBrainDialogHost';
import { OpenFolderDialogHost } from './OpenFolderDialogHost';
import { WindowReporter } from './WindowReporter';

export function DesktopMainWindowParts() {
  useKeptFilesNotice();
  return (
    <>
      <WindowReporter />
      <NewBrainDialogHost />
      <OpenFolderDialogHost />
      <BackgroundProcessMessage />
    </>
  );
}
