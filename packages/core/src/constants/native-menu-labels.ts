export const NATIVE_MENU_LABELS = {
  roleAbout: 'About {appName}',
  roleAboutGeneric: 'About',
  roleServices: 'Services',
  roleHide: 'Hide {appName}',
  roleHideOthers: 'Hide Others',
  roleUnhide: 'Show All',
  roleQuit: 'Quit {appName}',
  roleQuitGeneric: 'Quit',
  roleExit: 'Exit',
  roleUndo: 'Undo',
  roleRedo: 'Redo',
  roleCut: 'Cut',
  roleCopy: 'Copy',
  rolePaste: 'Paste',
  roleSelectAll: 'Select All',
  roleReload: 'Reload',
  roleForceReload: 'Force Reload',
  roleToggleDevTools: 'Toggle Developer Tools',
  roleResetZoom: 'Actual Size',
  roleZoomIn: 'Zoom In',
  roleZoomOut: 'Zoom Out',
  roleToggleFullScreen: 'Toggle Full Screen',
  roleMinimize: 'Minimize',
  roleZoom: 'Zoom',
  roleFront: 'Bring All to Front',
  roleCloseWindow: 'Close Window',
  roleClose: 'Close',

  menuFile: 'File',
  menuEdit: 'Edit',
  menuView: 'View',
  menuTerminal: 'Terminal',
  menuWindow: 'Window',
  menuHelp: 'Help',

  recentBrain: 'Recent brain',
  recentFiles: 'Recent files',
  noRecentBrains: 'No recent brains',
  noRecentFiles: 'No recent files',
  clearMenu: 'Clear menu',
  simulateOffline: 'Simulate Offline',

  addToDictionary: 'Add to Dictionary',
  spellingChangeRefused: "Couldn't change spell checking. Try again.",
  spellingChangeUnconfirmed: 'Could not confirm the change. Check the page before trying again.',
  disableSpellCheck: 'Disable Spell Check',
  enableSpellCheck: 'Enable Spell Check',
  lookUpWord: 'Look Up "{word}"',
  searchWithGoogle: 'Search with Google',
  viewInSourceMarkdown: 'View in Source Markdown',

  showInExplorer: 'Show in Explorer',
  openInFileManager: 'Open in file manager',
  openInDefaultApp: 'Open in default app',
  copyLink: 'Copy link',
  updateQuitPostponed: 'Quit postponed',
  updateRetryQuit: 'Try quitting again',
  updateQuitRecoveryHeld:
    'Quitting may install a downloaded update. Cloud sync still has unsaved edits. Restore access to local storage before trying to quit again.',
  updateQuitDrainIncomplete:
    "Quitting may install a downloaded update. Cloud sync shutdown couldn't be verified. Open Settings → Startup and background to check its status. A newer or unverifiable process can keep quitting blocked; resolve that problem before trying again.",
  updateKeepOpen: 'Keep OpenKnowledge open',
  updateSettingsUnreadable:
    "Automatic updates are paused until this device's settings file can be read.",
  updateReadyTitle: 'Update Ready',
  updateReadyMessage: 'OpenKnowledge {version} is downloaded and ready.',
  updateReadyDetail:
    'Quit and restart now to install it, or it installs the next time you quit OpenKnowledge.',
  updateReadyDetailLinux:
    "Quit and restart to install it. You'll be asked for your password to authorize the install. Quitting without restarting doesn't install it.",
  updateReadyQuitAndRestart: 'Quit and Restart',
  updateReadyLater: 'Later',
  updateInstallingDetail: 'OpenKnowledge is already restarting to install it.',
  updateDownloadedTitle: 'Update Downloaded',
  updateDownloadedMessage: 'OpenKnowledge {version} was downloaded.',
  updateDownloadedDetail:
    "It may install the next time you quit OpenKnowledge. If it doesn't, download the latest build from {releasesUrl}.",
  updateDownloadedDetailLinux: 'To install it, download the latest build from {releasesUrl}.',
  chooseFolder: 'Choose folder',
  moveNeedsAttention: 'Move to cloud needs attention',
  moveFolderNotSyncing: "The brain was made, but this folder isn't syncing with it yet.",
  openInCloud: 'Open in cloud',
  reimportDatabaseTitle: 'This brain\u2019s database isn\u2019t on this computer',
  reimportDatabaseDetail:
    'OpenKnowledge keeps each brain\u2019s documents in a database on this computer ({databasePath}), and it can\u2019t find the one this folder was last opened with. This happens when a brain folder is copied or synced from another computer, or when that database was deleted.',
  reimportDatabaseRecovery:
    'Your Markdown files are unchanged. OpenKnowledge can rebuild the database from them. Anything that existed only in the missing database, such as edits that were never written to the files, can\u2019t be recovered.',
  reimportDatabaseConfirm: 'Re-import from Files',
  reimportDatabaseCancel: 'Cancel',
  ossConflict:
    'Quit OpenKnowledge-OSS completely, including the menu bar or tray icon, then reopen with the intended OK_CLOUD_ORIGIN.',
  ossDevice:
    'Set OK_CLOUD_ORIGIN, then quit OpenKnowledge-OSS completely, including the menu bar or tray icon, and reopen to connect Cloud',
  ossDeviceLabel: 'Local brains only',
  ossNeedsStable:
    'Open OpenKnowledge Stable once to move your earlier data, then reopen OpenKnowledge-OSS.',
  retiredHomeHeldTitle: '{appName} can\u2019t finish updating yet',
  retiredHomeHeldDetail:
    'An earlier version of {appName} is still running, so the brains, comments and history on this computer can\u2019t move to this version yet. Nothing was moved. Close the AI tools that use {appName}, quit every other copy of {appName}, then open {appName} again. Still running:',
  retiredHomeFailedDetail:
    '{appName} couldn\u2019t move the brains, comments and history on this computer to this version ({code}). Nothing was lost. Close the AI tools that use {appName}, quit every other copy of {appName}, then open {appName} again.',
  ignoredConfigFolderTitle: 'Git ignores this brain\u2019s settings folder',
  ignoredConfigFolderDetail:
    'Line {line} of {gitignore} ({text}) was added by an early version of OpenKnowledge. It now hides the brain\u2019s shared settings folder from Git. Remove that line to share the settings.',
  linkDestinationFileMessage: 'Open \u201c{name}\u201d from {host}?',
  linkDestinationFolderMessage: 'Open the folder \u201c{name}\u201d from {host}?',
  linkDestinationUnrecognizedFileMessage: 'Open \u201c{name}\u201d from an unfamiliar location?',
  linkDestinationUnrecognizedFolderMessage:
    'Open the folder \u201c{name}\u201d from an unfamiliar location?',
  linkDestinationAlwaysOpen: 'Always open files and folders from {host}',
  linkDestinationOpenFile: 'Open file',
  linkDestinationOpenFolder: 'Open folder',
  linkDestinationCancel: 'Cancel',
} as const satisfies Record<string, string>;

export type NativeMenuLabelKey = keyof typeof NATIVE_MENU_LABELS;
