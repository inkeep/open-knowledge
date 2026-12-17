import {
  type CloudFolderSafety,
  type CloudFolderSafetyHold,
  cloudFolderGitPause,
  folderSyncNeedsAppUpdate,
  folderSyncOutcomeWaitsForAppUpdate,
  hasHoldBesideAppUpdate,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, Suspense, useId, useReducer, useState } from 'react';
import { SyncBranchesInsteadLabel } from '@/components/folder-sync/folder-sync-copy';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import { TextLink } from '@/components/ui/text-link';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { reviewSummaryParts } from '@/lib/cloud-folder-review';
import {
  type CloudFolderHoldAction,
  holdCopy,
  holdDetailLines,
  safetyNoticeHolds,
} from '@/lib/cloud-folder-safety';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { cn } from '@/lib/utils';
import { CloudFolderBranchesDialog } from './CloudFolderBranchDialog';
import {
  QUIET_SAFETY_PANEL,
  type ReviewLoad,
  reviewLoadFor,
  transitionSafetyPanel,
} from './cloud-folder-safety-panel-state';

const CloudFolderReviewDialog = lazyWithPreload(() =>
  import('./CloudFolderReviewDialog').then((mod) => ({ default: mod.CloudFolderReviewDialog })),
);

function preloadReviewDialog(): void {
  void CloudFolderReviewDialog.preload();
}

export type CloudFolderReviewAction = (hold: CloudFolderSafetyHold) => ReactNode;

function ReviewSummaryLine({ safety }: { safety: CloudFolderSafety }) {
  const { t } = useLingui();
  const review = safety.review ?? null;
  const counts = review?.counts ?? null;
  if (review === null || counts === null) return null;
  const summary =
    review.zeroChange === true
      ? t`No local changes to apply`
      : reviewSummaryParts(counts, t)
          .map((part) => part.text)
          .join(' · ');
  if (summary === '' && review.stale !== true) return null;
  return (
    <span className="text-xs" data-testid="cloud-folder-hold-review-summary">
      {summary}
      {review.stale === true ? (
        <span>{` ${t`(out of date; open the review to update it)`}`}</span>
      ) : null}
    </span>
  );
}

function ReviewLoadFailure({ id }: { id: string }) {
  const { t } = useLingui();
  const copy = chunkLoadCopy();
  return (
    <div
      id={id}
      role="alert"
      className="flex flex-col gap-1 text-xs"
      data-testid="cloud-folder-review-load-error"
    >
      <p className="text-destructive">{copy.title}</p>
      <p className="text-muted-foreground">{copy.summary}</p>
      <Button
        variant="outline-mono"
        size="sm"
        className="self-start"
        onClick={() => window.location.reload()}
      >
        {t`Reload`}
      </Button>
    </div>
  );
}

function heldCheckedOutBranches(hold: CloudFolderSafetyHold): string[] {
  return [
    ...new Set(
      cloudFolderGitPause(hold)?.pauses.flatMap(({ checkedOutBranch }) =>
        checkedOutBranch === null ? [] : [checkedOutBranch],
      ) ?? [],
    ),
  ];
}

type HoldButtonAction = Exclude<CloudFolderHoldAction, 'review-changes' | null>;

function HoldActionButton({
  action,
  branches,
  disabled,
  onAction,
}: {
  action: HoldButtonAction;
  branches: readonly string[];
  disabled: boolean;
  onAction: (action: HoldButtonAction) => void;
}) {
  return (
    <Button
      variant="outline-mono"
      size="sm"
      className="self-start"
      disabled={disabled}
      data-testid={`cloud-folder-hold-action-${action}`}
      onClick={() => onAction(action)}
    >
      {action === 'resume-sync' ? (
        <span>
          <Trans>Resume sync</Trans>
        </span>
      ) : (
        <SyncBranchesInsteadLabel branches={branches} />
      )}
    </Button>
  );
}

function HoldItem({
  hold,
  lead,
  disabled,
  safety,
  onAction,
  onReview,
  reviewLoad,
  reviewAction,
}: {
  hold: CloudFolderSafetyHold;
  lead: boolean;
  disabled: boolean;
  safety: CloudFolderSafety;
  onAction: (action: HoldButtonAction) => void;
  onReview: () => void;
  reviewLoad: ReviewLoad;
  reviewAction: CloudFolderReviewAction | undefined;
}) {
  const appUpdateRequired = folderSyncNeedsAppUpdate(safety.holds);
  const copy = holdCopy(hold, appUpdateRequired);
  const reviewFailureId = useId();
  const reviewFailed = reviewLoad === 'chunk-failed';
  const reviewUnavailable = reviewLoad !== 'idle';
  const occurrences = new Map<string, number>();
  const details = holdDetailLines(hold, undefined, appUpdateRequired).map((line) => {
    const occurrence = (occurrences.get(line) ?? 0) + 1;
    occurrences.set(line, occurrence);
    return { line, key: JSON.stringify([line, occurrence]) };
  });
  return (
    <li
      className={cn('flex min-w-0 flex-col gap-1', lead ? '' : 'border-t pt-2')}
      data-testid="cloud-folder-hold"
      data-hold-kind={hold.kind}
    >
      <span className={cn('text-sm', lead ? 'font-medium' : '')}>{copy.title}</span>
      <span className="text-muted-foreground text-xs">{copy.explanation}</span>
      {details.length > 0 ? (
        <ul className="flex flex-col gap-0.5 text-xs" data-testid="cloud-folder-hold-details">
          {details.map(({ line, key }) => (
            <li key={key}>{line}</li>
          ))}
        </ul>
      ) : null}
      {copy.helpUrl === undefined ? null : (
        <p className="text-xs text-muted-foreground">
          <TextLink href={copy.helpUrl} external>
            {copy.helpLabel}
          </TextLink>
        </p>
      )}
      {copy.action === 'review-changes' ? (
        <div className="flex flex-col gap-1" data-testid="cloud-folder-hold-review-slot">
          <ReviewSummaryLine safety={safety} />
          {reviewAction === undefined ? (
            <>
              <Button
                variant="outline-mono"
                size="sm"
                className="self-start"
                disabled={disabled || reviewUnavailable}
                focusableWhenDisabled={reviewUnavailable}
                aria-busy={reviewLoad === 'loading'}
                aria-describedby={reviewFailed ? reviewFailureId : undefined}
                data-testid="cloud-folder-hold-action-review"
                onPointerEnter={preloadReviewDialog}
                onFocus={preloadReviewDialog}
                onClick={onReview}
              >
                <Trans>Review changes</Trans>
              </Button>
              {reviewFailed ? <ReviewLoadFailure id={reviewFailureId} /> : null}
            </>
          ) : (
            reviewAction(hold)
          )}
        </div>
      ) : copy.action === null ? null : (
        <HoldActionButton
          action={copy.action}
          branches={heldCheckedOutBranches(hold)}
          disabled={disabled}
          onAction={onAction}
        />
      )}
    </li>
  );
}

export function CloudFolderSafetyPanel({
  projectUrl: brainUrl,
  safety,
  reviewAction,
}: {
  projectUrl: string;
  safety: CloudFolderSafety | null | undefined;
  reviewAction?: CloudFolderReviewAction;
}) {
  const { t } = useLingui();
  const [panel, send] = useReducer(transitionSafetyPanel, QUIET_SAFETY_PANEL);
  const [reviewCrash, setReviewCrash] = useState<{ error: unknown } | null>(null);
  const dialog = panel.dialog;
  if (reviewCrash !== null) throw reviewCrash.error;
  const holds = safetyNoticeHolds(safety);
  if (safety === null || safety === undefined) return null;
  const quiet = holds.length === 0;
  if (quiet && dialog !== 'review') return null;

  const onAction = (action: HoldButtonAction) => {
    switch (action) {
      case 'choose-branches':
      case 'resume-sync':
        send({ kind: 'dialog-chosen', dialog: 'branches' });
        return;
    }
  };

  const onReview = (hold: CloudFolderSafetyHold['kind']) => {
    send({ kind: 'review-chosen', hold });
    void CloudFolderReviewDialog.preload().then(
      () => send({ kind: 'review-loaded' }),
      (failure: unknown) => {
        console.warn(
          '[cloud-folder] the review dialog did not load',
          failure instanceof Error ? `${failure.name}: ${failure.message}` : typeof failure,
        );
        if (!isChunkLoadError(failure)) {
          setReviewCrash({ error: failure });
          return;
        }
        send({ kind: 'review-chunk-failed' });
      },
    );
  };

  const [lead, ...others] = holds;
  const outcomeWaitsForUpdate = folderSyncOutcomeWaitsForAppUpdate(holds);
  const othersStayPaused = outcomeWaitsForUpdate && hasHoldBesideAppUpdate(holds);
  const actionsDisabled = safety.bindingId === null;

  return (
    <>
      {quiet ? null : (
        <Alert
          className="flex min-w-0 flex-col gap-2"
          data-testid="cloud-folder-safety"
          data-safety-phase={safety.phase}
        >
          {lead === undefined ? null : (
            <>
              <ul className="flex min-w-0 flex-col gap-2" aria-label={t`Why folder sync is paused`}>
                <HoldItem
                  hold={lead}
                  lead={true}
                  disabled={actionsDisabled}
                  safety={safety}
                  onAction={onAction}
                  onReview={() => onReview(lead.kind)}
                  reviewLoad={reviewLoadFor(panel.reviewOpening, lead.kind)}
                  reviewAction={reviewAction}
                />
                {others.map((hold) => (
                  <HoldItem
                    key={hold.kind}
                    hold={hold}
                    lead={false}
                    disabled={actionsDisabled}
                    safety={safety}
                    onAction={onAction}
                    onReview={() => onReview(hold.kind)}
                    reviewLoad={reviewLoadFor(panel.reviewOpening, hold.kind)}
                    reviewAction={reviewAction}
                  />
                ))}
              </ul>
              {others.length > 0 && !outcomeWaitsForUpdate ? (
                <p className="text-muted-foreground text-xs" data-testid="cloud-folder-safety-each">
                  <Trans>
                    Each reason needs its own fix. Resolving one doesn't clear the others.
                  </Trans>
                </p>
              ) : null}
              {othersStayPaused ? (
                <p className="text-muted-foreground text-xs" data-testid="cloud-folder-safety-each">
                  <Trans>Sync stays paused until every reason here is resolved.</Trans>
                </p>
              ) : null}
            </>
          )}
          <CloudFolderBranchesDialog
            projectUrl={brainUrl}
            open={dialog === 'branches'}
            onOpenChange={(open) => {
              if (!open) send({ kind: 'dialog-closed' });
            }}
          />
        </Alert>
      )}
      {dialog === 'review' && (
        <Suspense fallback={null}>
          <CloudFolderReviewDialog
            projectUrl={brainUrl}
            safety={safety}
            open
            onOpenChange={(open) => {
              if (!open) send({ kind: 'dialog-closed' });
            }}
          />
        </Suspense>
      )}
    </>
  );
}
