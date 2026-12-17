// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { isManagedArtifactRoom } from '@inkeep/openknowledge-core/constants/cc1';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeftRight, ChevronDown, ChevronRight, Undo2 } from 'lucide-react';
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ContributorKindIcon, contributorKindOf } from '@/components/ContributorKindIcon';
import { TimelineLoadingRows } from '@/components/TimelineLoadingRows';
import { TimelineRestoreConfirmation } from '@/components/TimelineRestoreConfirmation';
import { TimelineTime } from '@/components/TimelineTime';
import { timelineHistory, withOlderPage } from '@/components/timeline-older-versions';
import { UnsettledRestoreNotice } from '@/components/UnsettledRestoreNotice';
import { Button } from '@/components/ui/base-button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/base-dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { PanelEmpty, PanelError, PanelHeader, PanelTitle } from '@/components/ui/panel';
import { Spinner } from '@/components/ui/spinner';
import { useDocumentAccess } from '@/editor/document-access';
import { useDeferredAnnouncement } from '@/hooks/use-deferred-announcement';
import { cloudUnavailableOfflineCopy } from '@/lib/cloud-connection-copy';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import { useBrainReadScope } from '@/lib/data/brain-read-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  documentVersionsOptions,
  isUnreadableHistoryAnswer,
  listOlderDocumentVersions,
  type VersionListing,
} from '@/lib/document-versions-client';
import { historyRefusalMessage } from '@/lib/history-refusal';
import {
  assertNeverRestoreOutcome,
  cancelRestore,
  restoreVersion,
  showRestoreFailure,
  useRestoreBlockedReason,
} from '@/lib/history-restore';
import { messageContent, messageText, type ProseMessage } from '@/lib/named-message';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import {
  clientOutdatedGuidance,
  gatewayFailureGuidance,
  unreadableAnswerGuidance,
} from '@/lib/public-api-guidance';
import {
  closeTimelineDiff,
  openTimelineDiff,
  useTimelineDiffView,
} from '@/lib/timeline-diff-store';
import {
  markVersionUnreadable,
  useFocusLeavesWhenUnreadable,
  useVersionUnreadable,
} from '@/lib/unreadable-versions-store';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';
import { cn } from '@/lib/utils';
import { brainWriterCreditLabel } from '@/lib/writer-credit-label';

interface TimelineContentProps {
  documentPath: string;
  onScreen: boolean;
}

interface HistoryFailure {
  readonly documentPath: string;
  readonly error: unknown;
}

const OLDER_LOADING_ANNOUNCEMENT_DELAY_MS = 100;

type Translate = (descriptor: MessageDescriptor) => string;

type OlderRequest =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly failure: unknown };

interface OlderVersions {
  readonly identity: string;
  readonly loaded: VersionListing | null;
  readonly request: OlderRequest | null;
  readonly added: number | null;
}

type TimelineFocus =
  | { readonly kind: 'row'; readonly version: string }
  | { readonly kind: 'title' };

function noOlderVersions(identity: string): OlderVersions {
  return { identity, loaded: null, request: null, added: null };
}

function focusAfterOlderPage(before: VersionListing, after: VersionListing): TimelineFocus | null {
  const beforeVersions = new Set(before.entries.map((entry) => entry.version));
  const added = after.entries.find((entry) => !beforeVersions.has(entry.version));
  if (added !== undefined) return { kind: 'row', version: added.version };
  if (after.nextCursor !== null) return null;
  const last = after.entries.at(-1);
  return last === undefined ? { kind: 'title' } : { kind: 'row', version: last.version };
}

type TimelineHistoryFailure =
  | 'offline'
  | 'gateway'
  | 'outdated'
  | 'unreadable'
  | 'refused'
  | 'retry';

function historyFailureOf(error: unknown): TimelineHistoryFailure {
  if (isUnreadableHistoryAnswer(error)) return 'unreadable';
  if (isCloudNetworkError(error)) return 'offline';
  const failure = classifyPublicApiError(error);
  if (failure.source === 'gateway') return 'gateway';
  switch (failure.kind) {
    case 'unauthorized':
    case 'forbidden':
      return 'refused';
    case 'client-outdated':
      return 'outdated';
    case 'malformed-response':
      return 'unreadable';
    default:
      return 'retry';
  }
}

function historyFailureCopy(failure: TimelineHistoryFailure, translate: Translate): string {
  switch (failure) {
    case 'offline':
      return cloudUnavailableOfflineCopy();
    case 'gateway':
      return gatewayFailureGuidance();
    case 'outdated':
      return clientOutdatedGuidance();
    case 'unreadable':
      return unreadableAnswerGuidance();
    case 'refused':
      return translate(msg`Access was refused. Check your sign-in and brain permissions.`);
    case 'retry':
      return translate(historyRefusalMessage('unavailable'));
  }
}

function OlderVersionsLoadingAnnouncement() {
  const { t } = useLingui();
  const announced = useDeferredAnnouncement(OLDER_LOADING_ANNOUNCEMENT_DELAY_MS);
  return announced ? t`Loading` : null;
}

type EntryDescriptor = { kind: 'rename'; from: string; to: string } | { kind: 'edit' };

function classifyEntry(entry: TimelineEntry): EntryDescriptor {
  return entry.rename === null ? { kind: 'edit' } : { kind: 'rename', ...entry.rename };
}

function docLeaf(path: string): string {
  return path.split('/').pop() ?? path;
}

function shownCredit(credit: WriterCredit): WriterCredit {
  const { createdBy } = credit;
  if (createdBy === null || createdBy.name !== '' || createdBy.email === '') return credit;
  return { ...credit, createdBy: { ...createdBy, name: createdBy.email } };
}

function contributorLabel(credit: WriterCredit, translate: Translate): ProseMessage {
  if (contributorKindOf(credit) === 'file-system') return translate(msg`Outside change`);
  return brainWriterCreditLabel(shownCredit(credit));
}

function displayAuthor(entry: TimelineEntry, translate: Translate): string {
  return entry.contributors
    .map((contributor) => messageText(contributorLabel(contributor, translate)))
    .join(', ');
}

interface SummaryBulletsProps {
  summaries: string[];
}

const TIMELINE_INLINE_BUTTON_CLASS =
  'rounded-none border-0 p-0 font-normal select-text focus-visible:ring-0 focus-visible:[outline:revert] active:translate-none!';

function keyedByOccurrence(texts: readonly string[]): { key: string; text: string }[] {
  const seen = new Map<string, number>();
  return texts.map((text) => {
    const occurrence = seen.get(text) ?? 0;
    seen.set(text, occurrence + 1);
    return { key: `${occurrence}:${text}`, text };
  });
}

function SummaryBullets({ summaries }: SummaryBulletsProps) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  if (summaries.length === 0) return null;
  const [first, ...rest] = summaries;
  const hidden = rest.length;
  return (
    <div className="mt-0.5">
      <ul id={listId} className="list-none">
        <li className="text-xs text-foreground/90">
          <span aria-hidden="true">• </span>
          {first}
        </li>
        {expanded &&
          keyedByOccurrence(rest).map(({ key, text }) => (
            <li key={key} className="text-xs text-foreground/90">
              <span aria-hidden="true">• </span>
              {text}
            </li>
          ))}
      </ul>
      {rest.length > 0 && (
        <Button
          type="button"
          variant={null}
          size={null}
          aria-expanded={expanded}
          aria-controls={listId}
          className={
            TIMELINE_INLINE_BUTTON_CLASS +
            ' gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer'
          }
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((prev) => !prev);
          }}
        >
          {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
          <span>{expanded ? <Trans>Hide</Trans> : <Trans>Show {hidden} more</Trans>}</span>
        </Button>
      )}
    </div>
  );
}

function EntryDetail({ descriptor }: { descriptor: EntryDescriptor }) {
  const { t } = useLingui();

  if (descriptor.kind === 'rename') {
    return (
      <p
        className="flex items-center gap-1 truncate text-xs text-muted-foreground"
        title={`${descriptor.from} → ${descriptor.to}`}
      >
        <ArrowLeftRight className="size-3 shrink-0" aria-hidden />
        <span className="truncate">
          {t`Renamed ${docLeaf(descriptor.from)} → ${docLeaf(descriptor.to)}`}
        </span>
      </p>
    );
  }

  return null;
}

interface EntryRowProps {
  entry: TimelineEntry;
  documentPath: string;
  laterEdits: number;
  onRestoreSuccess: () => void;
  takesFocus: boolean;
  onFocusTaken: () => void;
}

function EntryRow({
  entry,
  documentPath,
  laterEdits,
  onRestoreSuccess,
  takesFocus,
  onFocusTaken,
}: EntryRowProps) {
  const { t } = useLingui();
  const translate: Translate = (descriptor) => t(descriptor);
  const { canEdit } = useDocumentAccess();
  const authorLabel = displayAuthor(entry, translate);
  const descriptor = classifyEntry(entry);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const pausedReason = useRestoreBlockedReason(documentPath);
  const blocked = pausedReason !== null;
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);
  const restoreButtonRef = useRef<HTMLButtonElement | null>(null);
  const rowButtonRef = useRef<HTMLButtonElement | null>(null);
  const timeId = useId();
  const detailsId = useId();
  const activeDiff = useTimelineDiffView();
  const isActive =
    activeDiff?.documentPath === documentPath && activeDiff.version === entry.version;
  useFocusLeavesWhenUnreadable(documentPath, entry.version, restoreButtonRef, rowButtonRef);
  const unreadable = useVersionUnreadable(documentPath, entry.version);
  useEffect(() => {
    if (!takesFocus) return;
    rowButtonRef.current?.focus();
    onFocusTaken();
  }, [takesFocus, onFocusTaken]);

  const handleActivate = () => {
    rowButtonRef.current?.focus({ preventScroll: true });
    openTimelineDiff({
      documentPath,
      version: entry.version,
      parentVersion: entry.previousVersion,
      laterEdits,
      authorLabel,
      timestamp: entry.endedAt,
    });
  };

  function handleCancelDialog() {
    if (abortRef.current !== null) cancelRestore(abortRef.current);
    abortRef.current = null;
    setRestoring(false);
    setDialogOpen(false);
  }

  async function handleRestore() {
    if (abortRef.current !== null || blocked) return;
    setRestoring(true);
    const controller = new AbortController();
    abortRef.current = controller;
    const outcome = await restoreVersion(documentPath, entry.version, controller.signal);
    if (abortRef.current === controller) abortRef.current = null;
    if (controller.signal.aborted) return;
    setRestoring(false);
    switch (outcome.kind) {
      case 'busy':
        return;
      case 'restored':
        setDialogOpen(false);
        onRestoreSuccess();
        return;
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
            rowButtonRef.current?.focus();
          }
          setDialogOpen(false);
          markVersionUnreadable(documentPath, entry.version);
        }
        showRestoreFailure(outcome);
        return;
      default:
        assertNeverRestoreOutcome(outcome);
    }
  }

  const blockedReason = restoring ? undefined : (pausedReason ?? undefined);

  const lines: { key: string; icon: ReactNode; label: ReactNode }[] = entry.contributors.map(
    (contributor, index) => ({
      key: `${index}:${contributor.createdBy?.id ?? ''}:${contributor.actor?.name ?? ''}`,
      icon: (
        <ContributorKindIcon
          kind={contributorKindOf(contributor)}
          agentName={contributor.actor?.name}
        />
      ),
      label: messageContent(contributorLabel(contributor, translate)),
    }),
  );

  return (
    <>
      <div className="flex flex-col rounded-lg">
        <div
          role="presentation"
          data-testid="timeline-entry"
          className={[
            'relative flex w-full flex-col gap-0.5 rounded-lg px-3 py-2.5 text-left transition-colors cursor-pointer',
            isActive ? 'bg-muted' : 'hover:bg-muted/80',
          ].join(' ')}
          onClick={handleActivate}
        >
          <div className="flex items-center gap-2">
            <Button
              ref={rowButtonRef}
              type="button"
              variant={null}
              size={null}
              aria-pressed={isActive}
              aria-labelledby={`${timeId} ${detailsId}`}
              data-testid="timeline-entry-open"
              data-timeline-entry-version={entry.version}
              className="min-w-0 shrink border-0 p-0 select-text focus-visible:ring-0 active:translate-none! after:pointer-events-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:outline-hidden focus-visible:after:ring-2 focus-visible:after:ring-ring"
            >
              <TimelineTime
                id={timeId}
                className="min-w-0 truncate text-xs font-medium text-foreground"
                timestamp={entry.endedAt}
              />
            </Button>
            <span className="ms-auto flex shrink-0 items-center">
              {unreadable ? (
                <span
                  className="text-xs text-muted-foreground"
                  data-testid="timeline-entry-unreadable"
                >
                  {t`No longer readable`}
                </span>
              ) : canEdit ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        ref={restoreButtonRef}
                        variant="ghost"
                        size="icon"
                        className="size-5 hover:text-destructive aria-disabled:bg-transparent! aria-disabled:text-muted-foreground! aria-disabled:translate-y-0! aria-disabled:transform-none! aria-disabled:opacity-50"
                        data-testid="timeline-entry-restore"
                        aria-label={t`Restore to this point`}
                        aria-description={blockedReason}
                        aria-disabled={restoring || blocked || undefined}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (restoring || blocked) return;
                          if (laterEdits > 0) setDialogOpen(true);
                          else handleRestore();
                        }}
                      />
                    }
                  >
                    {restoring ? (
                      <Spinner aria-hidden="true" className="size-3" />
                    ) : (
                      <Undo2 className="size-3" />
                    )}
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {blockedReason ?? t`Restore to this point`}
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </span>
          </div>

          <div id={detailsId} className="min-w-0 space-y-0.5 ps-3">
            <div className="space-y-0.5" data-testid="timeline-entry-contributors">
              {lines.map((line) => (
                <div
                  key={line.key}
                  className="flex items-center gap-2.5"
                  data-testid="timeline-entry-contributor"
                >
                  <span className="shrink-0" data-testid="timeline-entry-contributor-icon">
                    {line.icon}
                  </span>
                  <span
                    className="min-w-0 truncate text-xs text-foreground"
                    data-testid="timeline-entry-contributor-name"
                  >
                    {line.label}
                  </span>
                </div>
              ))}
            </div>
            <SummaryBullets summaries={entry.summaries} />
            <EntryDetail descriptor={descriptor} />
          </div>
        </div>
      </div>

      <Dialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (!next) handleCancelDialog();
          else setDialogOpen(true);
        }}
      >
        <DialogContent
          finalFocus={() => {
            const target = restoreButtonRef.current?.isConnected
              ? restoreButtonRef.current
              : rowButtonRef.current;
            return target?.isConnected ? target : true;
          }}
        >
          <TimelineRestoreConfirmation laterEdits={laterEdits} />
          <DialogFooter>
            <Button
              variant="outline"
              data-testid="timeline-entry-restore-cancel"
              onClick={handleCancelDialog}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              variant="destructive"
              data-testid="timeline-entry-restore-confirm"
              aria-description={blockedReason}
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
    </>
  );
}

export function TimelineContent({ documentPath, onScreen }: TimelineContentProps) {
  const { t } = useLingui();
  const scope = useBrainReadScope();
  const readable = documentPath !== '' && !isManagedArtifactRoom(documentPath);
  const historyOptions = documentVersionsOptions(scope, documentPath);
  const versions = useQuery(
    {
      ...historyOptions,
      enabled: readable,
      refetchInterval: onScreen ? historyOptions.refetchInterval : false,
    },
    queryClient,
  );
  const [lastFailure, setLastFailure] = useState<HistoryFailure | null>(null);
  if (
    versions.isError &&
    (lastFailure?.documentPath !== documentPath || lastFailure.error !== versions.error)
  ) {
    setLastFailure({ documentPath, error: versions.error });
  }
  const failure: Pick<HistoryFailure, 'error'> | null = versions.isError
    ? { error: versions.error }
    : versions.data === undefined && lastFailure?.documentPath === documentPath
      ? lastFailure
      : null;
  const error =
    failure === null
      ? null
      : isCloudNetworkError(failure.error)
        ? cloudUnavailableOfflineCopy()
        : t`History unavailable`;
  const loading = readable && versions.isPending && error === null;
  const identity = JSON.stringify([scope.brainId, documentPath]);
  const [older, setOlder] = useState<OlderVersions>(() => noOlderVersions(identity));
  const [pendingFocus, setPendingFocus] = useState<TimelineFocus | null>(null);
  if (older.identity !== identity) {
    setOlder(noOlderVersions(identity));
    setPendingFocus(null);
  }
  const requestCount = useRef(0);
  const activeRequest = useRef(0);
  const shownIdentity = useRef({ identity, generation: 0 });
  const showOlderRef = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (shownIdentity.current.identity === identity) return;
    shownIdentity.current = { identity, generation: shownIdentity.current.generation + 1 };
  }, [identity]);
  const own = older.identity === identity ? older : noOlderVersions(identity);
  const history: VersionListing | null =
    versions.data === undefined ? null : timelineHistory(versions.data, own.loaded);
  const continuation = history?.nextCursor ?? null;
  const loadingOlder = own.request?.kind === 'loading';
  const olderFailureError = own.request?.kind === 'failed' ? own.request.failure : null;
  const olderFailure = olderFailureError === null ? null : historyFailureOf(olderFailureError);
  const olderFailureCopy =
    olderFailure === null ? null : historyFailureCopy(olderFailure, (descriptor) => t(descriptor));
  const entries = history?.entries ?? [];
  const pendingRowMissing =
    pendingFocus?.kind === 'row' &&
    !entries.some((entry) => entry.version === pendingFocus.version);
  useCloudOfflineRetry(error, () => void versions.refetch());
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (pendingFocus?.kind === 'title') titleRef.current?.focus();
    if (pendingFocus?.kind === 'title' || pendingRowMissing) setPendingFocus(null);
  }, [pendingFocus, pendingRowMissing]);

  function handleRestoreSuccess() {
    closeTimelineDiff();
  }

  async function showOlder(shown: VersionListing, cursor: string) {
    if (loadingOlder) return;
    const request = ++requestCount.current;
    activeRequest.current = request;
    const { generation } = shownIdentity.current;
    const scope = takeBrainRequestScope();
    const owns = () =>
      activeRequest.current === request && shownIdentity.current.generation === generation;
    const { loaded } = own;
    setOlder({ identity, loaded, request: { kind: 'loading' }, added: null });
    try {
      const page = await listOlderDocumentVersions(documentPath, cursor, scope);
      if (!owns()) return;
      activeRequest.current = 0;
      if (page.kind === 'absent') {
        setOlder({ identity, loaded, request: null, added: null });
        void versions.refetch();
        return;
      }
      const withPage = withOlderPage(shown, page.listing);
      setOlder({
        identity,
        loaded: withPage,
        request: null,
        added: withPage.entries.length - shown.entries.length,
      });
      if (withPage.nextCursor !== null) return;
      if (document.activeElement !== showOlderRef.current) return;
      const newest = queryClient.getQueryData(historyOptions.queryKey) ?? shown;
      setPendingFocus(
        focusAfterOlderPage(timelineHistory(newest, loaded), timelineHistory(newest, withPage)),
      );
    } catch (failure) {
      if (!owns()) return;
      activeRequest.current = 0;
      setOlder({
        identity,
        loaded,
        request: scope.signal.aborted ? null : { kind: 'failed', failure },
        added: null,
      });
    }
  }

  useCloudOfflineRetry(olderFailureError, () => {
    if (history === null || continuation === null) return;
    void showOlder(history, continuation);
  });

  return (
    <div className="flex h-full flex-col">
      <PanelHeader>
        <PanelTitle ref={titleRef} tabIndex={-1}>
          <Trans>Timeline</Trans>
        </PanelTitle>
      </PanelHeader>
      <div className="flex-1 overflow-y-auto subtle-scrollbar scroll-fade-mask">
        <UnsettledRestoreNotice
          documentPath={documentPath}
          onFocusLeave={() => titleRef.current?.focus()}
        />
        {loading && onScreen && <TimelineLoadingRows />}

        {!loading && error && (
          <div className="px-4 py-3">
            <PanelError>{error}</PanelError>
          </div>
        )}

        {!loading && !error && entries.length === 0 && continuation === null && (
          <div className="px-4 py-3">
            <PanelEmpty>
              <Trans>No history yet</Trans>
            </PanelEmpty>
          </div>
        )}

        {!loading && !error && entries.length > 0 && (
          <div className="flex flex-col gap-1 p-2">
            {entries.map((entry, index) => (
              <EntryRow
                key={entry.version}
                entry={entry}
                documentPath={documentPath}
                laterEdits={index}
                onRestoreSuccess={handleRestoreSuccess}
                takesFocus={pendingFocus?.kind === 'row' && pendingFocus.version === entry.version}
                onFocusTaken={() => setPendingFocus(null)}
              />
            ))}
          </div>
        )}

        {!loading &&
          !error &&
          history !== null &&
          (continuation !== null || own.request !== null || own.added !== null) && (
            <div className="relative flex flex-col items-center gap-1 px-4 pb-4">
              {continuation !== null && (
                <Button
                  ref={showOlderRef}
                  variant="outline"
                  size="sm"
                  aria-disabled={loadingOlder || undefined}
                  className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
                  onClick={() => void showOlder(history, continuation)}
                >
                  {loadingOlder ? <Spinner aria-hidden="true" /> : null}
                  <span>{t`Show older`}</span>
                </Button>
              )}
              <p
                data-testid="timeline-show-older-status"
                className={cn('text-xs text-destructive', olderFailureCopy === null && 'sr-only')}
                role="status"
              >
                {loadingOlder ? (
                  <OlderVersionsLoadingAnnouncement />
                ) : olderFailureCopy !== null ? (
                  <span>{olderFailureCopy}</span>
                ) : own.added === null ? null : (
                  <span>
                    {t`${plural(own.added, { one: '# older version loaded', other: '# older versions loaded' })}`}
                    {continuation === null ? (
                      <span>
                        {' '}
                        <Trans>No earlier versions.</Trans>
                      </span>
                    ) : null}
                  </span>
                )}
              </p>
            </div>
          )}
      </div>
    </div>
  );
}
