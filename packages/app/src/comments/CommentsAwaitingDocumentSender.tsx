import type { CommentTarget } from '@inkeep/openknowledge-core/comments-api';
import { LIFECYCLE_ROOT } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type { Editor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import type * as Y from 'yjs';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import { peekTiptap } from '@/editor/editor-cache';
import { documentLineageId, getEditorPageId } from '@/editor/extensions/doc-context';
import {
  bindCommentAwaitingDocument,
  type CommentAwaitingDocument,
  type CommentDraftScope,
  type CommentDraftSession,
  commentDraftStorageFailure,
  listCommentsAwaitingDocument,
  openCommentDraftSession,
  subscribeCommentDraftChanges,
} from './comment-draft-repository';
import { announceCommentOutboxEnqueued } from './outbox-enqueued';
import { useCommentDraftScope } from './use-comment-draft';
import {
  type CapturedCommentSelection,
  captureCommentSelection,
  commentRangeCannotHoldMark,
  commentTextTarget,
  isReadOnlyCommentEditor,
  locateCommentQuote,
  pendingCommentAnchorEditor,
  registerPendingCommentAnchor,
  releasePendingCommentAnchor,
  trackedPendingCommentAnchor,
} from './v1-lifecycle';

interface ConnectingPage {
  readonly documentPath: string;
  readonly document: Y.Doc;
}

function editorShowing(page: ConnectingPage, docId: string, operationId: string): Editor | null {
  const cached = peekTiptap(page.documentPath);
  const parked = cached?.ydoc === page.document ? cached.editor : null;
  const candidates = [
    pendingCommentAnchorEditor(operationId),
    parked,
    getEditorForDoc(page.documentPath),
  ];
  return (
    candidates.find(
      (editor): editor is Editor =>
        editor !== null &&
        !editor.isDestroyed &&
        (editor === parked || getEditorPageId(editor) === docId),
    ) ?? null
  );
}

interface Placement {
  readonly target: CommentTarget;
  readonly selection: CapturedCommentSelection | undefined;
  readonly writesMark: boolean;
  readonly tracked: boolean;
}

const PAGE_COMMENT: Placement = {
  target: { kind: 'document' },
  selection: undefined,
  writesMark: false,
  tracked: false,
};

function placeAwaitingComment(
  editor: Editor | null,
  waiting: CommentAwaitingDocument,
): Placement | null {
  const { anchor } = waiting;
  if (anchor === undefined) return PAGE_COMMENT;
  if (editor === null) return null;
  const tracked = trackedPendingCommentAnchor(editor, waiting.operationId);
  const range =
    tracked.kind === 'tracked'
      ? tracked
      : tracked.kind === 'gone'
        ? null
        : locateCommentQuote(editor.state.doc, anchor.text, anchor);
  const selection = range === null ? null : captureCommentSelection(editor, range);
  if (selection === null || selection.text !== anchor.text) return PAGE_COMMENT;
  return {
    target: commentTextTarget(editor, selection),
    selection,
    writesMark: !isReadOnlyCommentEditor(editor) && !commentRangeCannotHoldMark(editor, selection),
    tracked: tracked.kind === 'tracked',
  };
}

function reportBindFailure(waiting: CommentAwaitingDocument, error: unknown): void {
  const context = { operationId: waiting.operationId, documentPath: waiting.documentPath };
  const failure = commentDraftStorageFailure(error);
  if (failure === null)
    console.error(
      '[comments] a comment written before its page connected could not be queued to send',
      context,
      error,
    );
  else
    console.warn(
      '[comments] a comment written before its page connected could not be saved on this device to send',
      { ...context, reason: failure },
      error,
    );
}

async function bindOne(
  session: CommentDraftSession,
  waiting: CommentAwaitingDocument,
  page: ConnectingPage,
  docId: string,
  unplaced: Set<string>,
): Promise<void> {
  const id = waiting.operationId;
  const editor = editorShowing(page, docId, id);
  const placed = placeAwaitingComment(editor, waiting);
  if (placed === null) {
    if (!unplaced.has(id)) {
      unplaced.add(id);
      console.warn(
        '[comments] a comment written before its page connected waits for an editor showing its page to place its passage',
        { operationId: id, documentPath: waiting.documentPath },
      );
    }
    return;
  }
  const registers = placed.writesMark && !placed.tracked && editor !== null;
  if (registers && placed.selection !== undefined)
    registerPendingCommentAnchor(id, editor, placed.selection);
  const bound = await bindCommentAwaitingDocument(session, id, {
    documentPath: waiting.documentPath,
    docId,
    target: placed.target,
    anchor: placed.selection,
    writesMark: placed.writesMark,
  }).catch((error: unknown) => {
    if (registers) releasePendingCommentAnchor(id);
    throw error;
  });
  if (bound.kind !== 'bound') {
    if (registers) releasePendingCommentAnchor(id);
    return;
  }
  if (!placed.writesMark) releasePendingCommentAnchor(id);
  announceCommentOutboxEnqueued({ scope: session.scope, record: bound.record, replaced: [] });
}

async function sendWaiting(
  scope: CommentDraftScope,
  pages: readonly ConnectingPage[],
  active: () => boolean,
  unplaced: Set<string>,
): Promise<void> {
  const session = await openCommentDraftSession(scope);
  const waiting = await listCommentsAwaitingDocument(session);
  for (const comment of waiting) {
    if (!active()) return;
    const page = pages.find((candidate) => candidate.documentPath === comment.documentPath);
    const docId = page === undefined ? null : documentLineageId(page.document);
    if (page === undefined || docId === null) continue;
    try {
      await bindOne(session, comment, page, docId, unplaced);
    } catch (error) {
      reportBindFailure(comment, error);
    }
  }
}

export function CommentsAwaitingDocumentSender(): null {
  const scope = useCommentDraftScope();
  const entries = useOptionalDocumentContext()?.poolEntries;
  const [brains] = useState(() => new WeakMap<object, string>());
  useEffect(() => {
    if (scope === null || entries === undefined) return;
    const pages = entries.flatMap((entry) => {
      if (!brains.has(entry.provider)) brains.set(entry.provider, scope.brainKey);
      return brains.get(entry.provider) === scope.brainKey
        ? [{ documentPath: entry.documentPath, document: entry.provider.document }]
        : [];
    });
    let active = true;
    const unplaced = new Set<string>();
    let running = false;
    let again = false;
    const run = (): void => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      again = false;
      void sendWaiting(scope, pages, () => active, unplaced)
        .catch((error: unknown) => {
          console.warn(
            '[comments] the sender could not read comments waiting for their page',
            { brainKey: scope.brainKey },
            error,
          );
        })
        .finally(() => {
          running = false;
          if (again && active) run();
        });
    };
    run();
    const lifecycles = pages.map((page) => page.document.getMap(LIFECYCLE_ROOT));
    for (const lifecycle of lifecycles) lifecycle.observe(run);
    const stopEditors = subscribeEditorRegistry(run);
    const stop = subscribeCommentDraftChanges((event) => {
      if (
        event.kind === 'changed' &&
        event.backendId === scope.backendId &&
        event.principalId === scope.principalId &&
        event.brainKey === scope.brainKey
      )
        run();
    });
    return () => {
      active = false;
      for (const lifecycle of lifecycles) lifecycle.unobserve(run);
      stopEditors();
      stop();
    };
  }, [scope, entries, brains]);
  return null;
}
