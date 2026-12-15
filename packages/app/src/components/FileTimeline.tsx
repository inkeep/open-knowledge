import {
  classifyPublicApiError,
  isPublicApiAnswerObject,
  isPublicApiRouteNotFound,
} from '@inkeep/openknowledge-core/public-api';
import type { ProblemType } from '@inkeep/openknowledge-core/schemas/api';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import {
  GENERIC_AGENT_NAME,
  SERVICE_ACTOR_NAME,
  SYSTEM_WRITER_DISPLAY_NAMES,
} from '@inkeep/openknowledge-core/utils/identity';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { RotateCcw } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { type ContributorKind, ContributorKindIcon } from '@/components/ContributorKindIcon';
import { FileVersionPreview } from '@/components/FileVersionPreview';
import {
  useCoversFileViewer,
  useFileVersionPreviewHost,
} from '@/components/FileVersionPreviewHost';
import {
  FILE_HISTORY_LOADING,
  type FileHistoryFailure,
  fileHistoryFailure,
  relistAnswered,
  relistPending,
  transitionFileHistory,
} from '@/components/file-history-state';
import {
  closingRestoreTarget,
  type FileRestoreOutcome,
  type FileRestoreTarget,
  NO_FILE_RESTORE,
  restoreCloseButtonShown,
  restoreDialogOpen,
  restoreInProgressOrShown,
  shownRestoreOutcome,
  transitionFileRestore,
} from '@/components/file-restore-state';
import { TimelineLoadingRows } from '@/components/TimelineLoadingRows';
import { TimelineTime } from '@/components/TimelineTime';
import { formatAbsoluteTime } from '@/components/timeline-time';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { PanelHeader, PanelTitle } from '@/components/ui/panel';
import { Spinner } from '@/components/ui/spinner';
import { useDocumentAccess } from '@/editor/document-access';
import { useFocusKeptAfterRemoval } from '@/hooks/use-focus-kept-after-removal';
import { useMentionNames } from '@/hooks/use-mention-name';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { AssetNotReadyError } from '@/lib/asset-read';
import { listAssetVersions, lookUpAssetId, restoreAssetVersion } from '@/lib/asset-versions-client';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { formatLocalizedFileSizeWith } from '@/lib/byte-size';
import { CLOUD_UNAVAILABLE_OFFLINE_MESSAGE } from '@/lib/cloud-connection-copy';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import {
  type FileRestoreRefusal,
  fileRestoreRefusalCopy,
  fileRestoreRefusalOf,
  fileRestoreRefusalRelists,
} from '@/lib/file-restore-refusal';
import { messageText } from '@/lib/named-message';
import { type BrainRequestScope, takeBrainRequestScope } from '@/lib/public-api-client';
import { createSelfSchedulingPoll, type SelfSchedulingPoll } from '@/lib/self-scheduling-poll';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';
import { cn } from '@/lib/utils';
import { writerCreditLabel } from '@/lib/writer-credit-label';

const FILE_HISTORY_PAGE_SIZE = 50;
export const FILE_HISTORY_POLL_BASE_MS = 10_000;
const FILE_HISTORY_POLL_MAX_BACKOFF_MS = 60_000;
const JUMP_FLASH_MS = 1600;
const ASSET_NOT_FOUND = 'urn:openknowledge:error:asset-not-found' satisfies ProblemType;
const ASSET_NOT_READY = 'urn:openknowledge:error:asset-not-ready' satisfies ProblemType;

function namesNoReadyFile(error: unknown): boolean {
  if (error instanceof AssetNotReadyError) return true;
  const failure = classifyPublicApiError(error);
  if (failure.source !== 'api' || !failure.defined || !isPublicApiAnswerObject(failure.data))
    return false;
  const { type } = failure.data;
  return (
    (failure.code === 'NOT_FOUND' && type === ASSET_NOT_FOUND) ||
    (failure.code === 'CONFLICT' && type === ASSET_NOT_READY)
  );
}

function answeredServiceUnavailable(error: unknown): boolean {
  const failure = classifyPublicApiError(error);
  return failure.source === 'api' && failure.code === 'SERVICE_UNAVAILABLE';
}

interface HeldPathBinding {
  readonly path: string;
  readonly lifetime: AbortSignal;
  readonly assetId: string;
}

interface PathBinding {
  lookUp(
    path: string,
    options: { readonly scope: BrainRequestScope; readonly signal?: AbortSignal },
  ): Promise<string>;
  forget(): void;
  heldFor(path: string, lifetime: AbortSignal): string | null;
}

function createPathBinding(): PathBinding {
  let asked = 0;
  let answered = 0;
  let held: HeldPathBinding | null = null;
  return {
    async lookUp(path, options) {
      asked += 1;
      const lookup = asked;
      const assetId = await lookUpAssetId(path, options);
      if (lookup > answered) {
        answered = lookup;
        held = { path, lifetime: options.scope.signal, assetId };
      }
      return assetId;
    },
    forget() {
      answered = asked;
      held = null;
    },
    heldFor(path, lifetime) {
      return held !== null && held.path === path && held.lifetime === lifetime
        ? held.assetId
        : null;
    },
  };
}

function historyFailureOf(error: unknown): FileHistoryFailure {
  if (isCloudNetworkError(error)) return 'offline';
  if (isPublicApiRouteNotFound(error) && brainCapabilities().rendererVersionDrift)
    return 'unserved';
  return 'unavailable';
}

type Translate = (message: MessageDescriptor) => string;

function failureCopy(failure: FileHistoryFailure, translate: Translate): string {
  switch (failure) {
    case 'offline':
      return translate(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE);
    case 'unserved':
      return translate(msg`Update OpenKnowledge Desktop to keep working with this brain`);
    case 'unavailable':
      return translate(msg`History unavailable`);
  }
}

function sourceLabel(source: string): MessageDescriptor | null {
  switch (source) {
    case 'upload':
      return msg`Uploaded`;
    case 'agent':
      return msg`By an agent`;
    case 'synced_folder':
      return msg`From a synced folder`;
    case 'editor_save':
      return msg`Created`;
    case 'restored':
      return msg`Restored from an earlier version`;
    case 'existing':
      return null;
    default:
      return msg`Changed`;
  }
}

function previewRestoreStatus(
  status: FileRestoreOutcome,
  checkingFile: boolean,
  listedAssetId: string | undefined,
  pathAssetId: string | null | undefined,
  currentEtag: string | undefined,
  translate: Translate,
): { readonly text: string; readonly refused: boolean } {
  if (
    status.kind === 'refused' &&
    status.refusal === 'unconfirmed' &&
    !checkingFile &&
    listedAssetId === status.assetId
  )
    return currentEtag === status.etag
      ? {
          text: translate(msg`Couldn’t confirm the restore, but the file now holds this version.`),
          refused: false,
        }
      : {
          text: translate(
            msg`Couldn’t confirm the restore, and the file doesn’t hold this version. You can restore it again.`,
          ),
          refused: true,
        };
  return {
    text: restoreStatusCopy(status, checkingFile, listedAssetId, pathAssetId, translate),
    refused: status.kind === 'refused',
  };
}

function versionDetail(source: string, detail: string, translate: Translate): string {
  const message = sourceLabel(source);
  if (message === null) return detail;
  const label = translate(message);
  return translate(msg`${label} · ${detail}`);
}

function restoreStatusCopy(
  status: FileRestoreOutcome,
  checkingFile: boolean,
  listedAssetId: string | undefined,
  pathAssetId: string | null | undefined,
  translate: Translate,
): string {
  switch (status.kind) {
    case 'refused':
      if (status.refusal !== 'unconfirmed')
        return fileRestoreRefusalCopy(status.refusal, translate);
      if (!checkingFile && pathAssetId !== undefined && pathAssetId !== status.assetId)
        return translate(
          msg`Couldn’t confirm whether the restore finished. That file is no longer at this path.`,
        );
      return !checkingFile && listedAssetId === status.assetId
        ? fileRestoreRefusalCopy(status.refusal, translate)
        : translate(msg`Couldn’t confirm the restore. Checking the file’s current version…`);
    case 'restored':
      return translate(
        msg`Restored. Others see it when their view refreshes; synced folders update on their next sync.`,
      );
    case 'unchanged':
      return translate(msg`This version already matches the current file, so nothing changed.`);
  }
}

function writerKindOf({
  createdBy,
  actor,
  source,
}: AssetVersion): Extract<ContributorKind, 'agent' | 'file-system' | 'person' | 'upstream'> {
  if (actor !== null && createdBy === null) {
    if (actor.name === SYSTEM_WRITER_DISPLAY_NAMES.fileSystem) return 'file-system';
    if (actor.name === SERVICE_ACTOR_NAME) return 'upstream';
    return actor.name === GENERIC_AGENT_NAME ? 'agent' : 'person';
  }
  if (actor !== null || source === 'agent') return 'agent';
  return source === 'synced_folder' ? 'file-system' : 'person';
}

function refusalBeforeRestoreSent(error: unknown): FileRestoreRefusal {
  const refusal = fileRestoreRefusalOf(error);
  return refusal === 'unconfirmed' ? 'failed' : refusal;
}

interface SelectedVersion {
  readonly assetId: string;
  readonly entry: AssetVersion;
}

function focusable(element: HTMLElement | undefined): element is HTMLElement {
  return element?.isConnected === true && element.closest('[inert]') === null;
}

interface VersionRowProps {
  readonly entry: AssetVersion;
  readonly current: boolean;
  readonly author: string;
  readonly selected: boolean;
  readonly flashing: boolean;
  readonly unreadable: boolean;
  readonly restoredSource: AssetVersion | undefined;
  readonly previewFailureId: string | undefined;
  readonly onSelect: () => void;
  readonly onJumpToVersion: (version: string) => void;
  readonly registerRow: (element: HTMLDivElement | null) => void;
  readonly registerButton: (element: HTMLButtonElement | null) => void;
}

function VersionRow({
  entry,
  current,
  author,
  selected,
  flashing,
  unreadable,
  restoredSource,
  previewFailureId,
  onSelect,
  onJumpToVersion,
  registerRow,
  registerButton,
}: VersionRowProps) {
  const { t, i18n } = useLingui();
  const now = useActivityClock();
  const restoredLabel =
    restoredSource === undefined
      ? undefined
      : t`Restored to the version from ${formatAbsoluteTime(restoredSource.createdAt, i18n.locale, now)}`;
  return (
    <div
      ref={registerRow}
      data-version={entry.version}
      className={cn(
        'flex flex-col rounded-lg transition-shadow',
        flashing && 'ring-2 ring-ring ring-offset-1 ring-offset-background',
      )}
    >
      <Button
        ref={registerButton}
        variant="ghost"
        data-testid="file-version-row"
        aria-pressed={selected}
        aria-describedby={previewFailureId}
        onClick={onSelect}
        className={cn(
          'h-auto w-full items-start justify-start gap-2.5 rounded-lg px-3 py-2.5 text-start font-normal whitespace-normal',
          selected && 'bg-muted',
        )}
      >
        <span data-testid="file-version-author-icon" className="mt-0.5 shrink-0">
          <ContributorKindIcon kind={writerKindOf(entry)} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span data-testid="file-version-author" className="truncate text-xs text-foreground">
              {author}
            </span>
            {current ? <Badge variant="secondary">{t`Current`}</Badge> : null}
            <TimelineTime
              className="ms-auto shrink-0 text-xs text-muted-foreground/80"
              timestamp={entry.createdAt}
            />
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {versionDetail(
              entry.source,
              formatLocalizedFileSizeWith(entry.size, t, i18n.locale),
              t,
            )}
          </span>
          {unreadable ? (
            <span
              className="truncate text-xs text-muted-foreground"
              data-testid="file-version-row-unreadable"
              aria-hidden={previewFailureId !== undefined || undefined}
            >
              {t`No longer readable`}
            </span>
          ) : null}
        </span>
      </Button>
      {restoredSource !== undefined ? (
        <div className="flex min-w-0 items-center gap-1 ps-9 pe-3 pb-2 text-xs text-muted-foreground">
          <RotateCcw className="size-3 shrink-0" aria-hidden="true" />
          <Button
            variant="link"
            size="xs"
            data-testid="file-version-restored-from"
            className="h-auto min-w-0 shrink justify-start p-0 text-xs font-normal text-muted-foreground hover:text-foreground"
            title={restoredLabel}
            onClick={() => onJumpToVersion(restoredSource.version)}
          >
            <span className="min-w-0 truncate">{restoredLabel}</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

interface FileTimelineProps {
  readonly path: string;
  readonly onScreen: boolean;
  readonly onPreviewShown?: (target?: HTMLElement) => void;
}

export function FileTimeline({ path, onScreen, onPreviewShown }: FileTimelineProps) {
  const { t } = useLingui();
  const { canEdit } = useDocumentAccess();
  const [history, sendHistory] = useReducer(transitionFileHistory, FILE_HISTORY_LOADING);
  const [restore, sendRestore] = useReducer(transitionFileRestore, NO_FILE_RESTORE);
  const [selected, setSelected] = useState<SelectedVersion | null>(null);
  const [flashing, setFlashing] = useState<string | null>(null);
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rowElements = useRef(new Map<string, HTMLDivElement>());
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const [unreadable, setUnreadable] = useState<ReadonlySet<string>>(() => new Set());
  const dialogOpener = useRef<HTMLElement | null>(null);
  const focusPlacedAtClose = useRef<Element | null>(null);
  const currentVersionMirror = useRef<string | null>(null);
  const onScreenRef = useRef(onScreen);
  const awaitingRelist = useRef(false);
  const poll = useRef<SelfSchedulingPoll | null>(null);
  const [pathBinding] = useState(createPathBinding);
  const previewHost = useFileVersionPreviewHost(path);
  const previewFailureId = useId();
  const people = useMentionNames(true);
  const timeline = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useFocusKeptAfterRemoval(timeline, heading);
  const failure = fileHistoryFailure(history);
  const checkingRelist = relistPending(history);
  useCloudOfflineRetry(failure === 'offline' ? t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE) : null, () =>
    sendHistory({ kind: 'reader-restarted' }),
  );

  useEffect(() => () => clearTimeout(flashTimer.current ?? undefined), []);

  useEffect(() => {
    onScreenRef.current = onScreen;
    if (onScreen) poll.current?.resume();
  }, [onScreen]);

  useEffect(() => {
    awaitingRelist.current = checkingRelist;
  }, [checkingRelist]);

  const { reader } = history;
  useEffect(() => {
    const loop = createSelfSchedulingPoll({
      baseMs: FILE_HISTORY_POLL_BASE_MS,
      maxBackoffMs: FILE_HISTORY_POLL_MAX_BACKOFF_MS,
      isPaused: () =>
        document.visibilityState === 'hidden' || (!onScreenRef.current && !awaitingRelist.current),
      poll: async (signal) => {
        const scope = takeBrainRequestScope();
        const assetIdAtPath = async (): Promise<string> => {
          try {
            const assetId = await pathBinding.lookUp(path, { signal, scope });
            sendHistory({ kind: 'binding-observed', reader, assetId });
            return assetId;
          } catch (error) {
            const held = pathBinding.heldFor(path, scope.signal);
            if (held === null || !answeredServiceUnavailable(error)) throw error;
            console.error('[file-history] path lookup refused; listing the file it last named', {
              error,
              assetId: held,
            });
            return held;
          }
        };
        try {
          const assetId = await assetIdAtPath();
          const newest = await listAssetVersions(assetId, {
            limit: FILE_HISTORY_PAGE_SIZE,
            signal,
            scope,
          });
          sendHistory({ kind: 'newest-listed', reader, newest });
          return 'ok';
        } catch (error) {
          if (signal.aborted || scope.signal.aborted) throw error;
          console.error('[file-history] version list failed', { error });
          if (namesNoReadyFile(error)) {
            pathBinding.forget();
            sendHistory({ kind: 'newest-absent', reader });
            return 'error';
          }
          sendHistory({ kind: 'newest-failed', reader, failure: historyFailureOf(error) });
          return 'error';
        }
      },
    });
    poll.current = loop;
    loop.start();
    const onVisibilityChange = () => loop.resume();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      loop.stop();
      if (poll.current === loop) poll.current = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [path, reader, pathBinding]);

  const listing = history.listing;
  const listed = listing.kind === 'listed' ? listing : null;
  const list = listed?.list ?? null;
  const byVersion = new Map((list?.items ?? []).map((entry) => [entry.version, entry]));
  const currentVersion = list?.items[0]?.version ?? null;
  const currentEtag = list?.items[0]?.etag;
  const restoreOutcome = shownRestoreOutcome(restore);
  const selectedListed = selected !== null && selected.assetId === list?.assetId;
  if (selected !== null && !selectedListed && (onScreen || !restoreInProgressOrShown(restore)))
    setSelected(null);
  const selectedEntry = selected?.entry;
  const previewOpen = previewHost !== null && selected !== null;
  const restoring = restore.kind === 'restoring';
  useCoversFileViewer(path, previewOpen);

  function focusRow(version: string | null): boolean {
    const row = version === null ? undefined : rowButtons.current.get(version);
    if (!focusable(row)) return false;
    row.focus();
    return document.activeElement === row;
  }

  useEffect(() => {
    if (pendingFocus === null) return;
    if (!byVersion.has(pendingFocus)) {
      setPendingFocus(null);
      return;
    }
    const target = rowButtons.current.get(pendingFocus);
    if (!focusable(target)) return;
    target.focus();
    setPendingFocus(null);
  });

  function returnFocus(version: string | null): boolean {
    return focusRow(version) || focusRow(currentVersionMirror.current);
  }

  function markUnreadable(version: string) {
    setUnreadable((current) => (current.has(version) ? current : new Set(current).add(version)));
  }

  function closePreview() {
    const version = selectedEntry?.version ?? null;
    setSelected(null);
    focusRow(version);
  }

  function selectVersion(assetId: string, entry: AssetVersion) {
    sendRestore({ kind: 'version-selected' });
    setSelected((value) =>
      value?.assetId === assetId && value.entry.version === entry.version
        ? null
        : { assetId, entry },
    );
  }

  function openRestore(target: FileRestoreTarget) {
    dialogOpener.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sendRestore({ kind: 'opened', target });
  }

  function refuseRestore(refusal: FileRestoreRefusal, assetId: string, entry: AssetVersion) {
    if (refusal === 'unreadable') markUnreadable(entry.version);
    const relists = fileRestoreRefusalRelists(refusal);
    if (relists) sendHistory({ kind: 'relist-requested' });
    sendRestore({
      kind: 'answered',
      answer: { outcome: { kind: 'refused', refusal, assetId, etag: entry.etag }, relists },
    });
  }

  async function confirmRestore({ assetId, entry, ifMatch }: FileRestoreTarget) {
    sendRestore({ kind: 'confirmed' });
    const scope = takeBrainRequestScope();
    let assetAtPath: string;
    try {
      assetAtPath = await pathBinding.lookUp(path, { scope });
    } catch (error) {
      if (namesNoReadyFile(error)) pathBinding.forget();
      const refusal = refusalBeforeRestoreSent(error);
      console.error('[file-history] restore failed', { refusal, error });
      refuseRestore(refusal, assetId, entry);
      return;
    }
    if (assetAtPath !== assetId) {
      refuseRestore('changed', assetId, entry);
      return;
    }
    try {
      const answer = await restoreAssetVersion({ assetId, version: entry.version, ifMatch }, scope);
      const restored = answer.version !== null;
      if (restored && onScreenRef.current) setSelected(null);
      sendHistory({ kind: 'relist-requested' });
      sendRestore({
        kind: 'answered',
        answer: { outcome: { kind: restored ? 'restored' : 'unchanged' }, relists: true },
      });
    } catch (error) {
      const refusal = fileRestoreRefusalOf(error);
      console.error('[file-history] restore failed', { refusal, error });
      refuseRestore(refusal, assetId, entry);
    }
  }

  async function showOlder(assetId: string, cursor: string) {
    sendHistory({ kind: 'older-requested', cursor });
    const scope = takeBrainRequestScope();
    try {
      const assetAtPath = await pathBinding.lookUp(path, { scope });
      if (assetAtPath !== assetId) {
        sendHistory({ kind: 'older-rebound', cursor, assetId: assetAtPath });
        return;
      }
      const older = await listAssetVersions(assetId, {
        limit: FILE_HISTORY_PAGE_SIZE,
        cursor,
        scope,
      });
      sendHistory({ kind: 'older-listed', cursor, older });
      const [firstAppended] = older.items;
      if (older.nextCursor === null && firstAppended !== undefined)
        setPendingFocus(firstAppended.version);
    } catch (error) {
      if (scope.signal.aborted) return;
      console.error('[file-history] older versions failed', { error });
      if (namesNoReadyFile(error)) pathBinding.forget();
      sendHistory(
        namesNoReadyFile(error)
          ? { kind: 'older-absent', cursor }
          : { kind: 'older-failed', cursor, failure: historyFailureOf(error) },
      );
    }
  }

  function jumpToVersion(version: string) {
    setFlashing(version);
    setPendingFocus(version);
    clearTimeout(flashTimer.current ?? undefined);
    flashTimer.current = setTimeout(() => setFlashing(null), JUMP_FLASH_MS);
  }

  const listAnswered = relistAnswered(history);
  useLayoutEffect(() => {
    currentVersionMirror.current = currentVersion;
    if (restore.kind !== 'returning-focus' || !listAnswered) return;
    const focused = document.activeElement;
    if (focused === null || focused === document.body || focused === focusPlacedAtClose.current)
      returnFocus(restore.version);
    focusPlacedAtClose.current = null;
    sendRestore({ kind: 'focus-returned' });
  });

  useEffect(() => {
    if (flashing === null) return;
    rowElements.current.get(flashing)?.scrollIntoView({ block: 'center' });
  }, [flashing]);

  function authorOf({ createdBy, actor }: AssetVersion): string {
    if (createdBy === null && actor?.name === SYSTEM_WRITER_DISPLAY_NAMES.fileSystem)
      return t`Outside change`;
    const rosterName = createdBy === null ? undefined : people.nameOf(createdBy.userId);
    const shown =
      createdBy === null || rosterName === undefined
        ? createdBy
        : { ...createdBy, name: rosterName };
    return messageText(writerCreditLabel({ createdBy: shown, actor }, 'history'));
  }

  function renderVersion(assetId: string, entry: AssetVersion) {
    const source = entry.restoredFrom === null ? undefined : byVersion.get(entry.restoredFrom);
    return (
      <VersionRow
        entry={entry}
        current={entry.version === currentVersion}
        author={authorOf(entry)}
        selected={selectedEntry?.version === entry.version}
        flashing={flashing === entry.version}
        unreadable={unreadable.has(entry.version)}
        restoredSource={source}
        previewFailureId={
          previewOpen && selectedEntry?.version === entry.version ? previewFailureId : undefined
        }
        onSelect={() => selectVersion(assetId, entry)}
        onJumpToVersion={jumpToVersion}
        registerRow={(element) => {
          if (element) rowElements.current.set(entry.version, element);
          else rowElements.current.delete(entry.version);
        }}
        registerButton={(element) => {
          if (element) rowButtons.current.set(entry.version, element);
          else rowButtons.current.delete(entry.version);
        }}
      />
    );
  }

  const restoreCopy =
    restoreOutcome === null
      ? null
      : restoreStatusCopy(restoreOutcome, checkingRelist, list?.assetId, history.pathAssetId, t);
  const restoreRefused = restoreOutcome?.kind === 'refused';

  return (
    <div ref={timeline} className="flex h-full flex-col">
      <PanelHeader>
        <PanelTitle ref={heading} tabIndex={-1} className="outline-none">
          {t`Timeline`}
        </PanelTitle>
      </PanelHeader>
      <div
        role="status"
        aria-live="polite"
        data-testid="file-restore-status"
        className={cn(
          'px-4 pt-3 text-xs',
          restoreCopy === null && 'sr-only',
          restoreRefused ? 'text-destructive' : 'text-muted-foreground',
        )}
      >
        {restoreCopy}
      </div>
      <div className="flex-1 overflow-y-auto subtle-scrollbar scroll-fade-mask">
        {listing.kind === 'loading' && onScreen ? <TimelineLoadingRows /> : null}
        <div
          role="status"
          data-testid="file-history-failure"
          className={cn('px-4 py-3 text-xs text-destructive', failure === null && 'sr-only')}
        >
          {failure === null ? null : failureCopy(failure, t)}
        </div>
        {listed !== null ? (
          <>
            <ol className="flex flex-col gap-1 p-2" aria-label={t`Versions`}>
              {listed.list.items.map((entry) => (
                <li key={entry.version}>{renderVersion(listed.list.assetId, entry)}</li>
              ))}
            </ol>
            {listed.list.items.length <= 1 && listed.list.nextCursor === null ? (
              <p className="px-4 py-3 text-center text-xs text-muted-foreground">
                {t`No earlier versions. Versions are kept from the day file history started.`}
              </p>
            ) : null}
            {listed.list.nextCursor !== null ? (
              <div className="flex flex-col items-center gap-1 px-4 pb-4">
                <Button
                  variant="outline"
                  size="sm"
                  aria-disabled={listed.older.kind === 'loading' || undefined}
                  className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
                  onClick={() => {
                    if (listed.older.kind === 'loading') return;
                    if (listed.list.nextCursor !== null)
                      void showOlder(listed.list.assetId, listed.list.nextCursor);
                  }}
                >
                  {listed.older.kind === 'loading' ? <Spinner aria-hidden="true" /> : null}
                  <span>{t`Show older`}</span>
                </Button>
                <p
                  className={cn(
                    'text-xs text-destructive',
                    listed.older.kind !== 'failed' && 'sr-only',
                  )}
                  role="status"
                >
                  {listed.older.kind === 'failed' ? failureCopy(listed.older.failure, t) : null}
                </p>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
      {previewHost !== null && selected !== null
        ? createPortal(
            <FileVersionPreview
              key={selected.entry.version}
              path={path}
              assetId={selected.assetId}
              entry={selected.entry}
              current={selected.entry.version === currentVersion}
              restoreOutcome={
                onScreen || restoreOutcome === null
                  ? null
                  : previewRestoreStatus(
                      restoreOutcome,
                      checkingRelist,
                      list?.assetId,
                      history.pathAssetId,
                      currentEtag,
                      t,
                    )
              }
              onRestore={
                canEdit && selectedListed && currentEtag !== undefined
                  ? () =>
                      openRestore({
                        assetId: selected.assetId,
                        entry: selected.entry,
                        ifMatch: currentEtag,
                      })
                  : null
              }
              onClose={closePreview}
              onUnreadable={() => markUnreadable(selected.entry.version)}
              failureId={previewFailureId}
              {...(onPreviewShown === undefined ? {} : { onShown: onPreviewShown })}
            />,
            previewHost,
          )
        : null}
      <Dialog
        open={restoreDialogOpen(restore)}
        onOpenChange={(open) => {
          if (!open) sendRestore({ kind: 'cancelled' });
        }}
      >
        <DialogContent
          data-testid="file-version-restore-dialog"
          showCloseButton={restoreCloseButtonShown(restore)}
          finalFocus={() => {
            const closing = closingRestoreTarget(restore);
            if (closing === null) return false;
            queueMicrotask(() => {
              if (!returnFocus(closing.entry.version)) {
                const opener = dialogOpener.current ?? undefined;
                (focusable(opener) ? opener : heading.current)?.focus();
              }
              focusPlacedAtClose.current = document.activeElement;
              sendRestore({ kind: 'dialog-closed', relistAnswered: listAnswered });
            });
            return false;
          }}
        >
          <DialogHeader>
            <DialogTitle>{t`Restore to this version?`}</DialogTitle>
            <DialogDescription>
              {t`The current version stays in history. An edit in a teammate’s synced folder that hasn’t synced yet is kept, as a conflict copy or as the newest version.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              data-testid="file-version-restore-cancel"
              aria-disabled={restoring || undefined}
              className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
              onClick={() => sendRestore({ kind: 'cancelled' })}
            >
              {t`Cancel`}
            </Button>
            <Button
              data-testid="file-version-restore-confirm"
              aria-disabled={restoring || undefined}
              className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
              onClick={() => {
                if (restore.kind === 'confirming') void confirmRestore(restore.target);
              }}
            >
              {restoring ? <Spinner data-icon="inline-start" aria-hidden="true" /> : null}
              <span>{t`Restore`}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
