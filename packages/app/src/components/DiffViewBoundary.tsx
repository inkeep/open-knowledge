import type {
  CloudFolderConflictShape,
  CloudFolderConflictStrategy,
  CloudFolderSafety,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { ConflictEntryWire } from '@inkeep/openknowledge-core/schemas/api';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/base-button';
import { useConflictFooterHeightVar } from '@/hooks/use-conflict-footer-height';
import { getCloudBrain } from '@/lib/brain-capabilities';
import { fetchCloudFolderSafety, useCloudFolderState } from '@/lib/cloud-folder-state';
import { toast } from '@/lib/toast';
import { ConflictFilePreview } from './ConflictFilePreview';
import { ConflictView } from './ConflictView';
import { renderFilePath } from './entity-name';
import {
  type ConflictResolveStrategy,
  type ConflictSides,
  conflictSource,
  type ResolveConflictResult,
  stageCloudConflict,
  unstageCloudConflict,
} from './resolve-conflict-dispatch';

interface PendingStage {
  readonly strategy: ConflictResolveStrategy;
  readonly content?: string;
}

function resolutionStrategyOf(
  strategy: ConflictResolveStrategy,
  shape: CloudFolderConflictShape,
): CloudFolderConflictStrategy {
  switch (strategy) {
    case 'mine':
      return 'mine';
    case 'theirs':
      return 'cloud';
    case 'both':
      return 'both';
    case 'content':
      return 'content';
    case 'delete':
      return shape === 'modify-delete' ? 'cloud' : 'mine';
  }
}

function useStagedChoiceLabel() {
  const { t } = useLingui();
  return (strategy: CloudFolderConflictStrategy, shape: CloudFolderConflictShape): string => {
    if (shape === 'delete-modify')
      return strategy === 'mine' ? t`Keep file deleted` : t`Restore with remote changes`;
    if (shape === 'modify-delete')
      return strategy === 'mine' ? t`Keep this computer's version` : t`Accept their deletion`;
    switch (strategy) {
      case 'mine':
        return t`Keep this computer's version`;
      case 'cloud':
        return t`Use the cloud version`;
      case 'both':
        return t`Keep both as separate files`;
      case 'content':
        return t`Use the merged version`;
    }
  };
}

function HeldConflictNotice({
  noticeRef,
  openerRef,
  viewRef,
  stagedLabel,
  stagedCurrent,
  refreshFailed,
  onRefresh,
  pendingLabel,
  busy,
  onStage,
  onCancel,
  onUnstage,
}: {
  noticeRef: RefObject<HTMLDivElement | null>;
  openerRef: RefObject<HTMLElement | null>;
  viewRef: RefObject<HTMLDivElement | null>;
  stagedLabel: string | null;
  stagedCurrent: boolean;
  refreshFailed: boolean;
  onRefresh: () => void;
  pendingLabel: string | null;
  busy: boolean;
  onStage: () => void;
  onCancel: () => void;
  onUnstage: () => void;
}) {
  useLayoutEffect(() => {
    const notice = noticeRef.current;
    return () => {
      if (!notice?.contains(document.activeElement)) return;
      const opener = openerRef.current;
      const target = opener?.isConnected && !opener.matches(':disabled') ? opener : viewRef.current;
      target?.focus();
    };
  }, [noticeRef, openerRef, viewRef]);

  return (
    <div
      ref={noticeRef}
      tabIndex={-1}
      role="status"
      className="flex flex-shrink-0 flex-col gap-2 border-b bg-muted/40 px-6 py-3 text-sm"
      data-testid="conflict-held-notice"
    >
      <p className="font-medium">
        <Trans>Folder sync is paused</Trans>
      </p>
      <p className="text-muted-foreground">
        <Trans>
          A choice made here is staged, not applied. It applies only after this folder's changes are
          reviewed and applied.
        </Trans>
      </p>
      {stagedLabel === null ? null : (
        <div className="flex flex-wrap items-center gap-3" data-testid="conflict-staged">
          <p>
            {stagedCurrent ? (
              <Trans>
                Staged: {stagedLabel}. Not applied yet. Choose another option to change it.
              </Trans>
            ) : (
              <Trans>Last confirmed staged choice: {stagedLabel}.</Trans>
            )}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            data-testid="conflict-unstage"
            onClick={onUnstage}
          >
            <Trans>Unstage</Trans>
          </Button>
        </div>
      )}
      {refreshFailed ? (
        <div
          role="alert"
          data-testid="conflict-refresh-error"
          className="flex flex-wrap items-center gap-3"
        >
          <p>
            <Trans>Couldn't refresh the staged choice. Your merge is still open.</Trans>
          </p>
          <Button type="button" size="sm" variant="outline" onClick={onRefresh}>
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
      {pendingLabel === null ? null : (
        <div className="flex flex-wrap items-center gap-3" data-testid="conflict-stage-pending">
          <p>
            <Trans>Your choice: {pendingLabel}</Trans>
          </p>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            data-testid="conflict-stage-confirm"
            onClick={onStage}
          >
            <Trans>Stage this choice</Trans>
          </Button>
          <Button type="button" size="sm" variant="ghost-mono" disabled={busy} onClick={onCancel}>
            <Trans>Cancel</Trans>
          </Button>
        </div>
      )}
    </div>
  );
}

interface DiffViewBoundaryProps {
  documentPath: string;
  conflict: ConflictEntryWire;
}

export function DiffViewBoundary({ documentPath, conflict }: DiffViewBoundaryProps) {
  const { t } = useLingui();
  const filePath = conflict.file;
  const path = renderFilePath(filePath);
  const cloudBrainUrl = getCloudBrain()?.projectUrl ?? null;
  const folderState = useCloudFolderState(cloudBrainUrl);
  const hasHolds = (folderState?.safety?.holds.length ?? 0) > 0;
  const [sidesEpoch, setSidesEpoch] = useState(0);
  const identity = JSON.stringify([cloudBrainUrl, conflict]);
  function signalFor(status: CloudFolderSafety | null | undefined) {
    return JSON.stringify([
      identity,
      status?.bindingId,
      status?.generation,
      status?.stagedChoicesRevision,
      (status?.holds.length ?? 0) > 0,
    ]);
  }
  const choiceSignal = signalFor(folderState?.safety);
  const loadKey = JSON.stringify([choiceSignal, sidesEpoch]);
  const [loadedSides, setLoadedSides] = useState<
    (ConflictSides & { identity: string; choiceSignal: string }) | null
  >(null);
  const sides = loadedSides?.identity === identity ? loadedSides : null;
  const noticeRef = useRef<HTMLDivElement>(null);
  const focusAfterChoice = useRef<'unstage' | 'opener' | 'notice' | null>(null);
  const pendingOpener = useRef<HTMLElement | null>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const [fetchFailed, setFetchFailed] = useState(false);
  const [isResolving, setIsResolving] = useState(false);
  const staged = sides?.stagedChoice ?? null;
  const [heldByResult, setHeldByResult] = useState(false);
  const [pending, setPending] = useState<PendingStage | null>(null);
  const stagedChoiceLabel = useStagedChoiceLabel();
  const held = sides !== null && (hasHolds || heldByResult);
  useEffect(() => {
    if ((folderState?.safety?.holds.length ?? 0) === 0) setHeldByResult(false);
  }, [folderState?.safety]);

  useEffect(() => {
    if (!held) setPending(null);
  }, [held]);

  function focusForAction() {
    const ownsFocus = viewRef.current?.contains(document.activeElement) ?? false;
    if (ownsFocus) (noticeRef.current ?? viewRef.current)?.focus();
    return ownsFocus;
  }

  const hasStrategyFooter = sides !== null && sides.kind !== 'both-modified';
  const strategyFooterRef = useConflictFooterHeightVar(hasStrategyFooter);

  useEffect(() => {
    console.warn(
      JSON.stringify({ event: 'editor-area-swap-to-diffview', 'doc.name': documentPath }),
    );
    return () => {
      console.warn(
        JSON.stringify({ event: 'editor-area-swap-from-diffview', 'doc.name': documentPath }),
      );
    };
  }, [documentPath]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: loadKey covers conflict identity and only daemon signals that can invalidate the staged choice
  useEffect(() => {
    let cancelled = false;
    setFetchFailed(false);
    void conflictSource.fetchSides(conflict).then((result) => {
      if (cancelled) return;
      if (result === null || result.file !== conflict.file) {
        setFetchFailed(true);
      } else {
        setLoadedSides({
          ...result,
          identity,
          choiceSignal,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadKey]);

  useEffect(() => {
    const next = focusAfterChoice.current;
    if (next === null) return;
    focusAfterChoice.current = null;
    const notice = noticeRef.current;
    const target =
      next === 'unstage'
        ? (notice?.querySelector<HTMLElement>('[data-testid="conflict-unstage"]') ??
          viewRef.current)
        : next === 'notice'
          ? (notice ?? viewRef.current)
          : pendingOpener.current?.isConnected && !pendingOpener.current.matches(':disabled')
            ? pendingOpener.current
            : (notice ?? viewRef.current);
    target?.focus();
  });

  function handleResolveResult(
    result: ResolveConflictResult,
    failureMessage: ReactNode,
    missingConflictDescription: ReactNode = path,
    missingConflictSeverity: 'info' | 'warning' = 'info',
  ) {
    if (result.ok) return;
    if (result.reason === 'held') {
      setHeldByResult(true);
      toast.show({ title: result.detail, tone: 'info' });
      return;
    }
    if (result.reason === 'stale') {
      setSidesEpoch((epoch) => epoch + 1);
      toast.show({ title: result.detail, tone: 'info' });
      return;
    }
    if (result.reason === 'no-conflict-tracked') {
      toast.show({
        title: t`No conflict is tracked for this path.`,
        tone: missingConflictSeverity,
        description: missingConflictDescription,
      });
      return;
    }
    toast.show({ title: failureMessage, tone: 'error', description: result.detail });
  }

  async function stageChoice(choice: PendingStage, focusOwned: boolean) {
    if (sides === null) return;
    setIsResolving(true);
    const result = await stageCloudConflict({ conflict, sides, ...choice });
    setIsResolving(false);
    if (result.ok) {
      if (focusOwned) focusAfterChoice.current = 'unstage';
      setPending(null);
      setLoadedSides((current) =>
        current?.identity === identity
          ? { ...current, stagedChoice: result.staged, choiceSignal: signalFor(result.status) }
          : current,
      );
      setFetchFailed(false);
      setSidesEpoch((epoch) => epoch + 1);
      toast.show({
        title: (
          <Trans>
            Staged your choice for {path}. It applies after this folder's changes are reviewed and
            applied.
          </Trans>
        ),
        tone: 'success',
      });
      return;
    }
    if (result.reason === 'not-held') {
      if (focusOwned) focusAfterChoice.current = pending === null ? 'notice' : 'opener';
      setPending(null);
      setHeldByResult(false);
      if (cloudBrainUrl !== null) void fetchCloudFolderSafety(cloudBrainUrl);
      toast.show({
        title: t`Folder sync isn't paused anymore. Choose again to resolve this conflict now.`,
        tone: 'info',
      });
      return;
    }
    if (result.reason === 'changed') {
      if (focusOwned) focusAfterChoice.current = pending === null ? 'notice' : 'opener';
      setPending(null);
      setSidesEpoch((epoch) => epoch + 1);
      toast.show({ title: result.detail, tone: 'info' });
      return;
    }
    handleResolveResult(
      result.reason === 'no-conflict-tracked'
        ? { ok: false, reason: 'no-conflict-tracked', detail: result.detail }
        : { ok: false, reason: 'failed', detail: result.detail },
      <Trans>Couldn't stage the choice for {path}.</Trans>,
    );
  }

  async function handleUnstage() {
    focusForAction();
    setIsResolving(true);
    const result = await unstageCloudConflict(conflict);
    setIsResolving(false);
    if (result.ok) {
      setLoadedSides((current) =>
        current?.identity === identity ? { ...current, stagedChoice: null, choiceSignal } : current,
      );
      setFetchFailed(false);
      setSidesEpoch((epoch) => epoch + 1);
      toast.show({ title: <Trans>Unstaged your choice for {path}.</Trans>, tone: 'info' });
      return;
    }
    toast.show({
      title: <Trans>Couldn't unstage the choice for {path}.</Trans>,
      tone: 'error',
      description: result.detail,
    });
  }

  async function handleResolve(content: string) {
    if (sides === null) return;
    pendingOpener.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusOwned = focusForAction();
    if (held) {
      await stageChoice({ strategy: 'content', content }, focusOwned);
      return;
    }
    const result = await conflictSource.resolve({ conflict, sides, strategy: 'content', content });
    if (!result.ok && result.reason === 'held') {
      setPending({ strategy: 'content', content });
      if (focusOwned) focusAfterChoice.current = 'notice';
    }
    handleResolveResult(
      result,
      <Trans>Couldn't save the resolution for {path}.</Trans>,
      <Trans>
        Someone may have already resolved {path} — check the document's current content before
        redoing your edit.
      </Trans>,
      'warning',
    );
  }

  async function handleResolveStrategy(strategy: ConflictResolveStrategy) {
    if (sides === null) return;
    pendingOpener.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (held) {
      setPending({ strategy });
      return;
    }
    const focusOwned = focusForAction();
    setIsResolving(true);
    const result = await conflictSource.resolve({ conflict, sides, strategy });
    setIsResolving(false);
    if (!result.ok && result.reason === 'held') {
      setPending({ strategy });
      if (focusOwned) focusAfterChoice.current = 'notice';
    }
    handleResolveResult(result, <Trans>Couldn't resolve the conflict for {path}.</Trans>);
  }

  if (sides === null) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        <p className="min-w-0">
          {fetchFailed ? (
            <Trans>Couldn't load conflict content for {path}. Try reloading the page.</Trans>
          ) : (
            <Trans>Loading conflict for {path}</Trans>
          )}
        </p>
      </div>
    );
  }

  const refreshError =
    !held && fetchFailed ? (
      <div
        role="alert"
        className="flex shrink-0 items-center gap-3 border-b px-6 py-3 text-sm"
        data-testid="conflict-refresh-error"
      >
        <p>
          <Trans>Couldn't refresh this conflict. Your merge is still open.</Trans>
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            viewRef.current?.focus();
            setSidesEpoch((epoch) => epoch + 1);
          }}
        >
          <Trans>Retry</Trans>
        </Button>
      </div>
    ) : null;
  const heldNotice = held ? (
    <HeldConflictNotice
      noticeRef={noticeRef}
      openerRef={pendingOpener}
      viewRef={viewRef}
      stagedCurrent={sides.choiceSignal === choiceSignal}
      refreshFailed={fetchFailed}
      onRefresh={() => {
        noticeRef.current?.focus();
        setSidesEpoch((epoch) => epoch + 1);
      }}
      stagedLabel={staged === null ? null : stagedChoiceLabel(staged.strategy, sides.kind)}
      pendingLabel={
        pending === null
          ? null
          : stagedChoiceLabel(resolutionStrategyOf(pending.strategy, sides.kind), sides.kind)
      }
      busy={isResolving}
      onStage={() => {
        if (pending !== null) void stageChoice(pending, focusForAction());
      }}
      onCancel={() => {
        focusAfterChoice.current = 'opener';
        setPending(null);
      }}
      onUnstage={() => void handleUnstage()}
    />
  ) : null;

  if (sides.kind === 'delete-modify') {
    return (
      <div ref={viewRef} tabIndex={-1} className="flex h-full flex-col bg-background">
        {heldNotice}
        {refreshError}
        <div className="min-h-0 flex-1">
          <ConflictFilePreview filename={filePath} content={sides.theirs} />
        </div>
        <div
          ref={strategyFooterRef}
          className="flex flex-shrink-0 flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t px-6 py-4"
        >
          <p className="text-sm text-muted-foreground">
            <Trans>You deleted {path} locally, but it was modified upstream.</Trans>
          </p>
          <div className="flex shrink-0 gap-3">
            <Button
              type="button"
              variant="destructive"
              disabled={isResolving}
              data-testid="conflict-keep-deleted"
              onClick={() => void handleResolveStrategy('delete')}
            >
              <Trans>Keep file deleted</Trans>
            </Button>
            <Button
              type="button"
              variant="default"
              disabled={isResolving}
              data-testid="conflict-use-theirs"
              onClick={() => void handleResolveStrategy('theirs')}
            >
              <Trans>Restore with remote changes</Trans>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (sides.kind === 'modify-delete') {
    return (
      <div ref={viewRef} tabIndex={-1} className="flex h-full flex-col bg-background">
        {heldNotice}
        {refreshError}
        <div className="min-h-0 flex-1">
          <ConflictFilePreview filename={filePath} content={sides.ours} />
        </div>
        <div
          ref={strategyFooterRef}
          className="flex flex-shrink-0 flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t px-6 py-4"
        >
          <p className="text-sm text-muted-foreground">
            <Trans>You modified {path} locally, but it was deleted upstream.</Trans>
          </p>
          <div className="flex shrink-0 gap-3">
            <Button
              type="button"
              variant="default"
              disabled={isResolving}
              data-testid="conflict-keep-mine"
              onClick={() => void handleResolveStrategy('mine')}
            >
              <Trans>Keep this computer's version</Trans>
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={isResolving}
              data-testid="conflict-accept-deletion"
              onClick={() => void handleResolveStrategy('delete')}
            >
              <Trans>Accept their deletion</Trans>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const mergeView = (
    <ConflictView
      fileName={filePath}
      fromCloud
      ours={sides.ours}
      base={sides.base}
      theirs={sides.theirs}
      footerActions={
        <fieldset className="min-w-0">
          <legend className="mb-2 text-sm text-muted-foreground">
            <Trans>Use a whole-file version instead</Trans>
          </legend>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isResolving}
              data-testid="conflict-keep-mine"
              onClick={() => void handleResolveStrategy('mine')}
            >
              <Trans>Keep this computer's version</Trans>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isResolving}
              data-testid="conflict-use-theirs"
              onClick={() => void handleResolveStrategy('theirs')}
            >
              <Trans>Use the cloud version</Trans>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isResolving}
              data-testid="conflict-keep-both"
              onClick={() => void handleResolveStrategy('both')}
            >
              <Trans>Keep both as separate files</Trans>
            </Button>
          </div>
        </fieldset>
      }
      onResolve={handleResolve}
      {...(held ? { applyLabel: t`Stage this choice` } : {})}
    />
  );
  return (
    <div ref={viewRef} tabIndex={-1} className="flex h-full flex-col bg-background">
      {heldNotice}
      {refreshError}
      <div className="min-h-0 flex-1">{mergeView}</div>
    </div>
  );
}
