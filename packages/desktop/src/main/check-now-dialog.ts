import { NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core/constants/native-menu-labels';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import type { CheckNowResult, CheckNowResultResponse } from './auto-updater.ts';
import type { ErrorDialogHost } from './error-dialog.ts';
import type { MenuTranslator } from './menu-translator.ts';

interface CheckNowDialogDeps {
  readonly host: ErrorDialogHost;
  readonly parent: BrowserWindow | null;
  readonly releasesUrl: string;
  readonly productName: string;
  readonly platform: NodeJS.Platform;
  readonly translate: MenuTranslator;
  openExternal(url: string): Promise<void>;
}

export function showCheckNowResultDialog(
  result: CheckNowResult,
  deps: CheckNowDialogDeps,
): undefined | Promise<CheckNowResultResponse> {
  const { host, parent, releasesUrl, translate } = deps;
  const show = (options: MessageBoxOptions) =>
    parent === null ? host.showMessageBox(options) : host.showMessageBox(parent, options);
  const offerManualDownload = (
    options: Pick<MessageBoxOptions, 'title' | 'message' | 'detail'>,
    type: MessageBoxOptions['type'] = 'info',
  ) =>
    show({
      type,
      buttons: ['Download Manually', 'OK'],
      defaultId: 0,
      cancelId: 1,
      ...options,
    }).then(async ({ response }) => {
      if (response === 0) await deps.openExternal(releasesUrl);
      return 'dismiss' as const;
    });
  if (result.kind === 'not-available') {
    void show({
      type: 'info',
      buttons: ['OK'],
      defaultId: 0,
      title: 'Up to Date',
      message: "You're on the latest version of OpenKnowledge.",
      detail: `OpenKnowledge ${result.currentVersion} is the most current version available.`,
    });
  } else if (result.kind === 'release-not-listed') {
    return offerManualDownload({
      title: "Can't Confirm You're Up to Date",
      message: "OpenKnowledge can't tell whether a newer version is available.",
      detail: `You have OpenKnowledge ${result.currentVersion}. No ${deps.productName} release is listed among the newest releases. Choose Download Manually to get the latest version.`,
    });
  } else if (result.kind === 'ready-to-install') {
    switch (result.relaunch) {
      case 'available':
        return show({
          type: 'info',
          buttons: [
            translate(NATIVE_MENU_LABELS.updateReadyQuitAndRestart),
            translate(NATIVE_MENU_LABELS.updateReadyLater),
          ],
          defaultId: 0,
          cancelId: 1,
          title: translate(NATIVE_MENU_LABELS.updateReadyTitle),
          message: translate(NATIVE_MENU_LABELS.updateReadyMessage, {
            version: result.stagedVersion,
          }),
          detail: translate(
            deps.platform === 'linux'
              ? NATIVE_MENU_LABELS.updateReadyDetailLinux
              : result.installOnQuit === 'paused'
                ? NATIVE_MENU_LABELS.updateSettingsUnreadable
                : NATIVE_MENU_LABELS.updateReadyDetail,
          ),
        }).then(({ response }) => (response === 0 ? 'relaunch' : 'dismiss'));
      case 'installing':
        void show({
          type: 'info',
          buttons: ['OK'],
          defaultId: 0,
          title: translate(NATIVE_MENU_LABELS.updateReadyTitle),
          message: translate(NATIVE_MENU_LABELS.updateReadyMessage, {
            version: result.stagedVersion,
          }),
          detail: translate(NATIVE_MENU_LABELS.updateInstallingDetail),
        });
        return undefined;
      case 'not-pending':
        void show({
          type: 'info',
          buttons: ['OK'],
          defaultId: 0,
          title: translate(NATIVE_MENU_LABELS.updateDownloadedTitle),
          message: translate(NATIVE_MENU_LABELS.updateDownloadedMessage, {
            version: result.stagedVersion,
          }),
          detail: translate(
            deps.platform === 'linux'
              ? NATIVE_MENU_LABELS.updateDownloadedDetailLinux
              : NATIVE_MENU_LABELS.updateDownloadedDetail,
            { releasesUrl },
          ),
        });
        return undefined;
      default: {
        const _exhaustive: never = result.relaunch;
        return _exhaustive;
      }
    }
  } else if (result.kind === 'available') {
    if (result.download !== 'background') {
      return offerManualDownload({
        title: 'Update Available',
        message: `OpenKnowledge ${result.latestVersion} is available.`,
        detail: manualOfferDetail(result.download, translate),
      });
    }
    void show({
      type: 'info',
      buttons: ['OK'],
      defaultId: 0,
      title: 'Update Available',
      message: `OpenKnowledge ${result.latestVersion} is available.`,
      detail: `It's downloading in the background. You'll be prompted to relaunch when the install is ready.`,
    });
  } else if (result.kind === 'updater-inactive') {
    void show({
      type: 'info',
      buttons: ['OK'],
      defaultId: 0,
      title: "Updates Aren't Available",
      message: "This copy of OpenKnowledge can't update itself.",
      detail: `Development builds don't receive automatic updates. To update, pull the latest source or download the newest release from ${releasesUrl}.`,
    });
  } else if (result.kind === 'download-failed') {
    return offerManualDownload(
      {
        title: "Couldn't Download the Update",
        message: `OpenKnowledge ${result.latestVersion} couldn't be downloaded.`,
        detail: result.message,
      },
      'warning',
    );
  } else if (result.kind === 'relaunch-failed') {
    void show({
      type: 'warning',
      buttons: ['OK'],
      defaultId: 0,
      title: "Couldn't Restart to Update",
      message:
        result.reason === 'no-longer-pending'
          ? `OpenKnowledge ${result.stagedVersion} is no longer ready to install.`
          : `OpenKnowledge ${result.stagedVersion} couldn't be installed yet.`,
      detail: relaunchFailedDetail(result.reason),
    });
  } else if (result.kind === 'error') {
    return offerManualDownload(
      {
        title: "Couldn't Check for Updates",
        message: "OpenKnowledge couldn't check for updates right now.",
        detail: result.message,
      },
      'warning',
    );
  } else {
    const _exhaustive: never = result;
    return _exhaustive;
  }
  return undefined;
}

function relaunchFailedDetail(
  reason: Extract<CheckNowResult, { kind: 'relaunch-failed' }>['reason'],
): string {
  switch (reason) {
    case 'cloud-recovery-held':
      return 'Cloud sync has unsaved edits. Keep the background process running and restore access to local storage, then choose Check for Updates… to try again.';
    case 'cloud-drain-incomplete':
      return "OpenKnowledge couldn't confirm that Cloud sync stopped, so the update hasn't started. Choose Check for Updates… to try again.";
    case 'no-longer-pending':
      return 'Choose Check for Updates… to look for the latest version.';
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

function manualOfferDetail(
  download: Exclude<Extract<CheckNowResult, { kind: 'available' }>['download'], 'background'>,
  translate: MenuTranslator,
): string | undefined {
  switch (download) {
    case 'manual':
      return 'Automatic updates are turned off, so OpenKnowledge will not download it. Download it from your app\'s download page, or turn on "Download and install updates automatically" in Settings > About & updates.';
    case 'paused':
      return translate(NATIVE_MENU_LABELS.updateSettingsUnreadable);
    case 'unconfirmed':
      return undefined;
    default: {
      const _exhaustive: never = download;
      return _exhaustive;
    }
  }
}
