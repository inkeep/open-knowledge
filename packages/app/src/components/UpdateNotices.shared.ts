import { releaseUrlFor } from '@inkeep/openknowledge-core/cloud-constants';
import { MANUAL_CHECK_NOTICE_EXPIRY_MS } from '@inkeep/openknowledge-core/constants/manual-update-check';
import type {
  OkUpdateDownloadProgressInfo,
  OkUpdateRelaunchBlockedReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import type { UpdateBlobMood } from './UpdateBlob';

export function installFailedBody(version: string): MessageDescriptor {
  return msg`Couldn't install version ${version}`;
}

function stillOnBody(version: string): MessageDescriptor {
  return msg`You're still on ${version}.`;
}

export function appendErrorDetail(body: MessageDescriptor, err: unknown) {
  return { body, detail: err instanceof Error ? err.message : undefined };
}

export function updateNoticeText(
  notice: Pick<UpdateNotice, 'body' | 'detail'>,
  translate: (message: MessageDescriptor) => string,
): string {
  const body = translate(notice.body);
  return notice.detail ? `${body}: ${notice.detail}` : body;
}

export function toastABody(version: string): MessageDescriptor {
  return msg`Version ${version} is ready`;
}

export function toastBBody(version: string): MessageDescriptor {
  return msg`Updated to version ${version}`;
}

function downloadingBody(version: string): MessageDescriptor {
  return msg`Downloading version ${version}`;
}

export function toastEBody(currentBuild: string): MessageDescriptor {
  return msg`Your settings and recent brains were saved by a newer build than this one (v${currentBuild}). Reset to defaults to continue.`;
}

type UpdateAction =
  | { kind: 'act' | 'retry'; label: MessageDescriptor; onClick: () => void }
  | {
      kind: 'external';
      label: MessageDescriptor;
      href: string;
      onClick?: never;
      onOpenFailure?: () => void;
      keepOpen?: boolean;
    };

export interface UpdateNotice {
  id: string;
  body: MessageDescriptor;
  detail?: string;
  description?: MessageDescriptor;
  mood?: UpdateBlobMood;
  showsDownloadProgress?: boolean;
  action?: UpdateAction;
  secondaryAction?: UpdateAction;
  onDismiss?: () => void;
  variant?: 'info' | 'error' | 'success';
  priority: number;
  dismissible?: boolean;
  persistent?: boolean;
  readyToInstall?: boolean;
}

export interface ReadyUpdate {
  relaunch: () => void;
}

export type DownloadProgress = OkUpdateDownloadProgressInfo;

function hasPublicReleaseNotes(version: string): boolean {
  return !version.includes('-cloud.');
}

export function pickActiveNotice(notices: readonly UpdateNotice[]): UpdateNotice | null {
  if (notices.length === 0) return null;
  let active = notices[0];
  if (!active) return null;
  for (let i = 1; i < notices.length; i++) {
    const n = notices[i];
    if (n && n.priority < active.priority) active = n;
  }
  return active;
}

const PRIORITY_SCHEMA_INCOMPATIBILITY = 0;
const PRIORITY_STUCK_HINT = 0;
const PRIORITY_RELAUNCH_ERROR = 1;
const PRIORITY_MANUAL_RECOVERY = 2;
const PRIORITY_RELAUNCH_IN_PROGRESS = 3;
const PRIORITY_MANUAL_CHECK = 4;
const PRIORITY_UPDATE_DOWNLOADED = 5;
const PRIORITY_WHATS_NEW = 6;

const UPDATE_CHECKING_NOTICE_ID = 'update-checking';

const MANUAL_CHECK_AUTO_DISMISS_MS = MANUAL_CHECK_NOTICE_EXPIRY_MS;

type InstallFailureRecovery = { noticeId: string; restore: () => void };

type AddNoticeFn = (notice: UpdateNotice) => void;

type DismissNoticeFn = (id: string) => void;

export function attachUpdateSubscribers(
  bridge: OkDesktopBridge,
  addNotice: AddNoticeFn,
  dismissNotice: DismissNoticeFn = () => {},
  manualCheckAutoDismissMs: number = MANUAL_CHECK_AUTO_DISMISS_MS,
  onReadyUpdate: (ready: ReadyUpdate | null) => void = () => {},
  onDownloadProgress: (progress: DownloadProgress | null) => void = () => {},
): () => void {
  const unsubscribers: Array<() => void> = [];
  let relaunchPending: { recovery: InstallFailureRecovery | undefined } | null = null;
  let downloadedVersion: string | null | undefined;
  let manualRecovery: InstallFailureRecovery | undefined;
  let manualCheckAutoDismissTimer: ReturnType<typeof setTimeout> | null = null;
  let gettingLatest = false;
  let downloadingVersion: string | null = null;

  const downloadedNoticeId = 'update-downloaded';
  const noLongerPendingNoticeId = 'update-no-longer-pending';
  const manualCheckNoticeId = UPDATE_CHECKING_NOTICE_ID;

  const eligibleRecovery = (
    candidate: InstallFailureRecovery | undefined = manualRecovery,
  ): InstallFailureRecovery | undefined => (candidate === manualRecovery ? candidate : undefined);

  const setDownloadedVersion = (version: string | null | undefined): void => {
    const was = typeof downloadedVersion === 'string' ? downloadedVersion : null;
    const next = typeof version === 'string' ? version : null;
    downloadedVersion = version;
    if (was === next) return;
    onReadyUpdate(next === null ? null : { relaunch: () => requestRelaunch(next) });
  };

  const dismissProgressNotice = (): void => {
    gettingLatest = false;
    downloadingVersion = null;
    dismissNotice(downloadedNoticeId);
  };

  const invalidateRecovery = (): void => {
    if (manualRecovery) dismissNotice(manualRecovery.noticeId);
    manualRecovery = undefined;
  };

  const armReadyNotice = (): void => {
    if (relaunchPending || typeof downloadedVersion !== 'string') return;
    const version = downloadedVersion;
    addNotice({
      persistent: true,
      id: downloadedNoticeId,
      body: toastABody(version),
      description: msg`Relaunch to finish.`,
      mood: 'hop',
      priority: PRIORITY_UPDATE_DOWNLOADED,
      readyToInstall: true,
      onDismiss: () => {
        bridge.update.dismissDownloaded(version).catch((err: unknown) => {
          console.warn('[update-notice] dismissing the ready-to-install card failed', err);
        });
      },
      action: {
        kind: 'act',
        label: msg`Relaunch`,
        onClick: () => requestRelaunch(version),
      },
      ...(hasPublicReleaseNotes(version) && {
        secondaryAction: {
          kind: 'external',
          label: msg`What's new`,
          href: releaseUrlFor(version),
          keepOpen: true,
        },
      }),
    });
  };

  const showBlockedNotice = (
    version: string,
    reason: OkUpdateRelaunchBlockedReason | 'settings-unreadable',
    recovery?: InstallFailureRecovery,
  ): void => {
    const id = `relaunch-error-${version}`;
    addNotice({
      persistent: true,
      id,
      body:
        reason === 'settings-unreadable'
          ? msg`Automatic updates are paused until this device's settings file can be read.`
          : reason === 'cloud-recovery-held'
            ? msg`Couldn't install the update while Cloud sync has unsaved edits. Keep the background process running and restore access to local storage before trying again.`
            : msg`Couldn't confirm that Cloud sync stopped. The update hasn't started. Try again.`,
      variant: 'error',
      priority: PRIORITY_RELAUNCH_ERROR,
      action: {
        kind: 'retry',
        label: msg`Try again`,
        onClick: () => requestRelaunch(version, recovery),
      },
    });
  };

  const requestRelaunch = (version: string, recovery?: InstallFailureRecovery): void => {
    if (relaunchPending) return;
    const attempt = { recovery: eligibleRecovery(recovery) };
    relaunchPending = attempt;
    dismissNotice(`relaunch-error-${version}`);
    dismissNotice(attempt.recovery?.noticeId ?? `install-failed-${version}`);
    addNotice({
      id: downloadedNoticeId,
      body: msg`Relaunching to update…`,
      description: msg`Back in a few seconds.`,
      mood: 'sleep',
      priority: PRIORITY_RELAUNCH_IN_PROGRESS,
      dismissible: false,
    });
    const failed = () => {
      const recovery = eligibleRecovery(attempt.recovery);
      const failedVersion = downloadedVersion ?? version;
      dismissProgressNotice();
      recovery?.restore();
      armReadyNotice();
      addNotice({
        persistent: true,
        id: `relaunch-error-${failedVersion}`,
        body: msg`Couldn't start the update. Try again.`,
        variant: 'error',
        priority: PRIORITY_RELAUNCH_ERROR,
        action: {
          kind: 'retry',
          label: msg`Try again`,
          onClick: () => requestRelaunch(failedVersion, recovery),
        },
      });
    };
    bridge.update.relaunchNow().then(
      (result) => {
        if (relaunchPending !== attempt) return;
        const recovery = eligibleRecovery(attempt.recovery);
        if (result.ok) {
          dismissProgressNotice();
          if (result.status === 'installing') return;
          relaunchPending = null;
          if (result.status === 'not-pending') {
            setDownloadedVersion(null);
            invalidateRecovery();
          } else {
            recovery?.restore();
            armReadyNotice();
          }
          return;
        }
        if (result.reason === 'already-installing') return;
        relaunchPending = null;
        dismissProgressNotice();
        showBlockedNotice(downloadedVersion ?? version, result.reason, recovery);
        recovery?.restore();
        armReadyNotice();
      },
      () => {
        if (relaunchPending !== attempt) return;
        relaunchPending = null;
        failed();
      },
    );
  };

  unsubscribers.push(
    bridge.onUpdateDownloaded(({ version }) => {
      setDownloadedVersion(version);
      const noticeId = downloadedNoticeId;
      if (version === null) {
        invalidateRecovery();
        if (!relaunchPending) dismissNotice(noticeId);
        return;
      }
      dismissNotice(noLongerPendingNoticeId);
      if (!relaunchPending) {
        gettingLatest = false;
        downloadingVersion = null;
      }
      armReadyNotice();
    }),
  );

  unsubscribers.push(
    bridge.onUpdateRelaunching(() => {
      gettingLatest = false;
      downloadingVersion = null;
      addNotice({
        id: downloadedNoticeId,
        body: msg`Relaunching to update…`,
        description: msg`Back in a few seconds.`,
        mood: 'sleep',
        priority: PRIORITY_RELAUNCH_IN_PROGRESS,
        dismissible: false,
      });
    }),
  );

  unsubscribers.push(
    bridge.onUpdateFetchingLatest(() => {
      gettingLatest = true;
      downloadingVersion = null;
      onDownloadProgress(null);
      addNotice({
        id: downloadedNoticeId,
        body: msg`Getting the latest version…`,
        mood: 'look',
        priority: PRIORITY_RELAUNCH_IN_PROGRESS,
        dismissible: false,
      });
    }),
  );

  unsubscribers.push(
    bridge.onUpdateDownloadProgress(({ version, percent }) => {
      if (!gettingLatest) return;
      onDownloadProgress({ version, percent });
      if (downloadingVersion === version) return;
      downloadingVersion = version;
      addNotice({
        id: downloadedNoticeId,
        body: downloadingBody(version),
        showsDownloadProgress: true,
        priority: PRIORITY_RELAUNCH_IN_PROGRESS,
        dismissible: false,
      });
    }),
  );

  unsubscribers.push(
    bridge.onUpdateRelaunchFailed(({ version, message, downloadUrl, dismissPending, reason }) => {
      if (
        downloadUrl &&
        !dismissPending &&
        reason !== 'no-longer-pending' &&
        downloadedVersion === null
      )
        setDownloadedVersion(undefined);
      if (dismissPending || reason === 'no-longer-pending') {
        setDownloadedVersion(null);
        invalidateRecovery();
      }
      const recovery = eligibleRecovery();
      relaunchPending = null;
      dismissProgressNotice();
      armReadyNotice();
      if (
        reason === 'cloud-recovery-held' ||
        reason === 'cloud-drain-incomplete' ||
        reason === 'settings-unreadable'
      ) {
        showBlockedNotice(version, reason, recovery);
        recovery?.restore();
        return;
      }
      if (reason === 'no-longer-pending') {
        addNotice({
          persistent: true,
          id: noLongerPendingNoticeId,
          body: msg`This update is no longer ready to install.`,
          priority: PRIORITY_RELAUNCH_ERROR,
          action: {
            kind: 'act',
            label: msg`Check for updates`,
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
      if (downloadUrl && !dismissPending) {
        invalidateRecovery();
        const failedId = `install-failed-${version}`;
        const offeredRecovery: InstallFailureRecovery = {
          noticeId: failedId,
          restore: () => armFailedNotice(),
        };
        const armFailedNotice = (description?: MessageDescriptor): void => {
          addNotice({
            persistent: true,
            id: failedId,
            body: installFailedBody(version),
            description: description ?? stillOnBody(bridge.appVersion),
            variant: 'error',
            priority: PRIORITY_MANUAL_RECOVERY,
            action: {
              kind: 'retry',
              label: msg`Try again`,
              onClick: () => requestRelaunch(version, offeredRecovery),
            },
            secondaryAction: {
              kind: 'external',
              label: msg`Download`,
              href: downloadUrl,
              onOpenFailure: () => armFailedNotice(msg`Couldn't open the link.`),
            },
          });
        };
        manualRecovery = offeredRecovery;
        armFailedNotice();
        return;
      }
      const failure = msg`Relaunch failed — please restart manually`;
      addNotice({
        id: `relaunch-error-${version}`,
        body: failure,
        detail: message,
        variant: 'error',
        priority: PRIORITY_RELAUNCH_ERROR,
      });
      recovery?.restore();
    }),
  );

  unsubscribers.push(
    bridge.onWhatsNew(({ version, releaseUrl }) => {
      const noticeId = `whats-new-${version}`;
      addNotice({
        id: noticeId,
        body: toastBBody(version),
        action: { kind: 'external', label: msg`What's new`, href: releaseUrl },
        mood: 'done',
        variant: 'success',
        priority: PRIORITY_WHATS_NEW,
        onDismiss: () => {
          void bridge.update.dismissWhatsNew(version);
        },
      });
    }),
  );

  unsubscribers.push(
    bridge.onWhatsNewDismissed(({ version }) => {
      dismissNotice(`whats-new-${version}`);
    }),
  );

  unsubscribers.push(
    bridge.onUpdateStuckHint(({ downloadUrl }) => {
      addNotice({
        persistent: true,
        id: 'update-stuck-hint',
        body: msg`Updates paused`,
        priority: PRIORITY_STUCK_HINT,
        action: { kind: 'external', label: msg`Download`, href: downloadUrl },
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
        body: msg`Checking for updates…`,
        mood: 'look',
        priority: PRIORITY_MANUAL_CHECK,
        dismissible: false,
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
    relaunchPending = null;
    manualRecovery = undefined;
    for (const off of unsubscribers) off();
    if (manualCheckAutoDismissTimer !== null) clearTimeout(manualCheckAutoDismissTimer);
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
  const showNotice = (content: Pick<UpdateNotice, 'body' | 'detail'>, variant?: 'error'): void => {
    addNotice({
      persistent: true,
      id: noticeId,
      ...content,
      variant,
      priority: PRIORITY_SCHEMA_INCOMPATIBILITY,
      action: {
        kind: 'act',
        label: msg`Reset to defaults`,
        onClick: () => {
          bridge.state.resetIncompatible().then(
            () => dismissNotice(noticeId),
            (err: unknown) =>
              showNotice(
                appendErrorDetail(msg`Recovery action failed — please try again`, err),
                'error',
              ),
          );
        },
      },
    });
  };
  showNotice({ body: toastEBody(diagnostic.currentBuild) });
}
