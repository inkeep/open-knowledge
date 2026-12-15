import {
  type CloudFolderState,
  isCloudFolderSyncStateProblem,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { i18n } from '@lingui/core';
import { plural, t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { useParams, useRouter } from '@tanstack/react-router';
import { FolderOpen, Settings } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useState } from 'react';
import { BrainSettingsLink } from '@/cloud-web/BrainSettingsLink';
import { openBrainSettingsSection } from '@/cloud-web/brain-settings-navigation';
import { SETTINGS_FOLDER_SYNC_SECTION } from '@/cloud-web/settings-sections';
import { FolderLinkIndicator, useSettledFolderLink } from '@/components/FolderLinkIndicator';
import { Button } from '@/components/ui/base-button';
import { buttonVariants } from '@/components/ui/button-variants';
import { getCloudBrain } from '@/lib/brain-capabilities';
import {
  attentionSummary,
  folderNoticeWaiting,
  formatRelative,
  infoRowCopy,
  lossNotices,
  unseenNoticeCount,
  withoutDismissed,
} from '@/lib/cloud-folder-attention';
import { useDismissedCloudFolderIncidents } from '@/lib/cloud-folder-dismissals';
import { holdCopy } from '@/lib/cloud-folder-safety';
import {
  cloudFolderBridgeAvailable,
  settleCloudFolderOpenRequest,
  useCloudFolderOpenRequest,
  useReadableCloudFolderState,
} from '@/lib/cloud-folder-state';
import {
  type FolderLinkStatus,
  type FolderLinkWork,
  type FolderNotFoundCause,
  folderIssueHolds,
  folderLinkOfCloud,
  folderNotFoundExplanation,
  folderStatusLabel,
  liveFolderHeader,
  retryingStuck,
} from '@/lib/folder-link';
import { pauseReasonLabel } from '@/lib/folder-pause';
import { isNoteWindow } from '@/lib/note-window-mode';
import { useCloudFolderOpener } from '@/lib/use-cloud-folder-opener';
import { cloudFolderSettingsTarget } from '@/lib/use-settings-route';
import { cn } from '@/lib/utils';
import { useHeldFolderView } from '@/settings/sections/folder-link-hold';

const ACTIVITY_TICK_MS = 30_000;

function workingLine(state: CloudFolderState, work: FolderLinkWork): string {
  switch (work) {
    case 'starting': {
      const progress = state.progress;
      if (progress === null) return folderStatusLabel({ kind: 'working', work });
      const done = progress.done;
      const total = progress.total;
      return t`Checking ${done} of ${total}`;
    }
    case 'downloading': {
      const progress = state.progress;
      if (progress === null) return folderStatusLabel({ kind: 'working', work });
      const done = progress.done;
      const total = progress.total;
      return t`Downloading ${done} of ${total}`;
    }
    case 'syncing': {
      const pending = state.pending;
      const attention = attentionSummary(state);
      return attention === null ? t`Syncing ${pending}` : t`Syncing ${pending} · ${attention}`;
    }
    case 'repairing': {
      const repairing = retryingStuck(state).length;
      return t`Fixing ${plural(repairing, { one: '# file', other: '# files' })}`;
    }
    case 'waiting-for-open-documents':
      return plural(retryingStuck(state).length, {
        one: 'Waiting for the cloud to open # document',
        other: 'Waiting for the cloud to open # documents',
      });
    case 'waiting-for-cloud':
      return plural(retryingStuck(state).length, {
        one: 'Waiting for the cloud · # file',
        other: 'Waiting for the cloud · # files',
      });
    case 'retrying':
      return plural(retryingStuck(state).length, {
        one: 'Retrying sync for # file',
        other: 'Retrying sync for # files',
      });
    case 'connecting':
    case 'settling':
    case 'checking':
    case 'applying':
      return folderStatusLabel({ kind: 'working', work });
  }
}

function pausedLine(state: CloudFolderState, status: FolderLinkStatus): string {
  const head = folderStatusLabel(status);
  const holds = folderIssueHolds(state);
  const lead = holds[0];
  if (lead !== undefined) {
    const title = holdCopy(lead).title;
    const others = holds.length - 1;
    return others === 0 ? t`${head} · ${title}` : t`${head} · ${title} (+${others} more)`;
  }
  const reason = state.pauseReason;
  if (reason === null) return head;
  const why = pauseReasonLabel(reason);
  return t`${head} · ${why}`;
}

function statusLine(state: CloudFolderState, status: FolderLinkStatus, now: number): string {
  switch (status.kind) {
    case 'in-sync': {
      if (state.lastSyncedAt === null) return folderStatusLabel(status);
      const synced = formatRelative(state.lastSyncedAt, now, i18n.locale);
      return t`In sync · ${synced}`;
    }
    case 'working':
      return workingLine(state, status.work);
    case 'offline':
      return t`Offline. Changes sync when you're back online.`;
    case 'paused':
      return pausedLine(state, status);
    case 'needs-attention':
      return attentionSummary(state) ?? folderStatusLabel(status);
    case 'not-found':
      return folderStatusLabel(status);
    case 'error':
      return state.pauseReason === 'crashed'
        ? pauseReasonLabel(state.pauseReason)
        : folderStatusLabel(status);
  }
}

function statusLineCarriesSummary(status: FolderLinkStatus): boolean {
  return (
    status.kind === 'needs-attention' || (status.kind === 'working' && status.work === 'syncing')
  );
}

function needsYouLine(state: CloudFolderState, status: FolderLinkStatus): string | null {
  const summary = statusLineCarriesSummary(status) ? null : attentionSummary(state);
  if (summary !== null) return summary;
  const loss = lossNotices(state)[0];
  if (loss !== undefined) return infoRowCopy(loss);
  const notices = unseenNoticeCount(state);
  return notices === 0 ? null : newNoticesLine(notices);
}

function newNoticesLine(notices: number): string {
  return plural(notices, {
    one: '# new notice about your files',
    other: '# new notices about your files',
  });
}

function FolderSettingsLink({ close, fix }: { readonly close: () => void; readonly fix: boolean }) {
  const target = cloudFolderSettingsTarget(useParams({ strict: false }));
  if (target === null) return null;
  return (
    <BrainSettingsLink
      section={SETTINGS_FOLDER_SYNC_SECTION}
      className={cn(
        buttonVariants({ variant: fix ? 'default' : 'outline-mono', size: 'sm' }),
        fix && 'self-start',
      )}
      data-testid="cloud-folder-settings"
      onClick={close}
    >
      <Settings aria-hidden="true" />
      {fix ? <Trans>Fix in folder settings</Trans> : <Trans>Folder settings</Trans>}
    </BrainSettingsLink>
  );
}

function FolderNotFound({
  cause,
  close,
}: {
  readonly cause: FolderNotFoundCause;
  readonly close: () => void;
}) {
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-destructive/40 p-2"
      data-testid="cloud-folder-not-found"
    >
      <p className="font-medium text-destructive text-sm" data-testid="cloud-folder-phase">
        {folderStatusLabel({ kind: 'not-found', cause })}
      </p>
      <p className="text-muted-foreground text-sm">{folderNotFoundExplanation(cause)}</p>
      <FolderSettingsLink close={close} fix={true} />
    </div>
  );
}

export function CloudFolderBadge() {
  const brainUrl = getCloudBrain()?.projectUrl ?? null;
  if (brainUrl === null || isNoteWindow() || !cloudFolderBridgeAvailable()) return null;
  return <CloudFolderIndicator key={brainUrl} projectUrl={brainUrl} />;
}

function FolderOpenRequestAnswer({
  projectUrl: brainUrl,
  openPopover,
}: {
  readonly projectUrl: string;
  readonly openPopover: () => void;
}) {
  const router = useRouter();
  const settingsTarget = cloudFolderSettingsTarget(useParams({ strict: false }));
  const answer = useEffectEvent(() => {
    settleCloudFolderOpenRequest(brainUrl);
    if (settingsTarget === null) {
      openPopover();
      return;
    }
    void openBrainSettingsSection(router, SETTINGS_FOLDER_SYNC_SECTION);
  });
  useEffect(() => {
    answer();
  }, []);
  return null;
}

function CloudFolderIndicator({ projectUrl: brainUrl }: { readonly projectUrl: string }) {
  const current = useReadableCloudFolderState(brainUrl);
  const held = useHeldFolderView(brainUrl);
  const reported = held === null ? current : held.state;
  const dismissed = useDismissedCloudFolderIncidents(brainUrl);
  const state = reported == null ? reported : withoutDismissed(reported, dismissed);
  const link = state === undefined ? undefined : folderLinkOfCloud(state);
  const noticeWaiting = state != null && folderNoticeWaiting(state);
  const live = link === undefined ? undefined : liveFolderHeader(link, noticeWaiting);
  const shown = useSettledFolderLink(live);
  const openRequested = useCloudFolderOpenRequest(brainUrl);
  const opener = useCloudFolderOpener(
    brainUrl,
    link === undefined || link.folder === null
      ? ''
      : `${link.status.kind === 'not-found' ? link.status.cause : 'linked'}:${link.folder}`,
  );
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const lossAnnouncementId = useId();
  const noticeDescriptionId = useId();
  if (open && shown === null) {
    setOpen(false);
    opener.clear();
  }

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), ACTIVITY_TICK_MS);
    return () => clearInterval(timer);
  }, [open]);

  const requestAnswer =
    openRequested && state !== undefined ? (
      <FolderOpenRequestAnswer
        projectUrl={brainUrl}
        openPopover={() => {
          if (shown !== null) setOpen(true);
        }}
      />
    ) : null;

  if (state == null || link === undefined || link.folder === null) return requestAnswer;

  const losses = lossNotices(state);
  const unseenNotices = unseenNoticeCount(state);
  const announcement = (
    <p
      id={lossAnnouncementId}
      className="sr-only"
      role="status"
      data-testid="cloud-folder-loss-announcement"
    >
      {losses[0] === undefined ? '' : infoRowCopy(losses[0])}
    </p>
  );
  const status = link.status;
  const notFound = status.kind === 'not-found' ? status.cause : null;
  const needsYou = notFound === null ? needsYouLine(state, status) : null;
  const folder = escapeNameForDisplay(state.folder);

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) opener.clear();
  };
  const close = () => onOpenChange(false);

  return (
    <>
      {requestAnswer}
      {shown === null ? null : (
        <FolderLinkIndicator
          link={shown.link}
          face={shown.face}
          unseen={noticeWaiting}
          open={open}
          onOpenChange={onOpenChange}
          describedBy={
            losses.length > 0
              ? lossAnnouncementId
              : unseenNotices > 0
                ? noticeDescriptionId
                : undefined
          }
          attributes={{ 'data-testid': 'cloud-folder-badge', 'data-phase': state.phase }}
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-muted-foreground text-xs uppercase">
              <Trans>Folder</Trans>
            </span>
            <bdi
              dir="ltr"
              translate="no"
              className="font-mono text-sm break-all"
              title={folder}
              data-testid="cloud-folder-path"
            >
              {folder}
            </bdi>
          </div>
          {notFound === null ? (
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-sm" data-testid="cloud-folder-phase">
                {statusLine(state, status, now)}
              </p>
              {needsYou === null ? null : (
                <p className="text-muted-foreground text-sm" data-testid="cloud-folder-needs-you">
                  {needsYou}
                </p>
              )}
            </div>
          ) : (
            <FolderNotFound cause={notFound} close={close} />
          )}
          {opener.error === null ? null : (
            <p
              role="alert"
              className="text-destructive text-sm"
              data-testid="cloud-folder-open-error"
            >
              {opener.error}
            </p>
          )}
          {notFound !== null ? null : (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline-mono"
                size="sm"
                data-testid="cloud-folder-open"
                onClick={opener.open}
              >
                <FolderOpen aria-hidden="true" />
                <Trans>Open folder</Trans>
              </Button>
              <FolderSettingsLink
                close={close}
                fix={isCloudFolderSyncStateProblem(state.pauseReason)}
              />
            </div>
          )}
        </FolderLinkIndicator>
      )}
      {announcement}
      <span id={noticeDescriptionId} hidden={true}>
        {unseenNotices === 0 ? '' : newNoticesLine(unseenNotices)}
      </span>
    </>
  );
}
