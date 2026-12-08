import { MANUAL_CHECK_NOTICE_EXPIRY_MS } from '@inkeep/open-knowledge-core/constants/manual-update-check';
import { t } from '@lingui/core/macro';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';

export const TOAST_A_ACTION = 'Relaunch';
export const TOAST_B_ACTION = 'Release notes';
export const TOAST_C_BODY = 'Updates paused';
export const TOAST_C_ACTION = 'Download';
export const TOAST_E_ACTION_RESET = 'Reset to defaults';

export const TOAST_A_PROGRESS_BODY = 'Relaunching to install the update…';

export const TOAST_A_FETCHING_LATEST_BODY = 'Getting the latest version…';

export const TOAST_A_ERROR_BODY = 'Relaunch failed — please restart manually';

export function installFailedBody(version: string): string {
  return `Update to ${version} didn't install.`;
}
export const INSTALL_FAILED_RETRY_ACTION = 'Retry';
export const INSTALL_FAILED_DOWNLOAD_ACTION = 'Download manually';

export const TOAST_E_ERROR_BODY = 'Recovery action failed — please try again';

export function appendErrorDetail(base: string, err: unknown): string {
  const detail = err instanceof Error && err.message ? err.message : '';
  return detail ? `${base}: ${detail}` : base;
}

export function toastABody(version: string): string {
  return `Version ${version} ready to install`;
}

export function toastBBody(version: string): string {
  return `Updated to Version ${version}`;
}

export function toastEBody(currentBuild: string): string {
  return `Your settings and recent projects were saved by a newer build than this one (v${currentBuild}). Reset to defaults to continue.`;
}

export interface UpdateNotice {
  id: string;
  body: string;
  action?: { label: string; onClick: () => void };
  secondaryAction?: { label: string; onClick: () => void };
  onDismiss?: () => void;
  variant?: 'info' | 'error' | 'success';
  priority: number;
  whatsNew?: { version: string; releaseUrl: string };
  combinedSubscribe?: boolean;
  dismissible?: boolean;
}

const PRIORITY_SCHEMA_INCOMPATIBILITY = 0;
const PRIORITY_STUCK_HINT = 0;
const PRIORITY_RELAUNCH_ERROR = 1;
const PRIORITY_RELAUNCH_IN_PROGRESS = 2;
const PRIORITY_MANUAL_CHECK = 3;
const PRIORITY_UPDATE_DOWNLOADED = 4;
const PRIORITY_WHATS_NEW = 5;

export const UPDATE_CHECKING_NOTICE_ID = 'update-checking';

export const WHATS_NEW_AUTO_DISMISS_MS = 60_000;
const MANUAL_CHECK_AUTO_DISMISS_MS = MANUAL_CHECK_NOTICE_EXPIRY_MS;

type AddNoticeFn = (notice: UpdateNotice) => void;

type DismissNoticeFn = (id: string) => void;

export interface V1CornerCardSignal {
  readonly isUp: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
}

const NO_V1_CORNER_CARD: V1CornerCardSignal = {
  isUp: () => false,
  subscribe: () => () => {},
};

export function attachUpdateSubscribers(
  bridge: OkDesktopBridge,
  addNotice: AddNoticeFn,
  dismissNotice: DismissNoticeFn = () => {},
  autoDismissMs: number = WHATS_NEW_AUTO_DISMISS_MS,
  subscribeCombined: {
    isEligible: (version: string) => boolean;
    onShown: (version: string) => void;
  } = { isEligible: () => false, onShown: () => {} },
  manualCheckAutoDismissMs: number = MANUAL_CHECK_AUTO_DISMISS_MS,
  v1CornerCard: V1CornerCardSignal = NO_V1_CORNER_CARD,
): () => void {
  const unsubscribers: Array<() => void> = [];
  const autoDismissTimers = new Set<ReturnType<typeof setTimeout>>();
  const postUpdateWithdrawals = new Map<string, () => void>();
  let manualCheckAutoDismissTimer: ReturnType<typeof setTimeout> | null = null;

  const downloadedNoticeId = 'update-downloaded';
  const noLongerPendingNoticeId = 'update-no-longer-pending';
  const manualCheckNoticeId = UPDATE_CHECKING_NOTICE_ID;

  unsubscribers.push(
    bridge.onUpdateDownloaded(({ version }) => {
      const noticeId = downloadedNoticeId;
      if (version === null) {
        dismissNotice(noticeId);
        return;
      }
      dismissNotice(noLongerPendingNoticeId);

      const armReadyNotice = () => {
        addNotice({
          id: noticeId,
          body: toastABody(version),
          priority: PRIORITY_UPDATE_DOWNLOADED,
          onDismiss: () => {
            bridge.update.dismissDownloaded(version).catch((err: unknown) => {
              console.warn('[update-notice] dismissing the ready-to-install card failed', err);
            });
          },
          action: {
            label: TOAST_A_ACTION,
            onClick: () => {
              addNotice({
                id: noticeId,
                body: TOAST_A_PROGRESS_BODY,
                priority: PRIORITY_RELAUNCH_IN_PROGRESS,
                dismissible: false,
              });
              bridge.update.relaunchNow().then(
                () => {
                  dismissNotice(noticeId);
                },
                (err: unknown) => {
                  armReadyNotice();
                  addNotice({
                    id: `relaunch-error-${version}`,
                    body: appendErrorDetail(TOAST_A_ERROR_BODY, err),
                    variant: 'error',
                    priority: PRIORITY_RELAUNCH_ERROR,
                  });
                },
              );
            },
          },
        });
      };

      armReadyNotice();
    }),
  );

  unsubscribers.push(
    bridge.onUpdateRelaunching(() => {
      addNotice({
        id: downloadedNoticeId,
        body: TOAST_A_PROGRESS_BODY,
        priority: PRIORITY_RELAUNCH_IN_PROGRESS,
        dismissible: false,
      });
    }),
  );

  unsubscribers.push(
    bridge.onUpdateFetchingLatest(() => {
      addNotice({
        id: downloadedNoticeId,
        body: TOAST_A_FETCHING_LATEST_BODY,
        priority: PRIORITY_RELAUNCH_IN_PROGRESS,
        dismissible: false,
      });
    }),
  );

  unsubscribers.push(
    bridge.onUpdateRelaunchFailed(({ version, message, downloadUrl, dismissPending, reason }) => {
      if (dismissPending) dismissNotice(downloadedNoticeId);
      if (reason === 'no-longer-pending') {
        addNotice({
          id: noLongerPendingNoticeId,
          body: t`This update is no longer ready to install.`,
          priority: PRIORITY_RELAUNCH_ERROR,
          action: {
            label: t`Check for updates`,
            onClick: () => {
              dismissNotice(noLongerPendingNoticeId);
              bridge.update.checkNow().catch((err: unknown) => {
                console.warn(
                  '[update-notice] check-for-updates from no-longer-pending rejected',
                  err,
                );
              });
            },
          },
        });
        return;
      }
      if (downloadUrl) {
        const failedId = `install-failed-${version}`;
        const armFailedNotice = (): void => {
          addNotice({
            id: failedId,
            body: installFailedBody(version),
            variant: 'error',
            priority: PRIORITY_RELAUNCH_ERROR,
            action: {
              label: INSTALL_FAILED_RETRY_ACTION,
              onClick: () => {
                bridge.update.relaunchNow().then(
                  () => {
                    dismissNotice(failedId);
                  },
                  (err: unknown) => {
                    console.warn('[update-notice] install-failed retry rejected', err);
                    armFailedNotice();
                  },
                );
              },
            },
            secondaryAction: {
              label: INSTALL_FAILED_DOWNLOAD_ACTION,
              onClick: () => {
                void bridge.shell.openExternal(downloadUrl);
              },
            },
          });
        };
        armFailedNotice();
        return;
      }
      addNotice({
        id: `relaunch-error-${version}`,
        body: message ? `${TOAST_A_ERROR_BODY}: ${message}` : TOAST_A_ERROR_BODY,
        variant: 'error',
        priority: PRIORITY_RELAUNCH_ERROR,
      });
    }),
  );

  unsubscribers.push(
    bridge.onWhatsNew(({ version, releaseUrl }) => {
      if (v1CornerCard.isUp()) {
        void bridge.update.dismissWhatsNew(version);
        return;
      }
      if (subscribeCombined.isEligible(version)) {
        const combinedNoticeId = `whats-new-combined-${version}`;
        subscribeCombined.onShown(version);
        addNotice({
          id: combinedNoticeId,
          body: toastBBody(version),
          variant: 'success',
          priority: PRIORITY_WHATS_NEW,
          combinedSubscribe: true,
          whatsNew: { version, releaseUrl },
          action: {
            label: TOAST_B_ACTION,
            onClick: () => {
              void bridge.shell.openExternal(releaseUrl);
            },
          },
        });
        postUpdateWithdrawals.set(combinedNoticeId, () => {
          dismissNotice(combinedNoticeId);
        });
        void bridge.update.dismissWhatsNew(version);
        return;
      }

      const noticeId = `whats-new-${version}`;
      addNotice({
        id: noticeId,
        body: toastBBody(version),
        variant: 'success',
        priority: PRIORITY_WHATS_NEW,
        action: {
          label: TOAST_B_ACTION,
          onClick: () => {
            void bridge.shell.openExternal(releaseUrl);
          },
        },
        onDismiss: () => {
          postUpdateWithdrawals.delete(noticeId);
          void bridge.update.dismissWhatsNew(version);
        },
      });
      const dismissAndReport = () => {
        clearTimeout(timer);
        autoDismissTimers.delete(timer);
        postUpdateWithdrawals.delete(noticeId);
        dismissNotice(noticeId);
        void bridge.update.dismissWhatsNew(version);
      };
      const timer = setTimeout(dismissAndReport, autoDismissMs);
      autoDismissTimers.add(timer);
      postUpdateWithdrawals.set(noticeId, dismissAndReport);
    }),
  );

  unsubscribers.push(
    bridge.onWhatsNewDismissed(({ version }) => {
      postUpdateWithdrawals.delete(`whats-new-${version}`);
      dismissNotice(`whats-new-${version}`);
    }),
  );

  unsubscribers.push(
    v1CornerCard.subscribe(() => {
      if (!v1CornerCard.isUp()) return;
      const withdrawals = [...postUpdateWithdrawals.values()];
      postUpdateWithdrawals.clear();
      for (const withdraw of withdrawals) withdraw();
    }),
  );

  unsubscribers.push(
    bridge.onUpdateStuckHint(({ downloadUrl }) => {
      addNotice({
        id: 'update-stuck-hint',
        body: TOAST_C_BODY,
        priority: PRIORITY_STUCK_HINT,
        action: {
          label: TOAST_C_ACTION,
          onClick: () => {
            void bridge.shell.openExternal(downloadUrl);
          },
        },
      });
    }),
  );

  unsubscribers.push(
    bridge.onUpdateManualCheck(({ phase }) => {
      if (phase === 'settled') {
        if (manualCheckAutoDismissTimer !== null) {
          clearTimeout(manualCheckAutoDismissTimer);
          manualCheckAutoDismissTimer = null;
        }
        dismissNotice(manualCheckNoticeId);
        return;
      }
      if (manualCheckAutoDismissTimer !== null) clearTimeout(manualCheckAutoDismissTimer);
      addNotice({
        id: manualCheckNoticeId,
        body: t`Checking for updates…`,
        priority: PRIORITY_MANUAL_CHECK,
      });
      manualCheckAutoDismissTimer = setTimeout(() => {
        manualCheckAutoDismissTimer = null;
        console.warn('[update-notice] manual check notice expired without settled', {
          ms: manualCheckAutoDismissMs,
        });
        dismissNotice(manualCheckNoticeId);
      }, manualCheckAutoDismissMs);
    }),
  );

  return () => {
    for (const off of unsubscribers) off();
    if (manualCheckAutoDismissTimer !== null) clearTimeout(manualCheckAutoDismissTimer);
    for (const timer of autoDismissTimers) clearTimeout(timer);
    autoDismissTimers.clear();
  };
}

type SchemaIncompatibilityDiagnostic = NonNullable<
  Awaited<ReturnType<OkDesktopBridge['state']['query']>>['schemaIncompatibility']
>;

export function addSchemaIncompatibilityNotice(
  bridge: OkDesktopBridge,
  diagnostic: SchemaIncompatibilityDiagnostic,
  addNotice: AddNoticeFn,
  dismissNotice: DismissNoticeFn = () => {},
): void {
  const noticeId = `schema-incompatibility-${diagnostic.persistedSchemaVersion}`;
  const errorId = `schema-incompatibility-error-${diagnostic.persistedSchemaVersion}`;
  const reportError = (err: unknown) => {
    dismissNotice(noticeId);
    addNotice({
      id: errorId,
      body: appendErrorDetail(TOAST_E_ERROR_BODY, err),
      variant: 'error',
      priority: PRIORITY_SCHEMA_INCOMPATIBILITY,
    });
  };
  addNotice({
    id: noticeId,
    body: toastEBody(diagnostic.currentBuild),
    priority: PRIORITY_SCHEMA_INCOMPATIBILITY,
    action: {
      label: TOAST_E_ACTION_RESET,
      onClick: () => {
        bridge.state.resetIncompatible().then(() => {
          dismissNotice(noticeId);
        }, reportError);
      },
    },
  });
}
