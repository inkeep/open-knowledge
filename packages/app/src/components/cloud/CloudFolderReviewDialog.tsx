import {
  type CloudFolderReviewCounts,
  type CloudFolderReviewEntry,
  type CloudFolderReviewRefusal,
  type CloudFolderReviewStaleReason,
  type CloudFolderSafety,
  folderSyncNeedsAppUpdate,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown, ChevronRight, TriangleAlert } from 'lucide-react';
import { Fragment, useEffect, useId, useReducer, useRef, useState } from 'react';
import { DeleteConfirmationDialog } from '@/components/DeleteConfirmationDialog';
import { AlertDialog } from '@/components/ui/base-alert-dialog';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Label } from '@/components/ui/base-label';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import {
  documentsAndAttachments,
  missingVariantCopy,
  reviewEntryCloudPath,
  reviewEntryDeletes,
  reviewEntryKey,
  reviewEntryLabel,
  reviewEntryMatches,
  reviewEntryPaths,
  reviewEntrySide,
  reviewFailureCopy,
  reviewFreshnessNote,
  reviewLaneLabel,
  reviewPauseDescription,
  reviewRefusalCopy,
  reviewSideLabel,
  reviewStaleReasonCopy,
  reviewSummaryParts,
} from '@/lib/cloud-folder-review';
import { safetyReviewCause } from '@/lib/cloud-folder-safety';
import {
  approveCloudFolderReview,
  fetchCloudFolderReviewPage,
  fetchCloudFolderReviewStatus,
  keepCloudFolderReviewPaused,
  refreshCloudFolderReview,
  rejectCloudFolderReview,
  resumeCloudFolderReview,
} from '@/lib/cloud-folder-state';
import { cn } from '@/lib/utils';
import { CloudFolderOutcomes, outcomesWorthShowing } from './CloudFolderOutcomes';
import { CloudFolderReviewItem, type ReviewItemTarget } from './CloudFolderReviewItem';
import {
  AUTO_REFRESH_LIMIT,
  autoRefreshStep,
  type CloudFolderReviewNotice,
  canChooseReject,
  canConfirmReject,
  canRefresh,
  canRunCommand,
  cloudFolderReviewLabel,
  INITIAL_CLOUD_FOLDER_REVIEW,
  type ReviewStatusRead,
  reviewFacts,
  transitionCloudFolderReview,
} from './cloud-folder-review-state';

const DISPLAY_PAGE_SIZE = 50;

interface NoticeView {
  readonly tone: 'info' | 'error';
  readonly message: string;
  readonly staleReasons: readonly CloudFolderReviewStaleReason[];
  readonly missingVariants: readonly string[];
}

function refusalMessage(refusal: CloudFolderReviewRefusal): string {
  return refusal.reason === 'failed' && refusal.failureCode !== undefined
    ? reviewFailureCopy(refusal.failureCode)
    : reviewRefusalCopy(refusal.reason, refusal.staleReasons);
}

function noticeView(
  { refusal, explained }: CloudFolderReviewNotice,
  safety: CloudFolderSafety,
): NoticeView {
  const registrationWaitsForUpdate =
    refusal.failureCode === 'registration-pending' && folderSyncNeedsAppUpdate(safety.holds);
  return {
    tone: refusal.reason === 'settling' ? 'info' : 'error',
    message: registrationWaitsForUpdate
      ? reviewFailureCopy('client-update-required')
      : explained
        ? refusal.message
        : refusalMessage(refusal),
    staleReasons: refusal.staleReasons,
    missingVariants: refusal.reason === 'upgrade-required' ? refusal.missingVariants : [],
  };
}

function readFailure(status: ReviewStatusRead): string | null {
  if (status.kind === 'unbound') return reviewRefusalCopy('not-bound');
  if (status.kind === 'failed') return refusalMessage(status.refusal);
  return null;
}

function ReviewSummary({ counts }: { counts: CloudFolderReviewCounts }) {
  const { t } = useLingui();
  const deletions = counts.byClass.deletions;
  const parts = reviewSummaryParts(counts, t);
  const related = counts.relatedEdits;
  const outside = counts.outsideBinding;
  const staged = counts.stagedChoices;
  const local =
    counts.localEffects.restores +
    counts.localEffects.replacements +
    counts.localEffects.renames +
    counts.localEffects.deletions;
  return (
    <div className="flex flex-col gap-1">
      {parts.length === 0 ? null : (
        <p className="text-sm" data-testid="cloud-folder-review-summary">
          {parts.map((part, index) => (
            <Fragment key={part.key}>
              {index === 0 ? null : <span>{' · '}</span>}
              <span
                className={part.key === 'deletions' ? 'font-semibold text-destructive' : undefined}
              >
                {part.key === 'deletions' ? (
                  <TriangleAlert
                    aria-hidden="true"
                    className="me-1 inline-block size-3.5 align-[-0.125em]"
                  />
                ) : null}
                {part.text}
              </span>
            </Fragment>
          ))}
        </p>
      )}
      {deletions > 0 ? (
        <p className="text-sm" data-testid="cloud-folder-review-deletes-cloud">
          {t`${plural(deletions, {
            one: 'Applying deletes # file from the cloud.',
            other: 'Applying deletes # files from the cloud.',
          })}`}
        </p>
      ) : null}
      <ul className="text-muted-foreground flex flex-col gap-0.5 text-xs">
        {related > 0 ? (
          <li data-testid="cloud-folder-review-related">
            {t`${plural(related, {
              one: '# link update in another cloud document',
              other: '# link updates in other cloud documents',
            })}`}
            {outside > 0 ? <span>{` · ${t`${outside} outside this folder`}`}</span> : null}
          </li>
        ) : null}
        {staged > 0 ? (
          <li data-testid="cloud-folder-review-staged">
            {t`${plural(staged, {
              one: '# conflict choice staged',
              other: '# conflict choices staged',
            })}`}
          </li>
        ) : null}
        {local > 0 ? (
          <li data-testid="cloud-folder-review-local">
            {t`${plural(local, {
              one: '# change on this device only',
              other: '# changes on this device only',
            })}`}
          </li>
        ) : null}
      </ul>
    </div>
  );
}

function ReviewLaneSplit({ counts }: { counts: CloudFolderReviewCounts }) {
  const { t } = useLingui();
  const rows = [
    { key: 'deletions', label: t`Deletions` },
    { key: 'edits', label: t`Edits` },
    { key: 'additions', label: t`Additions` },
    { key: 'renames', label: t`Renames` },
  ] as const;
  return (
    <dl
      className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs"
      data-testid="cloud-folder-review-split"
    >
      {rows
        .filter((row) => counts.byClass[row.key] > 0)
        .map((row) => (
          <div
            key={row.key}
            className="col-span-2 grid grid-cols-subgrid"
            data-testid={`cloud-folder-review-split-${row.key}`}
          >
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd>
              {documentsAndAttachments(
                counts.byLane.document[row.key],
                counts.byLane.asset[row.key],
              )}
            </dd>
          </div>
        ))}
    </dl>
  );
}

function EntryRow({
  entry,
  selected,
  onSelect,
  controlsId,
}: {
  entry: CloudFolderReviewEntry;
  selected: boolean;
  onSelect: () => void;
  controlsId: string | undefined;
}) {
  const { t } = useLingui();
  const { from, to } = reviewEntryPaths(entry);
  const cloudPath = reviewEntryCloudPath(entry);
  const deletes = reviewEntryDeletes(entry);
  const lane = reviewLaneLabel(entry);
  const side = reviewEntrySide(entry);
  return (
    <li>
      <Button
        variant="ghost"
        className={cn(
          'h-auto w-full cursor-pointer justify-start gap-2 rounded-none px-3 py-2 text-left font-normal text-foreground',
          selected ? 'bg-muted hover:bg-muted' : '',
        )}
        aria-pressed={selected}
        aria-controls={controlsId}
        data-testid="cloud-folder-review-entry"
        data-entry-kind={entry.kind}
        data-deletes={deletes ? 'true' : undefined}
        onClick={onSelect}
      >
        <Badge variant={deletes ? 'destructive' : 'secondary'} className="shrink-0">
          {reviewEntryLabel(entry)}
        </Badge>
        {side === 'cloud' ? null : (
          <Badge variant="outline" className="shrink-0">
            {reviewSideLabel(side)}
          </Badge>
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-mono text-xs">
            {from !== null && to !== null ? `${from} → ${to}` : (to ?? from ?? '')}
          </span>
          {cloudPath === null ? null : (
            <span className="text-muted-foreground truncate text-xs">{t`moved in the cloud to ${cloudPath}`}</span>
          )}
        </span>
        {lane === null ? null : (
          <span className="text-muted-foreground shrink-0 text-xs">{lane}</span>
        )}
        <ChevronRight
          aria-hidden="true"
          className={cn(
            'shrink-0 transition-colors group-hover/button:text-foreground',
            selected ? 'text-foreground' : 'text-muted-foreground/60',
          )}
        />
      </Button>
    </li>
  );
}

function ReviewSession({
  projectUrl: brainUrl,
  safety,
  onClose,
}: {
  projectUrl: string;
  safety: CloudFolderSafety;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const searchId = useId();
  const itemPaneId = useId();
  const bindingId = safety.bindingId;
  const generation = safety.generation;
  const liveRevision = safety.review?.revision ?? null;
  const liveStale = safety.review?.stale === true;
  const localActivity = safety.settling?.phase === 'settling';
  const [session, send] = useReducer(transitionCloudFolderReview, INITIAL_CLOUD_FOLDER_REVIEW);
  const [query, setQuery] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const failureRef = useRef<HTMLParagraphElement>(null);
  const staleRef = useRef<HTMLDivElement>(null);
  const rejectRef = useRef<HTMLButtonElement>(null);
  const rejectedRef = useRef<HTMLParagraphElement>(null);
  const rejectStopRef = useRef<HTMLDivElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const asked = session.read.asked;

  // biome-ignore lint/correctness/useExhaustiveDependencies: liveStale and localActivity are reload triggers, so a newer review state or folder activity rereads the status in the background
  useEffect(() => {
    if (bindingId === null) {
      send({ kind: 'unbound' });
      return;
    }
    send({ kind: 'read-started', asked, liveRevision });
    let cancelled = false;
    void fetchCloudFolderReviewStatus(brainUrl, { bindingId, generation }).then((result) => {
      if (cancelled) return;
      send({ kind: 'status-answered', asked, result });
    });
    return () => {
      cancelled = true;
    };
  }, [brainUrl, bindingId, generation, liveRevision, asked, liveStale, localActivity]);

  const pageRequest = session.listing.kind === 'paging' ? session.listing : null;

  useEffect(() => {
    if (pageRequest === null || bindingId === null) return;
    let cancelled = false;
    const revision = pageRequest.pages.revision;
    const cursor = pageRequest.cursor;
    void fetchCloudFolderReviewPage(brainUrl, { bindingId, generation, revision, cursor }).then(
      (result) => {
        if (cancelled) return;
        send({ kind: 'page-answered', revision, cursor, result });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [pageRequest, brainUrl, bindingId, generation]);

  const facts = reviewFacts(session, safety);
  const { review, freshness, stale, warningReasons, specificRemedy, revisedTo, fresh } = facts;
  const statusRead = session.status;
  const failure = readFailure(statusRead);
  const applying = facts.applying;
  const applied = facts.outcome === 'applied';
  const rejected = facts.outcome === 'rejected';
  const busy = session.action.kind === 'running' ? session.action.command : null;
  const confirmingReject = session.action.kind === 'confirming-reject' || busy === 'rejecting';
  const notice = session.notice === null ? null : noticeView(session.notice, safety);
  const listing = session.listing;
  const pages = listing.kind === 'none' ? null : listing.pages;
  const listingError = listing.kind === 'page-failed' ? refusalMessage(listing.refusal) : null;
  const loadingPage = listing.kind === 'paging';
  const firstPageFailed = listing.kind === 'page-failed' && listing.pages.entries.length === 0;
  const zeroChange = review?.zeroChange === true;
  const pauseCause = safetyReviewCause(safety);
  const expectation = bindingId === null ? null : { bindingId, generation: safety.generation };

  const entries = pages?.entries ?? [];
  const loadedCount = entries.length;
  const totalCount = pages?.total ?? 0;
  const filtered = entries.filter((entry) => reviewEntryMatches(entry, query));
  const pageCount = Math.max(1, Math.ceil(filtered.length / DISPLAY_PAGE_SIZE));
  const page = Math.min(session.pageIndex, pageCount - 1);
  const visible = filtered.slice(page * DISPLAY_PAGE_SIZE, (page + 1) * DISPLAY_PAGE_SIZE);
  const selectedKey = session.selectedKey;
  const selected = entries.find((entry) => reviewEntryKey(entry) === selectedKey) ?? null;
  const hasMoreLoaded = (page + 1) * DISPLAY_PAGE_SIZE < filtered.length;
  const canLoadMore = pages !== null && !pages.complete && pages.next !== null;

  const onNext = () => {
    if (hasMoreLoaded) {
      send({ kind: 'page-chosen', index: page + 1 });
      return;
    }
    send({ kind: 'more-asked' });
  };

  const refresh = (automatic: boolean) => {
    if (expectation === null || !canRefresh(session)) return;
    send({ kind: 'refresh-started', automatic });
    void refreshCloudFolderReview(brainUrl, expectation).then((result) =>
      send({ kind: 'refresh-answered', automatic, result }),
    );
  };

  const onCheckAgain = () => refresh(false);

  const autoRefresh = autoRefreshStep(session, facts);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per status read, action and answered read; the step itself bounds how often a stale review rebuilds
  useEffect(() => {
    if (autoRefresh === 'reset') send({ kind: 'rebuild-not-needed' });
    if (autoRefresh === 'start') refresh(true);
  }, [session.status, session.action, session.read.answered]);

  const onKeepPaused = () => {
    if (expectation === null || !canRunCommand(session)) return;
    send({ kind: 'keep-started' });
    void keepCloudFolderReviewPaused(brainUrl, expectation).then((result) => {
      send({ kind: 'keep-answered', result });
      if (result.ok) onClose();
    });
  };

  const exact =
    expectation === null || review === null
      ? null
      : { ...expectation, reviewId: review.reviewId, revision: review.revision };

  const onApprove = () => {
    if (exact === null || !canRunCommand(session)) return;
    send({ kind: 'apply-started' });
    void approveCloudFolderReview(brainUrl, exact).then((result) =>
      send({ kind: 'apply-answered', revision: exact.revision, result }),
    );
  };

  const onReject = () => {
    if (exact === null || !canConfirmReject(session)) return;
    send({ kind: 'reject-started' });
    void rejectCloudFolderReview(brainUrl, exact).then((result) =>
      send({ kind: 'reject-answered', revision: exact.revision, result }),
    );
  };

  const onResume = () => {
    if (exact === null || !canRunCommand(session)) return;
    send({ kind: 'resume-started' });
    void resumeCloudFolderReview(brainUrl, exact).then((result) => {
      send({ kind: 'resume-answered', result });
      if (result.ok) onClose();
    });
  };

  const confirmationPhase =
    session.action.kind === 'confirming-reject'
      ? 'confirming'
      : busy === 'rejecting'
        ? 'rejecting'
        : null;
  const confirmationShown = useRef<typeof confirmationPhase>(null);
  useEffect(() => {
    const previous = confirmationShown.current;
    confirmationShown.current = confirmationPhase;
    if (previous === null || confirmationPhase !== null) return;
    const reject = rejectRef.current;
    const target =
      previous === 'confirming'
        ? reject !== null && !reject.disabled
          ? reject
          : (staleRef.current ?? failureRef.current ?? noticeRef.current ?? titleRef.current)
        : (rejectedRef.current ??
          rejectStopRef.current ??
          noticeRef.current ??
          staleRef.current ??
          failureRef.current ??
          titleRef.current);
    target?.focus();
  }, [confirmationPhase]);

  const itemTarget: ReviewItemTarget | null =
    exact === null ? null : { projectUrl: brainUrl, ...exact };
  const itemPane =
    selected === null || itemTarget === null ? null : { entry: selected, target: itemTarget };
  const byClass = review?.counts.byClass;
  const rejectable =
    review !== null &&
    !zeroChange &&
    byClass !== undefined &&
    byClass.additions + byClass.edits + byClass.renames + byClass.deletions > 0;
  const keptAt =
    review?.keptPausedAtMs === null || review?.keptPausedAtMs === undefined
      ? null
      : new Intl.DateTimeFormat(i18n.locale || undefined, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(new Date(review.keptPausedAtMs));
  const freshnessCopy = reviewFreshnessNote(freshness);
  const freshnessNote = freshnessCopy === notice?.message ? null : freshnessCopy;
  const reviewNotes =
    review === null ? null : (
      <>
        {review.dependenciesPending ? (
          <p className="text-muted-foreground text-xs">
            {t`Links in other documents that point to renamed files are updated as part of these changes.`}
          </p>
        ) : null}
        {keptAt === null ? null : (
          <p className="text-muted-foreground text-xs" data-testid="cloud-folder-review-kept">
            {t`You chose to keep this paused on ${keptAt}.`}
          </p>
        )}
      </>
    );
  const first = filtered.length === 0 ? 0 : page * DISPLAY_PAGE_SIZE + 1;
  const last = page * DISPLAY_PAGE_SIZE + visible.length;
  const shown = filtered.length;

  return (
    <Dialog
      open={true}
      onOpenChange={(next) => {
        if (!next && busy !== 'keeping' && busy !== 'resuming' && busy !== 'rejecting') onClose();
      }}
    >
      <DialogContent
        className={cn(
          'flex [--ok-dialog-max-height:85vh] w-full flex-col',
          detailsOpen && review !== null && !zeroChange ? 'sm:max-w-4xl' : 'sm:max-w-xl',
        )}
        initialFocus={titleRef}
        data-testid="cloud-folder-review-dialog"
        data-cloud-folder-review-state={cloudFolderReviewLabel(session, facts)}
      >
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
            <Trans>Review folder changes</Trans>
          </DialogTitle>
          {pauseCause === null ? null : (
            <DialogDescription>{reviewPauseDescription(pauseCause)}</DialogDescription>
          )}
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          {statusRead.kind === 'loading' ? (
            <p className="text-muted-foreground flex items-center gap-2 text-sm" role="status">
              <Spinner />
              {t`Loading changes`}
            </p>
          ) : null}
          {failure !== null && !stale ? (
            <p
              ref={failureRef}
              tabIndex={-1}
              role="alert"
              className="text-destructive text-sm outline-none"
              data-testid="cloud-folder-review-failed"
            >
              {failure}
            </p>
          ) : null}
          {busy === 'refreshing' ? (
            <p
              className="flex items-center gap-2 text-sm"
              role="status"
              data-testid="cloud-folder-review-refreshing"
            >
              <Spinner />
              {t`Updating this review`}
            </p>
          ) : null}
          {applying || outcomesWorthShowing(safety) ? (
            <div
              className="flex flex-col gap-1 rounded-md border p-3"
              data-testid="cloud-folder-review-progress"
            >
              {applying ? (
                <p className="flex items-center gap-2 text-sm font-medium" role="status">
                  <Spinner />
                  {t`Applying reviewed changes`}
                </p>
              ) : null}
              <CloudFolderOutcomes safety={safety} stopReason={session.applyStop} />
            </div>
          ) : null}
          {applied ? (
            <p
              role="status"
              className="text-sm font-medium"
              data-testid="cloud-folder-review-applied"
            >
              {t`The reviewed changes were applied.`}
            </p>
          ) : null}
          {rejected ? (
            <p
              ref={rejectedRef}
              tabIndex={-1}
              role="status"
              className="text-sm font-medium outline-none"
              data-testid="cloud-folder-review-rejected"
            >
              {t`The folder was put back the way the cloud has it. Files that were removed or replaced are in the sync trash.`}
            </p>
          ) : null}
          {session.rejectStop === null ? null : (
            <div
              ref={rejectStopRef}
              tabIndex={-1}
              role="alert"
              className="flex flex-col gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive outline-none"
              data-testid="cloud-folder-review-reject-stopped"
            >
              <p>{session.rejectStop}</p>
              <Button
                variant="outline"
                size="sm"
                className="self-start"
                onClick={() => send({ kind: 'reject-stop-dismissed' })}
              >
                <Trans>Dismiss</Trans>
              </Button>
            </div>
          )}
          {stale ? (
            <div
              ref={staleRef}
              tabIndex={-1}
              role="alert"
              className="flex flex-col gap-1 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm outline-none"
              data-testid="cloud-folder-review-stale"
              aria-atomic="false"
            >
              <p className="font-medium">{t`This review is out of date`}</p>
              {review === null || entries.length === 0 ? (
                specificRemedy ? null : (
                  <p className="text-xs">{t`This review needs to be rebuilt from the current changes.`}</p>
                )
              ) : specificRemedy ? (
                <p className="text-xs">{t`You can still look through it, but it can't be applied. Resolve the reasons below, then check again.`}</p>
              ) : (
                <p className="text-xs">{t`You can still look through it, but it can't be applied until it updates with the current changes.`}</p>
              )}
              {failure !== null ? (
                <p className="text-destructive text-sm" data-testid="cloud-folder-review-failed">
                  {failure}
                </p>
              ) : null}
              {review !== null && listingError !== null ? (
                <p className="text-destructive text-xs">{listingError}</p>
              ) : null}
              {warningReasons.length > 0 ? (
                <ul
                  className="list-disc ps-5 text-xs"
                  data-testid="cloud-folder-review-stale-reasons"
                >
                  {warningReasons.map((reason) => (
                    <li
                      key={`${reason.code}:${reason.subject ?? ''}:${reason.dependency?.reason ?? ''}`}
                    >
                      {reviewStaleReasonCopy(reason)}
                    </li>
                  ))}
                </ul>
              ) : null}
              {busy === null &&
              (specificRemedy || session.autoRefresh.tries >= AUTO_REFRESH_LIMIT) ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="self-start"
                  data-testid="cloud-folder-review-check-again"
                  onClick={onCheckAgain}
                >
                  <Trans>Check again</Trans>
                </Button>
              ) : null}
            </div>
          ) : null}
          {notice === null || (stale && notice.staleReasons.length > 0) ? null : (
            <div
              ref={noticeRef}
              tabIndex={-1}
              role={notice.tone === 'error' ? 'alert' : 'status'}
              className={cn(
                'flex flex-col gap-1 rounded-md border px-3 py-2 text-sm outline-none',
                notice.tone === 'error'
                  ? 'border-destructive/40 bg-destructive/10 text-destructive'
                  : 'bg-muted/40',
              )}
              data-testid="cloud-folder-review-notice"
            >
              <p>{notice.message}</p>
              {notice.missingVariants.length > 0 ? (
                <ul className="list-disc ps-5 text-xs" data-testid="cloud-folder-review-missing">
                  {notice.missingVariants.map((variant) => (
                    <li key={variant}>{missingVariantCopy(variant)}</li>
                  ))}
                </ul>
              ) : null}
              {notice.staleReasons.length > 0 ? (
                <ul className="list-disc ps-5 text-xs">
                  {notice.staleReasons.map((reason) => (
                    <li
                      key={`${reason.code}:${reason.subject ?? ''}:${reason.dependency?.reason ?? ''}`}
                    >
                      {reviewStaleReasonCopy(reason)}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          )}
          {revisedTo === null ? null : (
            <div
              role="status"
              className="flex flex-col gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm"
              data-testid="cloud-folder-review-revised"
            >
              <p>{t`This review updated. Look over the changes again before you continue.`}</p>
              <Button
                variant="outline"
                size="sm"
                className="self-start"
                onClick={() => send({ kind: 'revision-acknowledged', revision: revisedTo })}
              >
                <Trans>Got it</Trans>
              </Button>
            </div>
          )}
          {statusRead.kind === 'ready' && review === null && !applied && !rejected ? (
            <p className="text-sm" data-testid="cloud-folder-review-none">
              {t`No review is waiting for this folder.`}
            </p>
          ) : null}
          {review === null ? null : (
            <>
              {freshnessNote === null ? null : (
                <p className="text-sm" role="status" data-testid="cloud-folder-review-freshness">
                  {freshnessNote}
                </p>
              )}
              {zeroChange ? (
                <>
                  <div className="flex flex-col gap-0.5" data-testid="cloud-folder-review-zero">
                    <p className="text-sm font-medium">{t`No local changes to apply`}</p>
                    <p className="text-muted-foreground text-xs">
                      {t`Nothing in this folder needs to upload. Resume sync to continue.`}
                    </p>
                  </div>
                  {reviewNotes}
                </>
              ) : (
                <>
                  <ReviewSummary counts={review.counts} />
                  <Collapsible
                    open={detailsOpen}
                    onOpenChange={setDetailsOpen}
                    className="flex min-h-0 flex-col gap-3"
                  >
                    <CollapsibleTrigger
                      render={<Button variant="ghost" size="sm" />}
                      className="group -ms-1.5 self-start"
                      data-testid="cloud-folder-review-details-toggle"
                    >
                      <ChevronDown
                        data-icon="inline-start"
                        aria-hidden="true"
                        className="transition-transform group-data-[panel-open]:rotate-180 motion-reduce:transition-none"
                      />
                      {detailsOpen ? t`Hide details` : t`Show details`}
                    </CollapsibleTrigger>
                    <CollapsibleContent className="flex min-h-0 flex-col gap-3">
                      <ReviewLaneSplit counts={review.counts} />
                      {reviewNotes}
                      <div
                        className={cn(
                          'grid min-h-0 gap-3',
                          itemPane === null ? '' : 'md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]',
                        )}
                      >
                        <div className="flex min-w-0 flex-col gap-2">
                          <div className="flex flex-col gap-1">
                            <Label htmlFor={searchId}>{t`Search changes`}</Label>
                            <Input
                              ref={searchRef}
                              id={searchId}
                              value={query}
                              placeholder={t`Filter by path`}
                              data-testid="cloud-folder-review-search"
                              onChange={(event) => {
                                setQuery(event.target.value);
                                send({ kind: 'page-chosen', index: 0 });
                              }}
                            />
                          </div>
                          {pages !== null && !pages.complete && pages.total !== null ? (
                            <p
                              className="text-muted-foreground text-xs"
                              data-testid="cloud-folder-review-partial"
                            >
                              {t`${loadedCount} of ${totalCount} changes loaded. Search covers loaded changes only.`}
                            </p>
                          ) : null}
                          {firstPageFailed ? null : visible.length === 0 && !loadingPage ? (
                            <p
                              className="text-muted-foreground text-sm"
                              data-testid="cloud-folder-review-empty"
                            >
                              {entries.length === 0
                                ? t`No changes loaded yet.`
                                : t`No changes match this search.`}
                            </p>
                          ) : (
                            <ul
                              className="flex flex-col divide-y overflow-hidden rounded-md border"
                              aria-label={t`Changes in this review`}
                              data-testid="cloud-folder-review-list"
                            >
                              {visible.map((entry) => {
                                const key = reviewEntryKey(entry);
                                return (
                                  <EntryRow
                                    key={`${entry.kind}:${key}`}
                                    entry={entry}
                                    selected={key === selectedKey}
                                    controlsId={itemPane === null ? undefined : itemPaneId}
                                    onSelect={() =>
                                      send({
                                        kind: 'entry-chosen',
                                        key: key === selectedKey ? null : key,
                                      })
                                    }
                                  />
                                );
                              })}
                            </ul>
                          )}
                          {listingError !== null && !stale ? (
                            <div
                              role="alert"
                              className="flex flex-col items-start gap-1 text-xs text-destructive"
                              data-testid="cloud-folder-review-page-error"
                            >
                              <p>{listingError}</p>
                              <Button
                                variant="outline"
                                size="sm"
                                data-testid="cloud-folder-review-page-retry"
                                onClick={() => {
                                  searchRef.current?.focus();
                                  send({ kind: 'more-asked' });
                                }}
                              >
                                <Trans>Try again</Trans>
                              </Button>
                            </div>
                          ) : null}
                          {firstPageFailed ? null : (
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span
                                className="text-muted-foreground text-xs"
                                data-testid="cloud-folder-review-range"
                              >
                                {t`Showing ${first}–${last} of ${shown}`}
                              </span>
                              <div className="flex gap-2">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={page === 0}
                                  data-testid="cloud-folder-review-previous"
                                  onClick={() => send({ kind: 'page-chosen', index: page - 1 })}
                                >
                                  {t`Previous page`}
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={loadingPage || (!hasMoreLoaded && !canLoadMore)}
                                  data-testid="cloud-folder-review-next"
                                  onClick={onNext}
                                >
                                  {loadingPage ? <Spinner /> : null}
                                  <span>
                                    {hasMoreLoaded || !canLoadMore ? t`Next page` : t`Load more`}
                                  </span>
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                        {itemPane === null ? null : (
                          <div id={itemPaneId} className="min-w-0">
                            <CloudFolderReviewItem
                              entry={itemPane.entry}
                              target={itemPane.target}
                              onClose={() => send({ kind: 'entry-chosen', key: null })}
                            />
                          </div>
                        )}
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                </>
              )}
            </>
          )}
        </DialogBody>
        <DialogFooter className="sm:flex-wrap">
          {review !== null ? null : statusRead.kind === 'loading' ? null : (
            <Button data-testid="cloud-folder-review-done" onClick={onClose}>
              <Trans>Done</Trans>
            </Button>
          )}
          {review === null ? null : (
            <Button
              variant="outline"
              disabled={busy !== null || applying}
              data-testid="cloud-folder-review-keep-paused"
              onClick={onKeepPaused}
            >
              {busy === 'keeping' ? <Spinner /> : null}
              <span>
                <Trans>Keep paused</Trans>
              </span>
            </Button>
          )}
          {rejectable ? (
            <Button
              ref={rejectRef}
              variant="destructive"
              disabled={!canChooseReject(session) || applying}
              data-testid="cloud-folder-review-reject"
              onClick={() => send({ kind: 'reject-chosen' })}
            >
              <Trans>Reject changes</Trans>
            </Button>
          ) : null}
          {review === null ? null : zeroChange ? (
            <Button
              disabled={busy !== null || !fresh}
              data-testid="cloud-folder-review-resume"
              onClick={onResume}
            >
              {busy === 'resuming' ? <Spinner /> : null}
              <span>
                <Trans>Resume sync</Trans>
              </span>
            </Button>
          ) : (
            <Button
              disabled={busy !== null || applying || !fresh}
              data-testid="cloud-folder-review-apply"
              onClick={onApprove}
            >
              {busy === 'applying' ? <Spinner /> : null}
              <span>
                <Trans>Apply changes</Trans>
              </span>
            </Button>
          )}
        </DialogFooter>
        <AlertDialog
          open={confirmingReject}
          onOpenChange={(next) => {
            if (!next) send({ kind: 'reject-dismissed' });
          }}
        >
          {confirmingReject ? (
            <DeleteConfirmationDialog
              isSubmitting={busy === 'rejecting'}
              onDelete={onReject}
              customTitle={t`Reject these changes?`}
              customDescription={t`This puts the folder back the way the cloud has it. Added files are removed, edited and renamed files go back to their cloud versions, and deleted files come back. Files that are removed or replaced are kept in the sync trash.`}
              customConfirmLabel={t`Reject changes`}
              customConfirmLabelBusy={t`Rejecting`}
              finalFocus={false}
            />
          ) : null}
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}

export function CloudFolderReviewDialog({
  projectUrl: brainUrl,
  safety,
  open,
  onOpenChange,
}: {
  projectUrl: string;
  safety: CloudFolderSafety;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  if (!open) return null;
  return (
    <ReviewSession projectUrl={brainUrl} safety={safety} onClose={() => onOpenChange(false)} />
  );
}
