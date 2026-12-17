// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Undo2, X } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { DiffPresentationBody } from '@/components/DiffPresentationBody';
import MarkdownIcon from '@/components/icons/markdown.svg?react';
import TextboxIcon from '@/components/icons/textbox.svg?react';
import { PropertyDiffBlock } from '@/components/PropertyDiffBlock';
import { TimelineRestoreConfirmation } from '@/components/TimelineRestoreConfirmation';
import { TimelineTime } from '@/components/TimelineTime';
import { Button } from '@/components/ui/base-button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/base-dialog';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/base-toggle-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Spinner } from '@/components/ui/spinner';
import { useDocumentAccess } from '@/editor/document-access';
import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { cloudUnavailableOfflineCopy } from '@/lib/cloud-connection-copy';
import {
  collectChangeAnchors,
  PROPERTY_CHANGE_ANCHOR_SELECTOR,
  watchPierreShadowRoots,
} from '@/lib/diff-change-nav';
import { useDiffPresentation } from '@/lib/diff-presentation/use-diff-presentation';
import {
  earlierVersionRefusalCopy,
  earlierVersionUnavailableRetryingCopy,
  historyRefusalCopy,
  historyUnavailableRetryingCopy,
} from '@/lib/history-refusal';
import {
  assertNeverRestoreOutcome,
  restoreVersion,
  showRestoreFailure,
  useRestoreBlockedReason,
} from '@/lib/history-restore';
import { pageLabelOf } from '@/lib/listed-entry';
import { LruStringCache } from '@/lib/lru-string-cache';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { RENDERED_DIFF_CHANGE_SELECTOR } from '@/lib/rendered-diff/diff-decorations';
import {
  closeTimelineDiff,
  getTimelineDiffSnapshot,
  type TimelineDiffView,
} from '@/lib/timeline-diff-store';
import {
  markVersionUnreadable,
  useFocusLeavesWhenUnreadable,
  useVersionUnreadable,
} from '@/lib/unreadable-versions-store';
import {
  HISTORICAL_CONTENT_CACHE_LIMIT,
  type TimelineDiffBase,
  type TimelineDiffError,
  type TimelineParentDiffError,
  timelineEntryCacheKey,
  useTimelineEntryDiff,
} from '@/lib/use-timeline-entry-diff';

function assertNeverTimelineDiffError(error: never): never {
  throw new Error(`Unhandled timeline diff error: ${JSON.stringify(error as unknown)}`);
}

function DiffErrorCopy({ error }: { error: TimelineDiffError }) {
  switch (error.cause) {
    case 'offline':
      return cloudUnavailableOfflineCopy();
    case 'failed':
      return <Trans>Diff unavailable</Trans>;
    case 'unavailable':
      return error.retrying ? historyUnavailableRetryingCopy() : historyRefusalCopy('unavailable');
    case 'unreadable':
      return historyRefusalCopy('unreadable');
    default:
      return assertNeverTimelineDiffError(error);
  }
}

function ParentDiffErrorCopy({ error }: { error: TimelineParentDiffError }) {
  switch (error.cause) {
    case 'failed':
      return <Trans>Diff unavailable</Trans>;
    case 'unavailable':
      return error.retrying
        ? earlierVersionUnavailableRetryingCopy()
        : earlierVersionRefusalCopy('unavailable');
    case 'unreadable':
      return earlierVersionRefusalCopy('unreadable');
    default:
      return assertNeverTimelineDiffError(error);
  }
}

interface TimelineDiffPaneProps {
  view: TimelineDiffView;
  onDestinationComplete?: (target?: HTMLElement) => void;
  onDestinationFailed?: () => void;
}

export function TimelineDiffPane({
  view,
  onDestinationComplete,
  onDestinationFailed,
}: TimelineDiffPaneProps) {
  const { t } = useLingui();
  const { canEdit } = useDocumentAccess();
  const {
    documentPath,
    version,
    parentVersion,
    laterEdits,
    authorLabel: authorName,
    timestamp,
  } = view;
  const [cache] = useState(() => new LruStringCache(HISTORICAL_CONTENT_CACHE_LIMIT));
  const [renderMode, setRenderMode] = useState<'rendered' | 'source'>('rendered');
  const [compareWith, setCompareWith] = useState<TimelineDiffBase>('previous');
  const retryFocusRef = useRef<HTMLButtonElement>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const pausedReason = useRestoreBlockedReason(documentPath);
  const blocked = pausedReason !== null;
  const blockedReasonId = useId();
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(
    () => () => {
      if (document.activeElement !== document.body) return;
      if (getTimelineDiffSnapshot() !== null) return;
      const row = Array.from(
        document.querySelectorAll<HTMLElement>('[data-timeline-entry-version]'),
      ).find((candidate) => candidate.dataset.timelineEntryVersion === version);
      const survivors = [
        row,
        document.querySelector<HTMLElement>('[data-doc-panel-toggle]'),
        document.querySelector<HTMLElement>('[data-sidebar="trigger"]'),
      ];
      for (const survivor of survivors) {
        survivor?.focus();
        if (document.activeElement === survivor) return;
      }
    },
    [version],
  );
  const diffBodyRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreButtonRef = useRef<HTMLButtonElement | null>(null);
  const [propertiesOpen, setPropertiesOpen] = useState(true);
  const result = useTimelineEntryDiff(version, documentPath, cache, compareWith, parentVersion);
  const completeDestination = useEffectEvent(() => {
    onDestinationComplete?.(closeButtonRef.current ?? undefined);
  });
  const failDestination = useEffectEvent(() => onDestinationFailed?.());
  const settledRequestRef = useRef<TimelineDiffView | null>(null);
  useEffect(() => {
    if (settledRequestRef.current === view) return;
    if (result.status === 'idle' || result.status === 'loading') return;
    if (result.key !== timelineEntryCacheKey(documentPath, version)) return;
    settledRequestRef.current = view;
    if (result.status === 'error') {
      failDestination();
    } else {
      completeDestination();
    }
  }, [result, documentPath, version, view]);
  useFocusLeavesWhenUnreadable(documentPath, version, restoreButtonRef, closeButtonRef);
  const unreadable = useVersionUnreadable(documentPath, version);

  const presentation = useDiffPresentation(
    result.status === 'ready'
      ? {
          identity: result.identity,
          before: result.before,
          after: result.after,
        }
      : null,
    renderMode,
  );

  const properties = result.status === 'ready' ? result.properties : null;
  const propertyCount = properties?.changes.length ?? 0;
  const hasPropertyBlock =
    properties !== null && (propertyCount > 0 || properties.unparseable !== null);
  const identical = result.status === 'ready' && result.identical;
  const unchangedLabel =
    compareWith === 'current' ? (
      identical ? (
        <Trans>This version matches the current page</Trans>
      ) : (
        <Trans>Only properties differ from the current page</Trans>
      )
    ) : hasPropertyBlock ? (
      <Trans>No body changes in this version</Trans>
    ) : (
      <Trans>No content changes in this version</Trans>
    );
  const bodyMatches = result.status === 'ready' && result.before === result.after;

  const diffKey =
    presentation.body.status === 'idle' || presentation.body.status === 'loading'
      ? ''
      : `${presentation.generation}:${presentation.body.status}`;
  useEffect(() => {
    const container = diffBodyRef.current;
    if (diffKey === '' || !container) return;

    let hasScrolled = false;
    let observer: MutationObserver | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let rafId: number | undefined;

    const scrollToFirstChange = (): void => {
      if (hasScrolled) return;
      shadowWatcher.sync();
      const el =
        container.querySelector<HTMLElement>(PROPERTY_CHANGE_ANCHOR_SELECTOR) ??
        container.querySelector<HTMLElement>(RENDERED_DIFF_CHANGE_SELECTOR) ??
        collectChangeAnchors(container)[0];
      if (!el) return;
      hasScrolled = true;
      el.scrollIntoView({ block: 'center', behavior: smoothScrollBehavior() });
    };

    const settleMs = 120;
    const scheduleAfterSettle = (): void => {
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        if (rafId !== undefined) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          rafId = requestAnimationFrame(scrollToFirstChange);
        });
      }, settleMs);
    };

    const shadowWatcher = watchPierreShadowRoots(container, scheduleAfterSettle);

    observer = new MutationObserver(scheduleAfterSettle);
    observer.observe(container, { childList: true, subtree: true });
    scheduleAfterSettle();

    const failsafe = setTimeout(() => {
      observer?.disconnect();
      shadowWatcher.disconnect();
    }, 5000);
    return () => {
      observer?.disconnect();
      shadowWatcher.disconnect();
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      clearTimeout(failsafe);
    };
  }, [diffKey]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (dialogOpen) return;
      if (isOverlayLayerOpen()) return;
      closeTimelineDiff();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [dialogOpen]);

  async function handleRestore(): Promise<void> {
    if (abortRef.current !== null || blocked) return;
    setRestoring(true);
    const controller = new AbortController();
    abortRef.current = controller;
    const outcome = await restoreVersion(documentPath, version, controller.signal);
    if (abortRef.current === controller) abortRef.current = null;
    if (controller.signal.aborted) return;
    setRestoring(false);
    switch (outcome.kind) {
      case 'busy':
        return;
      case 'restored':
      case 'unconfirmed':
        setDialogOpen(false);
        closeTimelineDiff();
        return;
      case 'not-sent':
        showRestoreFailure(outcome);
        return;
      case 'refused':
        if (outcome.refusal === 'unreadable') {
          const focused = document.activeElement;
          if (!dialogOpen && (focused === restoreButtonRef.current || focused === document.body)) {
            closeButtonRef.current?.focus();
          }
          setDialogOpen(false);
          markVersionUnreadable(documentPath, version);
        }
        showRestoreFailure(outcome);
        return;
      default:
        assertNeverRestoreOutcome(outcome);
    }
  }

  const blockedReason = restoring ? null : pausedReason;

  const stat =
    presentation.body.status === 'rendered'
      ? presentation.body.stat
      : presentation.body.status === 'source'
        ? presentation.body.diff.stat
        : null;
  const showStat = stat !== null && (stat.additions > 0 || stat.deletions > 0);

  return (
    <div
      className="absolute inset-0 z-20 flex flex-col bg-background @container/diff-pane"
      data-testid="timeline-diff-pane"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border px-3 py-2 @[48rem]/diff-pane:grid @[48rem]/diff-pane:grid-cols-[minmax(0,1fr)_auto_minmax(max-content,1fr)]">
        <div className="flex min-w-[8rem] flex-1 items-center gap-2">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  ref={closeButtonRef}
                  variant="ghost"
                  size="icon"
                  className="size-7 shrink-0 pointer-coarse:size-10"
                  data-testid="timeline-diff-close"
                  aria-label={t`Close diff`}
                  onClick={closeTimelineDiff}
                />
              }
            >
              <X className="size-4" />
            </TooltipTrigger>
            <TooltipContent side="bottom">{t`Close diff`}</TooltipContent>
          </Tooltip>

          <div className="min-w-0">
            <div className="truncate text-sm font-medium text-foreground">
              {pageLabelOf(documentPath)}
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {authorName} · <TimelineTime timestamp={timestamp} />
            </div>
          </div>
        </div>

        <ToggleGroup
          value={[presentation.effectiveMode]}
          onValueChange={([v]) => {
            if (v === 'rendered' || v === 'source') {
              if (v === renderMode) presentation.retry();
              else setRenderMode(v);
            } else if (presentation.effectiveMode !== renderMode) {
              setRenderMode(presentation.effectiveMode);
            }
          }}
          aria-label={t`Diff render mode`}
          variant="segmented"
          size="sm"
          spacing={1}
          className="shrink-0 rounded-[10px] bg-muted p-0.5"
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <ToggleGroupItem
                  ref={renderMode === 'rendered' ? retryFocusRef : undefined}
                  value="rendered"
                  aria-label={t`Rendered`}
                  className="size-7 px-0 pointer-coarse:size-10 dark:data-pressed:bg-foreground/15"
                  data-testid="timeline-diff-render-rendered"
                />
              }
            >
              <TextboxIcon aria-hidden="true" className="size-4" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <Trans>Rendered</Trans>
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <ToggleGroupItem
                  ref={renderMode === 'source' ? retryFocusRef : undefined}
                  value="source"
                  aria-label={t`Source`}
                  className="size-7 px-0 pointer-coarse:size-10 dark:data-pressed:bg-foreground/15"
                  data-testid="timeline-diff-render-source"
                />
              }
            >
              <MarkdownIcon aria-hidden="true" className="size-4" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <Trans>Source</Trans>
            </TooltipContent>
          </Tooltip>
        </ToggleGroup>

        <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
          {propertyCount > 0 && (
            <span
              className="shrink-0 text-xs text-muted-foreground tabular-nums"
              data-testid="timeline-diff-property-stat"
            >
              <Plural value={propertyCount} one="# property" other="# properties" />
            </span>
          )}

          {showStat && stat && (
            <span
              role="img"
              className="shrink-0 text-xs tabular-nums"
              data-testid="timeline-diff-stat"
              aria-label={t`${stat.additions} added, ${stat.deletions} removed`}
            >
              <span aria-hidden="true" className="text-success">
                +{stat.additions}
              </span>{' '}
              <span aria-hidden="true" className="text-destructive">
                −{stat.deletions}
              </span>
            </span>
          )}

          <ToggleGroup
            value={[compareWith]}
            onValueChange={([value]) => {
              if (value === 'current' || value === 'previous') setCompareWith(value);
            }}
            aria-label={t`Comparison`}
            variant="segmented"
            size="sm"
            spacing={1}
            className="shrink-0 rounded-md bg-muted p-0.5 dark:bg-background"
          >
            <ToggleGroupItem
              value="previous"
              className="h-6 px-2 text-xs"
              data-testid="timeline-diff-view-edits"
            >
              <Trans>View edits</Trans>
            </ToggleGroupItem>
            <ToggleGroupItem
              value="current"
              className="h-6 px-2 text-xs"
              data-testid="timeline-diff-compare-current"
            >
              <Trans>Compare to current</Trans>
            </ToggleGroupItem>
          </ToggleGroup>

          {!unreadable && canEdit && blockedReason !== null && (
            <span
              id={blockedReasonId}
              data-testid="timeline-diff-restore-blocked"
              className="text-muted-foreground text-xs"
            >
              {blockedReason}
            </span>
          )}
          {!unreadable && canEdit && (
            <Button
              ref={restoreButtonRef}
              variant="outline"
              size="sm"
              className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
              data-testid="timeline-diff-restore"
              aria-describedby={blockedReason === null ? undefined : blockedReasonId}
              aria-disabled={restoring || blocked || undefined}
              onClick={() => {
                if (restoring || blocked) return;
                if (laterEdits > 0) setDialogOpen(true);
                else void handleRestore();
              }}
            >
              {restoring ? (
                <Spinner aria-hidden="true" className="mr-1.5 size-3.5" />
              ) : (
                <Undo2 className="mr-1.5 size-3.5" />
              )}
              <span>
                <Trans>Restore</Trans>
              </span>
            </Button>
          )}
        </div>
      </div>

      <div ref={diffBodyRef} className="min-h-0 flex-1 overflow-auto subtle-scrollbar">
        {result.status === 'ready' && properties !== null && (
          <PropertyDiffBlock
            delta={properties}
            open={propertiesOpen}
            onOpenChange={setPropertiesOpen}
          />
        )}
        <DiffPresentationBody
          body={
            result.status === 'loading'
              ? { status: 'loading' }
              : result.status === 'ready'
                ? presentation.body
                : { status: 'idle' }
          }
          documentPath={documentPath}
          statusNotice={
            result.status === 'error' ? (
              <p className="px-4 py-3 text-xs text-destructive">
                <DiffErrorCopy error={result} />
              </p>
            ) : result.status === 'parent-error' ? (
              <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">
                <ParentDiffErrorCopy error={result} />
              </p>
            ) : bodyMatches && presentation.body.status === 'rendered' ? (
              <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">
                {unchangedLabel}
              </p>
            ) : null
          }
          unchangedLabel={unchangedLabel}
          fallbackReason={presentation.fallbackReason}
          reportSourceRenderFailure={presentation.reportSourceRenderFailure}
          retry={() => {
            retryFocusRef.current?.focus();
            presentation.retry();
          }}
          retryReason={presentation.retryReason}
        />
        {result.status === 'parent-error' && (
          <pre className="whitespace-pre-wrap px-4 py-3 font-mono text-xs text-foreground/90">
            {result.after}
          </pre>
        )}
      </div>

      <Dialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (next || !restoring) setDialogOpen(next);
        }}
      >
        <DialogContent
          finalFocus={() => {
            const target = restoreButtonRef.current?.isConnected
              ? restoreButtonRef.current
              : closeButtonRef.current;
            return target?.isConnected ? target : true;
          }}
        >
          <TimelineRestoreConfirmation laterEdits={laterEdits} />
          <DialogFooter>
            <Button
              variant="outline"
              data-testid="timeline-diff-restore-cancel"
              onClick={() => setDialogOpen(false)}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              variant="destructive"
              data-testid="timeline-diff-restore-confirm"
              aria-disabled={restoring || blocked || undefined}
              className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
              onClick={handleRestore}
            >
              {restoring ? <Spinner aria-hidden="true" className="mr-2 size-4" /> : null}
              <span>
                <Trans>Restore</Trans>
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
