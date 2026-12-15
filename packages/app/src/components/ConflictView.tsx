import {
  dominantLineEnding,
  type LineEnding,
  type SynthesisedConflictRegion,
  synthesiseConflictMarkersWithRegions,
} from '@inkeep/openknowledge-core/bridge';
import type { ConflictContentSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { useLingui } from '@lingui/react/macro';
import type {
  FileDiffMetadata,
  MergeConflictMarkerRow,
  MergeConflictRegion,
  MergeConflictResolution,
} from '@pierre/diffs';
import { UnresolvedFile } from '@pierre/diffs';
import { type ReactNode, useEffect, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { useConflictFooterHeightVar } from '@/hooks/use-conflict-footer-height';
import { okPierreTheme } from '@/lib/pierre-theme';
import type { ConflictSnapshot } from './conflict-history';
import { ConflictHistory } from './conflict-history';
import {
  type ConflictAnnouncement,
  NEW_CONFLICT_RESOLUTION,
  resolutionEditable,
  transitionConflictResolution,
} from './conflict-resolution-state';

interface ConflictViewProps {
  fileName: string;
  conflictKind?: ConflictContentSuccess['conflictKind'];
  ours: string;
  base: string;
  theirs: string;
  fromCloud?: boolean;
  footerActions?: ReactNode;
  applyLabel?: string;
  onResolve: (content: string, selection?: MergeConflictResolution) => void | Promise<void>;
}

interface ConflictControl {
  key: string;
  host: HTMLElement;
  conflict: MergeConflictRegion;
}

type EofConflictChoice =
  | { selection: 'both' }
  | { selection: 'current' | 'incoming'; content: string };

const CONFLICT_WORD_DIFF_CSS = `
[data-merge-conflict="current"] [data-diff-span] {
  background-color: color-mix(in oklab, var(--diff-added) 32%, transparent);
}
[data-merge-conflict="incoming"] [data-diff-span] {
  background-color: color-mix(in oklab, var(--diff-modified) 32%, transparent);
}
/* Pierre rounds every span and never joins the final diff item into the one
   before it, so a line whose last word changed renders as two boxes with a
   seam — "Priya | Raman" against a single "Marcus Webb" on the other side.
   The break is positional, not meaningful, so flatten the touching corners and
   let adjacent spans read as one run. Cheaper than patching the span builder,
   which is shared by every diff surface in the app. */
[data-diff-span]:has(+ [data-diff-span]) {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}
[data-diff-span] + [data-diff-span] {
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}
`;

let _nextId = 0;

const CLOUD_CONFLICT_LABEL_CSS = `
[data-merge-conflict="marker-start"]::after,
[data-merge-conflict="marker-end"]::after {
  content: none;
}
`;

function remainingConflictCount(contents: string): number {
  return contents.split('\n').filter((line) => line.startsWith('<<<<<<< ')).length;
}

function parseAgreesWithSynthesis(
  written: readonly SynthesisedConflictRegion[],
  parsed: MergeConflictRegion,
): boolean {
  const expected = written[parsed.conflictIndex];
  if (!expected) return false;
  return (
    parsed.startLineIndex === expected.startLineIndex &&
    parsed.separatorLineIndex === expected.separatorLineIndex &&
    parsed.endLineIndex === expected.endLineIndex
  );
}

function matchTrailingNewline(
  resolved: string,
  ours: string,
  theirs: string,
  eofChoice: EofConflictChoice | undefined,
): string {
  if (eofChoice !== undefined && eofChoice.selection !== 'both') {
    const selected = eofChoice.selection === 'current' ? ours : theirs;
    if (!selected.endsWith('\n') && resolved.endsWith(`${eofChoice.content}\n`)) {
      return resolved.slice(0, -1);
    }
  }
  if (ours.endsWith('\n') || theirs.endsWith('\n')) return resolved;
  return resolved.endsWith('\n') ? resolved.slice(0, -1) : resolved;
}

function preserveUnterminatedBothSeparator(
  resolved: ConflictSnapshot,
  unresolved: ConflictSnapshot,
  conflict: MergeConflictRegion,
  lineEnding: LineEnding,
  ours: string,
): ConflictSnapshot {
  if (lineEnding === '\n' || ours.endsWith('\n')) return resolved;
  const lines = unresolved.file.contents.split('\n');
  const finalConflict =
    conflict.endLineIndex === lines.length - 1 ||
    (conflict.endLineIndex === lines.length - 2 && lines.at(-1) === '');
  if (!finalConflict) return resolved;
  const currentEnd = conflict.baseMarkerLineIndex ?? conflict.separatorLineIndex;
  const currentLines = lines.slice(conflict.startLineIndex + 1, currentEnd);
  const incomingLines = lines.slice(conflict.separatorLineIndex + 1, conflict.endLineIndex);
  if (currentLines.length === 0 || incomingLines.length === 0) return resolved;
  const current = currentLines.join('\n');
  if (current.endsWith('\r')) return resolved;
  const prefixLines = lines.slice(0, conflict.startLineIndex);
  const separatorOffset =
    prefixLines.join('\n').length + (prefixLines.length === 0 ? 0 : 1) + current.length;
  if (resolved.file.contents[separatorOffset] !== '\n') return resolved;
  return {
    ...resolved,
    file: {
      ...resolved.file,
      contents: `${resolved.file.contents.slice(0, separatorOffset)}\r\n${resolved.file.contents.slice(separatorOffset + 1)}`,
    },
  };
}

function isSnapshotAllResolved(snapshot: ConflictSnapshot): boolean {
  const { fileDiff } = snapshot;
  if (!fileDiff) return false;
  return fileDiff.additionLines.join('') === fileDiff.deletionLines.join('');
}

export function ConflictView({
  fileName,
  conflictKind = 'git',
  ours,
  base,
  theirs,
  fromCloud = false,
  footerActions,
  applyLabel,
  onResolve,
}: ConflictViewProps) {
  const { t } = useLingui();
  const currentHeading = fromCloud ? t`On this computer` : undefined;
  const incomingHeading = fromCloud ? t`In the cloud` : undefined;
  const containerRef = useRef<HTMLElement>(null);
  const onResolveRef = useRef(onResolve);
  const conflictFooterRef = useConflictFooterHeightVar(true);
  const handleActionRef = useRef<
    ((conflict: MergeConflictRegion, resolution: MergeConflictResolution) => void) | null
  >(null);
  const handleUndoRef = useRef<(() => void) | null>(null);
  const handleRedoRef = useRef<(() => void) | null>(null);
  const handleApplyRef = useRef<(() => void | Promise<void>) | null>(null);
  const [controls, setControls] = useState<ConflictControl[]>([]);
  const [identicalChoiceHandler, setIdenticalChoiceHandler] = useState<
    ((selection: MergeConflictResolution) => void) | null
  >(null);
  const [resolution, sendResolution] = useReducer(
    transitionConflictResolution,
    NEW_CONFLICT_RESOLUTION,
  );
  const applyingRef = useRef(false);
  const [showBase, setShowBase] = useState(false);
  const identicalStaleVersions = conflictKind === 'stale-external-write' && ours === theirs;

  useEffect(() => {
    onResolveRef.current = onResolve;
  });

  useEffect(() => {
    setControls((prev) => {
      const live = prev.filter((c) => c.host.isConnected);
      return live.length === prev.length ? prev : live;
    });
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const { text: markerText, regions: writtenRegions } = synthesiseConflictMarkersWithRegions(
      ours,
      conflictKind === 'stale-external-write' ? null : base || null,
      theirs,
      {
        includeBaseSection: showBase,
      },
    );
    const lastLineIndex = markerText.split('\n').length - (markerText.endsWith('\n') ? 2 : 1);
    const hasEofConflict = writtenRegions.some(
      ({ endLineIndex }) => endLineIndex === lastLineIndex,
    );

    const history = new ConflictHistory({ file: { name: fileName, contents: markerText } });
    const eofChoices = new WeakMap<ConflictSnapshot, EofConflictChoice>();
    sendResolution({ kind: 'started' });
    let verifyParse = true;
    let parseMismatched = false;

    function syncState(snapshot: ConflictSnapshot) {
      const resolved =
        isSnapshotAllResolved(snapshot) &&
        (conflictKind !== 'stale-external-write' || snapshot.selection !== undefined);
      const remaining =
        conflictKind === 'stale-external-write' && !resolved
          ? 1
          : remainingConflictCount(history.current.file.contents);
      sendResolution({
        kind: 'shown',
        resolved,
        remaining,
        canUndo: history.canUndo,
        canRedo: history.canRedo,
      });
    }

    const inst = new UnresolvedFile({
      theme: okPierreTheme(),
      overflow: 'wrap',
      lineDiffType: showBase ? 'none' : 'word-alt',
      unsafeCSS: CONFLICT_WORD_DIFF_CSS + (fromCloud ? CLOUD_CONFLICT_LABEL_CSS : ''),
      onPostRender: (node, _instance, phase) => {
        if (phase === 'unmount' || currentHeading === undefined || incomingHeading === undefined)
          return;
        const root = node.shadowRoot;
        for (const marker of root?.querySelectorAll(
          '[data-merge-conflict-marker-row][data-merge-conflict="marker-start"]',
        ) ?? []) {
          marker.textContent = `<<<<<<< ${currentHeading}`;
        }
        for (const marker of root?.querySelectorAll(
          '[data-merge-conflict-marker-row][data-merge-conflict="marker-end"]',
        ) ?? []) {
          marker.textContent = `>>>>>>> ${incomingHeading}`;
        }
      },
      onMergeConflictAction: (payload) => {
        handleActionRef.current?.(payload.conflict, payload.resolution);
      },
      mergeConflictActionsType: (action) => {
        const host = document.createElement('div');
        _nextId += 1;
        const key = `cc-${_nextId}`;
        if (parseMismatched) return host;
        if (verifyParse && !parseAgreesWithSynthesis(writtenRegions, action.conflict)) {
          parseMismatched = true;
          console.warn(
            JSON.stringify({
              event: 'conflict-parse-mismatch',
              'doc.name': fileName,
              conflictIndex: action.conflict.conflictIndex,
              expected: writtenRegions[action.conflict.conflictIndex] ?? null,
              parsed: {
                startLineIndex: action.conflict.startLineIndex,
                separatorLineIndex: action.conflict.separatorLineIndex,
                endLineIndex: action.conflict.endLineIndex,
              },
            }),
          );
          sendResolution({ kind: 'parse-mismatched' });
          setControls([]);
          return host;
        }
        setControls((prev) => [...prev, { key, host, conflict: action.conflict }]);
        return host;
      },
    });

    function rerenderAndRestore(snapshot: ConflictSnapshot) {
      if (!container) return;
      verifyParse = false;
      const scrollTop = container.scrollTop;
      inst.render({
        file: snapshot.file,
        fileDiff: snapshot.fileDiff,
        actions: snapshot.actions,
        markerRows: snapshot.markerRows,
        forceRender: true,
      });
      container.scrollTop = scrollTop;
      container.focus();
    }

    handleActionRef.current = (conflict, resolution) => {
      if (parseMismatched) {
        console.warn(
          JSON.stringify({
            event: 'conflict-action-refused-parse-mismatch',
            'doc.name': fileName,
            conflictIndex: conflict.conflictIndex,
            resolution,
          }),
        );
        sendResolution({ kind: 'refused' });
        return;
      }
      const unresolved = history.current;
      const lines = unresolved.file.contents.split('\n');
      const lastLineIndex = lines.length - (unresolved.file.contents.endsWith('\n') ? 2 : 1);
      let eofChoice = eofChoices.get(unresolved);
      if (hasEofConflict && eofChoice === undefined && conflict.endLineIndex === lastLineIndex) {
        eofChoice =
          resolution === 'both'
            ? { selection: resolution }
            : {
                selection: resolution,
                content: lines
                  .slice(
                    resolution === 'current'
                      ? conflict.startLineIndex + 1
                      : conflict.separatorLineIndex + 1,
                    resolution === 'current'
                      ? (conflict.baseMarkerLineIndex ?? conflict.separatorLineIndex)
                      : conflict.endLineIndex,
                  )
                  .join('\n'),
              };
      }
      const resolved = inst.resolveConflict(conflict.conflictIndex, resolution);
      if (!resolved) {
        console.warn(
          JSON.stringify({
            event: 'conflict-resolve-declined',
            'doc.name': fileName,
            conflictIndex: conflict.conflictIndex,
            resolution,
          }),
        );
        sendResolution({ kind: 'refused' });
        return;
      }

      const snapshot: ConflictSnapshot = {
        ...(resolution === 'both'
          ? preserveUnterminatedBothSeparator(
              resolved,
              history.current,
              conflict,
              dominantLineEnding(ours, dominantLineEnding(theirs, dominantLineEnding(base))),
              ours,
            )
          : resolved),
        selection: resolution,
      };
      if (eofChoice !== undefined) eofChoices.set(snapshot, eofChoice);
      history.push(snapshot);

      const done = isSnapshotAllResolved(snapshot);
      syncState(snapshot);
      if (done) setControls([]);

      rerenderAndRestore(snapshot);
    };

    handleUndoRef.current = () => {
      const snapshot = history.undo();
      if (!snapshot) return;
      syncState(snapshot);
      rerenderAndRestore(snapshot);
    };

    handleRedoRef.current = () => {
      const snapshot = history.redo();
      if (!snapshot) return;
      const done = isSnapshotAllResolved(snapshot);
      syncState(snapshot);
      if (done) setControls([]);
      rerenderAndRestore(snapshot);
    };

    const handleIdenticalChoice = (selection: MergeConflictResolution) => {
      if (parseMismatched) {
        console.warn(
          JSON.stringify({
            event: 'conflict-action-refused-parse-mismatch',
            'doc.name': fileName,
            resolution: selection,
          }),
        );
        sendResolution({ kind: 'refused' });
        return;
      }
      const snapshot: ConflictSnapshot = { ...history.current, selection };
      history.push(snapshot);
      syncState(snapshot);
      rerenderAndRestore(snapshot);
    };
    setIdenticalChoiceHandler(() => handleIdenticalChoice);

    handleApplyRef.current = () => {
      const content = matchTrailingNewline(
        history.current.file.contents,
        ours,
        theirs,
        eofChoices.get(history.current),
      );
      return conflictKind === 'stale-external-write'
        ? onResolveRef.current(content, history.current.selection)
        : onResolveRef.current(content);
    };

    inst.render({
      file: { name: fileName, contents: markerText },
      containerWrapper: container,
    });

    const initCache = (
      inst as unknown as {
        computedCache: {
          fileDiff?: FileDiffMetadata;
          actions?: ConflictSnapshot['actions'];
          markerRows?: MergeConflictMarkerRow[];
        };
      }
    ).computedCache;
    if (initCache.fileDiff) {
      const initial: ConflictSnapshot = {
        file: { name: fileName, contents: markerText },
        fileDiff: initCache.fileDiff,
        actions: initCache.actions,
        markerRows: initCache.markerRows,
      };
      history.reset(initial);
      sendResolution({
        kind: 'read',
        resolved: conflictKind !== 'stale-external-write' && isSnapshotAllResolved(initial),
      });
    }

    return () => {
      inst.cleanUp();
      handleActionRef.current = null;
      handleUndoRef.current = null;
      handleRedoRef.current = null;
      setIdenticalChoiceHandler(null);
      handleApplyRef.current = null;
      setControls([]);
    };
  }, [
    fileName,
    ours,
    base,
    theirs,
    showBase,
    conflictKind,
    fromCloud,
    currentHeading,
    incomingHeading,
  ]);

  const absentStageBanner =
    conflictKind === 'stale-external-write' || fromCloud
      ? null
      : !ours
        ? t`This file was deleted on the current branch (delete-modify conflict).`
        : !theirs
          ? t`This file was deleted on the incoming branch (modify-delete conflict).`
          : !base
            ? t`No common ancestor — both branches added this file (add/add conflict).`
            : null;

  const { session, saving } = resolution;
  const editable = resolutionEditable(resolution);
  const unreadable = session.kind === 'unreadable';
  const readyToApply = session.kind === 'resolved';
  const changedResolutions = editable !== null && (editable.canUndo || editable.canRedo);

  function announcementCopy(announcement: ConflictAnnouncement | null): string {
    switch (announcement?.kind) {
      case undefined:
        return '';
      case 'all-resolved':
        return applyLabel === undefined
          ? t`All conflicts resolved. Apply changes to save.`
          : t`All conflicts resolved. Choose ${applyLabel} to continue.`;
      case 'unavailable':
        return t`That conflict is no longer available.`;
      case 'remaining': {
        const liveRemaining = announcement.count;
        return t`Conflicts remaining: ${liveRemaining}.`;
      }
    }
  }

  return (
    <div className="flex h-full flex-col">
      {conflictKind === 'stale-external-write' && (
        <div className="shrink-0 px-3 py-2">
          <Alert role="status">
            <AlertDescription>
              {t`The file was restored to an older version. Current is the version OpenKnowledge protected. Incoming is the restored version. Choose which version to keep, then apply your changes.`}
              {identicalStaleVersions ? (
                <span>{` ${t`Both versions are identical. Choosing Accept current leaves OpenKnowledge's protection on, so another save of the older version is refused again. Choosing Accept incoming turns that protection off.`}`}</span>
              ) : null}
            </AlertDescription>
          </Alert>
        </div>
      )}
      {absentStageBanner && (
        <p role="status" className="shrink-0 border-b px-3 py-2 text-xs text-muted-foreground">
          {absentStageBanner}
        </p>
      )}
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {announcementCopy(session.announcement)}
      </div>
      {unreadable && (
        <p role="status" className="shrink-0 border-b px-3 py-2 text-xs text-muted-foreground">
          {t`This file contains lines that look like conflict markers, so the conflict boundaries can't be read reliably. Resolve the markers in the file by hand.`}
        </p>
      )}
      <div className="flex shrink-0 items-center gap-1 border-b px-3 py-2">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={editable === null || !editable.canUndo}
          onClick={() => handleUndoRef.current?.()}
        >
          {t`Undo`}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={editable === null || !editable.canRedo}
          onClick={() => handleRedoRef.current?.()}
        >
          {t`Redo`}
        </Button>
        {base && conflictKind !== 'stale-external-write' ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-pressed={showBase}
            aria-label={t`Show original`}
            title={changedResolutions ? t`Undo your resolutions to change this.` : undefined}
            disabled={editable === null || changedResolutions}
            onClick={() => setShowBase((v) => !v)}
          >
            {showBase ? t`Hide original` : t`Show original`}
          </Button>
        ) : null}
      </div>
      {identicalStaleVersions && identicalChoiceHandler && editable?.kind === 'resolving' && (
        <div className="shrink-0 px-3 py-2">
          <ConflictActions onSelect={identicalChoiceHandler} />
        </div>
      )}
      <section
        ref={containerRef}
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard-focusable scroll container — Chromium doesn't make overflow:auto elements focusable without tabIndex, and axe's scrollable-region-focusable requires the stop.
        tabIndex={0}
        aria-label={t`Conflict diff for ${fileName}`}
        className="conflict-view min-h-0 flex-1 overflow-y-auto subtle-scrollbar"
      />
      <div
        ref={conflictFooterRef}
        className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-3 py-2"
      >
        {!readyToApply && footerActions}
        {readyToApply && (
          <Button
            type="button"
            size="sm"
            disabled={saving}
            aria-busy={saving || undefined}
            onClick={() => {
              if (applyingRef.current) return;
              applyingRef.current = true;
              sendResolution({ kind: 'apply-started' });
              void Promise.resolve(handleApplyRef.current?.()).finally(() => {
                applyingRef.current = false;
                sendResolution({ kind: 'apply-settled' });
              });
            }}
          >
            {saving ? <Spinner data-icon="inline-start" aria-hidden="true" /> : null}
            {applyLabel ?? t`Apply changes`}
          </Button>
        )}
      </div>
      {!unreadable &&
        controls.map((control) =>
          createPortal(
            <ConflictActions
              fromCloud={fromCloud}
              conflictIndex={control.conflict.conflictIndex}
              onSelect={(selection) => handleActionRef.current?.(control.conflict, selection)}
            />,
            control.host,
            control.key,
          ),
        )}
    </div>
  );
}

function ConflictActions({
  fromCloud = false,
  conflictIndex,
  onSelect,
}: {
  fromCloud?: boolean;
  conflictIndex?: number;
  onSelect: (selection: MergeConflictResolution) => void;
}) {
  const { t } = useLingui();
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Button
        type="button"
        size="xs"
        variant="outline"
        aria-label={
          conflictIndex === undefined
            ? undefined
            : fromCloud
              ? t`Use this computer's change for conflict ${conflictIndex + 1}`
              : t`Accept current version for conflict ${conflictIndex + 1}`
        }
        onClick={() => onSelect('current')}
      >
        {fromCloud ? t`Use this computer's change` : t`Accept current`}
      </Button>
      <Button
        type="button"
        size="xs"
        variant="outline"
        aria-label={
          conflictIndex === undefined
            ? undefined
            : fromCloud
              ? t`Use the cloud change for conflict ${conflictIndex + 1}`
              : t`Accept incoming version for conflict ${conflictIndex + 1}`
        }
        onClick={() => onSelect('incoming')}
      >
        {fromCloud ? t`Use the cloud change` : t`Accept incoming`}
      </Button>
      {conflictIndex !== undefined && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-label={
            fromCloud
              ? t`Combine both changes for conflict ${conflictIndex + 1}`
              : t`Accept both versions for conflict ${conflictIndex + 1}`
          }
          onClick={() => onSelect('both')}
        >
          {fromCloud ? t`Combine both changes` : t`Accept both`}
        </Button>
      )}
    </div>
  );
}
