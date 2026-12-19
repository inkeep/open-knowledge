import {
  captureSelectionContext,
  createAnchorResolver,
} from '@inkeep/openknowledge-core/comments/anchor-search';
import {
  commentQuoteText,
  commentRangesQuoteText,
} from '@inkeep/openknowledge-core/comments/leaf-text';
import {
  type CommentMention,
  type CommentTarget,
  type CommentThread,
  CommentThreadIdSchema,
  type CommentThreadStatus,
  type CommentVisibility,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import {
  COMMENT_THREAD_MARK_NAME,
  type CommentThreadRange,
  findCommentThreadRange,
  findCommentThreadRanges,
  findCommentThreadRangesByThread,
} from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import type { Node as PMNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { editorSupportsCodeBlockComments } from '../editor/extensions/doc-context';
import { type AnchoredRange, anchorRange, moveAnchoredRange } from './anchored-range';
import type { CommentLiveAnchorStatus } from './machines/anchor-status';
import {
  type CommentsFailure,
  type CommentsResult,
  createCommentThread,
  deleteCommentThread,
  updateCommentThread,
} from './v1-client';

export interface CapturedCommentSelection {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

export type CommentTextTarget = Extract<CommentTarget, { readonly kind: 'text' }>;

export type CommentThreadAnchorState = CommentLiveAnchorStatus;

export interface CommentThreadWithAnchorState {
  readonly thread: CommentThread;
  readonly anchorState: CommentThreadAnchorState;
  readonly anchorText: string | null;
}

type AnchorFailureReason =
  | 'editor-unavailable'
  | 'editor-read-only'
  | 'invalid-selection'
  | 'selection-changed'
  | 'mark-unavailable'
  | 'mark-application-failed';

export type CreateAnchoredCommentResult =
  | { readonly ok: true; readonly thread: CommentThread }
  | {
      readonly ok: false;
      readonly stage: 'selection';
      readonly reason: AnchorFailureReason;
    }
  | {
      readonly ok: false;
      readonly stage: 'thread-create';
      readonly failure: CommentsFailure;
    }
  | {
      readonly ok: false;
      readonly stage: 'anchor';
      readonly reason: AnchorFailureReason;
      readonly thread: CommentThread;
    };

export type DeleteAnchoredCommentResult =
  | { readonly ok: true; readonly threadId: string }
  | {
      readonly ok: false;
      readonly stage: 'thread-delete';
      readonly failure: CommentsFailure;
    }
  | {
      readonly ok: false;
      readonly stage: 'anchor-remove';
      readonly threadId: string;
      readonly reason: 'editor-unavailable' | 'mark-removal-failed';
    };

interface CommentLifecycleApi {
  create(request: {
    docId: string;
    target: CommentTextTarget;
    visibility: CommentVisibility;
    body: string;
  }): Promise<CommentsResult<CommentThread>>;
  delete(threadId: string): Promise<CommentsResult<string>>;
  update(
    threadId: string,
    update: { status: CommentThreadStatus },
  ): Promise<CommentsResult<CommentThread>>;
}

const defaultApi: CommentLifecycleApi = {
  create: createCommentThread,
  delete: deleteCommentThread,
  update: updateCommentThread,
};

const MAX_COMMENT_QUOTE_LENGTH = 65_536;

const inFlightCreates = new WeakMap<Editor, Map<string, Promise<CreateAnchoredCommentResult>>>();
const pendingAnchors = new Map<string, Editor>();

export interface PendingCommentAnchor extends AnchoredRange {
  readonly text: string;
  readonly threadId: string | null;
}

type PendingCommentAnchors = ReadonlyMap<string, PendingCommentAnchor>;

type PendingCommentAnchorChange =
  | {
      readonly kind: 'queue';
      readonly operationId: string;
      readonly selection: CapturedCommentSelection;
    }
  | { readonly kind: 'mark'; readonly operationId: string; readonly threadId: string }
  | { readonly kind: 'release'; readonly operationId: string };

const NO_PENDING_ANCHORS: PendingCommentAnchors = new Map();

const pendingAnchorKey = new PluginKey<PendingCommentAnchors>('okPendingCommentAnchors');

function movePendingAnchors(
  anchors: PendingCommentAnchors,
  tr: Transaction,
  state: EditorState,
): PendingCommentAnchors {
  const moved = new Map<string, PendingCommentAnchor>();
  for (const [operationId, anchor] of anchors) {
    const range = moveAnchoredRange(anchor, tr, state);
    if (range !== null) moved.set(operationId, { ...anchor, ...range });
  }
  return moved;
}

function changePendingAnchors(
  anchors: PendingCommentAnchors,
  change: PendingCommentAnchorChange,
  state: EditorState,
): PendingCommentAnchors {
  const next = new Map(anchors);
  switch (change.kind) {
    case 'queue': {
      const { from, to, text } = change.selection;
      next.set(change.operationId, { ...anchorRange(state, from, to), text, threadId: null });
      break;
    }
    case 'mark': {
      const anchor = next.get(change.operationId);
      if (anchor !== undefined)
        next.set(change.operationId, { ...anchor, threadId: change.threadId });
      break;
    }
    case 'release':
      next.delete(change.operationId);
      break;
  }
  return next;
}

const pendingAnchorPlugin = new Plugin<PendingCommentAnchors>({
  key: pendingAnchorKey,
  state: {
    init: () => NO_PENDING_ANCHORS,
    apply(tr, previous, oldState) {
      const moved = tr.docChanged ? movePendingAnchors(previous, tr, oldState) : previous;
      const change = tr.getMeta(pendingAnchorKey) as PendingCommentAnchorChange | undefined;
      return change === undefined ? moved : changePendingAnchors(moved, change, oldState);
    },
  },
});

export function pendingCommentAnchorsChanged(tr: Transaction): boolean {
  return tr.getMeta(pendingAnchorKey) !== undefined;
}

export function pendingCommentAnchors(state: EditorState): readonly PendingCommentAnchor[] {
  return [...(pendingAnchorKey.getState(state) ?? NO_PENDING_ANCHORS).values()];
}

function changePendingAnchor(editor: Editor, change: PendingCommentAnchorChange): void {
  if (editor.isDestroyed) return;
  if (pendingAnchorKey.getState(editor.state) === undefined)
    editor.registerPlugin(pendingAnchorPlugin, (plugin, plugins) => [plugin, ...plugins]);
  editor.view.dispatch(editor.state.tr.setMeta(pendingAnchorKey, change));
}

export function registerPendingCommentAnchor(
  operationId: string,
  editor: Editor,
  selection: CapturedCommentSelection,
): () => void {
  pendingAnchors.set(operationId, editor);
  changePendingAnchor(editor, { kind: 'queue', operationId, selection });
  return () => releasePendingCommentAnchor(operationId);
}

export type PendingCommentAnchorOutcome = 'marked' | 'unmarked' | 'read-only' | 'missing';

export function attachPendingCommentAnchor(
  operationId: string,
  threadId: string,
): PendingCommentAnchorOutcome {
  const editor = pendingAnchors.get(operationId);
  if (editor === undefined) return 'missing';
  const anchor = editor.isDestroyed
    ? undefined
    : pendingAnchorKey.getState(editor.state)?.get(operationId);
  if (anchor !== undefined && anchor.threadId !== null) return 'missing';
  const failure =
    anchor === undefined ? 'editor-unavailable' : applyCapturedMark(editor, anchor, threadId);
  if (failure !== null) {
    releasePendingCommentAnchor(operationId);
    return failure === 'editor-read-only' ? 'read-only' : 'unmarked';
  }
  changePendingAnchor(editor, { kind: 'mark', operationId, threadId });
  return 'marked';
}

export type TrackedCommentAnchor =
  | { readonly kind: 'tracked'; readonly from: number; readonly to: number }
  | { readonly kind: 'gone' }
  | { readonly kind: 'untracked' };

export function trackedPendingCommentAnchor(
  editor: Editor,
  operationId: string,
): TrackedCommentAnchor {
  if (pendingAnchors.get(operationId) !== editor || editor.isDestroyed)
    return { kind: 'untracked' };
  const anchor = pendingAnchorKey.getState(editor.state)?.get(operationId);
  return anchor === undefined
    ? { kind: 'gone' }
    : { kind: 'tracked', from: anchor.from, to: anchor.to };
}

export function pendingCommentAnchorEditor(operationId: string): Editor | null {
  return pendingAnchors.get(operationId) ?? null;
}

export function locateCommentQuote(
  doc: PMNode,
  quote: string,
  context: { readonly prefix?: string; readonly suffix?: string },
): { from: number; to: number } | null {
  return createAnchorResolver(doc, { onAmbiguous: 'reject', evidence: 'full' })(quote, context);
}

export function releasePendingCommentAnchor(operationId: string): void {
  const editor = pendingAnchors.get(operationId);
  pendingAnchors.delete(operationId);
  if (editor !== undefined) changePendingAnchor(editor, { kind: 'release', operationId });
}

export function captureCommentSelection(
  editor: Editor,
  range: { readonly from: number; readonly to: number } = editor.state.selection,
): CapturedCommentSelection | null {
  if (editor.isDestroyed || !validRange(editor, range)) return null;
  const text = commentQuoteText(editor.state.doc, range.from, range.to);
  if (text.trim().length === 0) return null;
  return { from: range.from, to: range.to, text };
}

export function isReadOnlyCommentEditor(editor: Editor): boolean {
  return !editor.isDestroyed && !editor.isEditable;
}

export function commentRangeCannotHoldMark(
  editor: Editor,
  range: { readonly from: number; readonly to: number },
): boolean {
  if (editor.isDestroyed || !validRange(editor, range)) return false;
  const allowCode = editorSupportsCodeBlockComments(editor);
  let inline = false;
  let unsupportedCode = false;
  editor.state.doc.nodesBetween(range.from, range.to, (node, pos) => {
    if (unsupportedCode) return false;
    if (node.isInline) inline = true;
    if (
      !allowCode &&
      node.type.name === 'codeBlock' &&
      node.content.size > 0 &&
      range.from < pos + node.nodeSize - 1 &&
      range.to > pos + 1
    )
      unsupportedCode = true;
    return !unsupportedCode && (!inline || !allowCode);
  });
  return !inline || unsupportedCode;
}

export function commentMarkCleanupNeeded(editor: Editor, threadId: string): boolean {
  return (
    !isReadOnlyCommentEditor(editor) || findCommentThreadRange(editor.state.doc, threadId) !== null
  );
}

export function commentTextTarget(
  editor: Editor,
  selection: CapturedCommentSelection,
): CommentTextTarget {
  const { doc } = editor.state;
  const quote = commentQuoteText(doc, selection.from, selection.to);
  if (quote.length === 0 || quote.length > MAX_COMMENT_QUOTE_LENGTH) return { kind: 'text' };
  return { kind: 'text', quote, ...captureSelectionContext(doc, selection.from, selection.to) };
}

export function deriveCommentThreadAnchorState(
  editor: Editor,
  threadId: string,
): Extract<CommentThreadAnchorState, 'attached' | 'context-lost'> {
  if (editor.isDestroyed) return 'context-lost';
  return findCommentThreadRange(editor.state.doc, threadId) === null ? 'context-lost' : 'attached';
}

export function deriveCommentThreadAnchorStates(
  editor: Editor,
  threads: readonly CommentThread[],
): readonly CommentThreadWithAnchorState[] {
  const ranges = editor.isDestroyed
    ? new Map<string, readonly CommentThreadRange[]>()
    : findCommentThreadRangesByThread(editor.state.doc);
  const resolveQuote = editor.isDestroyed
    ? null
    : createAnchorResolver(editor.state.doc, { onAmbiguous: 'reject', evidence: 'full' });
  let resolveBestQuote: ReturnType<typeof createAnchorResolver> | undefined;
  const locatedPieces = (thread: CommentThread) => {
    const located =
      resolveQuote === null
        ? null
        : locateQuotedCommentRange(editor.state.doc, thread, resolveQuote);
    return located === null ? [] : [located];
  };
  const quoteRepeats = (thread: CommentThread): boolean => {
    if (resolveQuote === null) return false;
    resolveBestQuote ??= createAnchorResolver(editor.state.doc, { evidence: 'full' });
    return locateQuotedCommentRange(editor.state.doc, thread, resolveBestQuote) !== null;
  };
  return threads.map((thread): CommentThreadWithAnchorState => {
    if (thread.target.kind === 'unknown')
      return { thread, anchorState: 'unsupported', anchorText: null };
    if (thread.target.kind === 'property' || thread.target.kind === 'document') {
      return { thread, anchorState: 'attached', anchorText: null };
    }
    const pieces = ranges.get(thread.id) ?? locatedPieces(thread);
    if (pieces.length > 0)
      return {
        thread,
        anchorState: 'attached',
        anchorText: commentRangesQuoteText(editor.state.doc, pieces),
      };
    return {
      thread,
      anchorState: quoteRepeats(thread) ? 'ambiguous' : 'context-lost',
      anchorText: null,
    };
  });
}

export function locateCommentThreadRanges(
  doc: PMNode,
  threads: readonly CommentThread[],
): CommentThreadRange[] {
  if (threads.length === 0) return [];
  const wanted = new Set(
    threads.filter((thread) => thread.target.kind !== 'unknown').map((thread) => thread.id),
  );
  const placed = findCommentThreadRanges(doc).filter((range) => wanted.has(range.threadId));
  const marked = new Set(placed.map((range) => range.threadId));
  let resolveQuote: ReturnType<typeof createAnchorResolver> | undefined;
  for (const thread of threads) {
    if (marked.has(thread.id)) continue;
    if (thread.target.kind !== 'text' || !thread.target.quote) continue;
    resolveQuote ??= createAnchorResolver(doc, { onAmbiguous: 'reject', evidence: 'full' });
    const range = locateQuotedCommentRange(doc, thread, resolveQuote);
    if (range) placed.push({ threadId: thread.id, ...range });
  }
  return placed;
}

export function commentThreadLocator(
  thread: CommentThread,
): (doc: PMNode) => CommentThreadRange | null {
  return (doc) => locateCommentThreadRanges(doc, [thread])[0] ?? null;
}

export function locateQuotedCommentRange(
  doc: PMNode,
  thread: CommentThread,
  resolve = createAnchorResolver(doc, { onAmbiguous: 'reject', evidence: 'full' }),
): { from: number; to: number } | null {
  if (thread.target.kind !== 'text' || !thread.target.quote) return null;
  return resolve(thread.target.quote, {
    prefix: thread.target.prefix,
    suffix: thread.target.suffix,
  });
}

export function reattachCommentThread(
  editor: Editor,
  threadId: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: AnchorFailureReason } {
  if (!editor.isDestroyed && findCommentThreadRange(editor.state.doc, threadId) !== null)
    return { ok: true };
  if (isReadOnlyCommentEditor(editor)) return { ok: false, reason: 'editor-read-only' };
  const selection = captureCommentSelection(editor);
  if (selection === null || commentRangeCannotHoldMark(editor, selection))
    return { ok: false, reason: 'invalid-selection' };
  const failure = applyCapturedMark(editor, selection, threadId);
  return failure === null ? { ok: true } : { ok: false, reason: failure };
}

export function createAnchoredCommentThread(
  editor: Editor,
  request: {
    readonly docId: string;
    readonly visibility: CommentVisibility;
    readonly body: string;
    readonly mentions?: readonly CommentMention[];
    readonly selection: CapturedCommentSelection;
  },
  api: CommentLifecycleApi = defaultApi,
): Promise<CreateAnchoredCommentResult> {
  const selectionFailure = validateCapturedSelection(editor, request.selection);
  if (selectionFailure !== null) {
    return Promise.resolve({ ok: false, stage: 'selection', reason: selectionFailure });
  }

  const key = JSON.stringify([
    request.docId,
    request.visibility,
    request.body,
    request.mentions,
    request.selection.from,
    request.selection.to,
    request.selection.text,
  ]);
  const active = inFlightCreates.get(editor) ?? new Map();
  const existing = active.get(key);
  if (existing !== undefined) return existing;

  const operation = runCreate(editor, request, api).finally(() => {
    active.delete(key);
    if (active.size === 0) inFlightCreates.delete(editor);
  });
  active.set(key, operation);
  inFlightCreates.set(editor, active);
  return operation;
}

export async function deleteAnchoredCommentThread(
  editor: Editor,
  threadId: string,
  api: CommentLifecycleApi = defaultApi,
): Promise<DeleteAnchoredCommentResult> {
  if (editor.isDestroyed) {
    return { ok: false, stage: 'anchor-remove', threadId, reason: 'editor-unavailable' };
  }
  const hadMark = findCommentThreadRange(editor.state.doc, threadId) !== null;
  const deleted = await api.delete(threadId);
  if (!deleted.ok) return { ok: false, stage: 'thread-delete', failure: deleted };
  if (
    !hadMark ||
    isReadOnlyCommentEditor(editor) ||
    findCommentThreadRange(editor.state.doc, threadId) === null
  ) {
    return { ok: true, threadId: deleted.value };
  }
  if (editor.isDestroyed) {
    return { ok: false, stage: 'anchor-remove', threadId, reason: 'editor-unavailable' };
  }

  try {
    const removed = editor.commands.unsetCommentThread(threadId);
    if (!removed || findCommentThreadRange(editor.state.doc, threadId) !== null) {
      return { ok: false, stage: 'anchor-remove', threadId, reason: 'mark-removal-failed' };
    }
  } catch {
    return { ok: false, stage: 'anchor-remove', threadId, reason: 'mark-removal-failed' };
  }
  return { ok: true, threadId: deleted.value };
}

export function setCommentThreadStatus(
  threadId: string,
  status: CommentThreadStatus,
  api: CommentLifecycleApi = defaultApi,
): Promise<CommentsResult<CommentThread>> {
  return api.update(threadId, { status });
}

async function runCreate(
  editor: Editor,
  request: {
    readonly docId: string;
    readonly visibility: CommentVisibility;
    readonly body: string;
    readonly mentions?: readonly CommentMention[];
    readonly selection: CapturedCommentSelection;
  },
  api: CommentLifecycleApi,
): Promise<CreateAnchoredCommentResult> {
  const created = await api.create({
    docId: request.docId,
    target: commentTextTarget(editor, request.selection),
    visibility: request.visibility,
    body: serializeCommentDraft(request.body, request.mentions ?? []),
  });
  if (!created.ok) return { ok: false, stage: 'thread-create', failure: created };
  if (isReadOnlyCommentEditor(editor) || commentRangeCannotHoldMark(editor, request.selection))
    return { ok: true, thread: created.value };

  const failure = applyCapturedMark(editor, request.selection, created.value.id);
  if (failure === null) return { ok: true, thread: created.value };

  return {
    ok: false,
    stage: 'anchor',
    reason: failure,
    thread: created.value,
  };
}

function applyCapturedMark(
  editor: Editor,
  selection: CapturedCommentSelection,
  threadId: string,
): AnchorFailureReason | null {
  if (!editor.isDestroyed && findCommentThreadRange(editor.state.doc, threadId) !== null)
    return null;
  if (isReadOnlyCommentEditor(editor)) return 'editor-read-only';
  const failure = validateCapturedSelection(editor, selection);
  if (failure !== null) return failure;
  if (commentRangeCannotHoldMark(editor, selection)) return 'invalid-selection';
  const parsedId = CommentThreadIdSchema.safeParse(threadId);
  const markType = editor.state.schema.marks[COMMENT_THREAD_MARK_NAME];
  if (!parsedId.success || markType === undefined) return 'mark-unavailable';

  try {
    editor.view.dispatch(
      editor.state.tr.addMark(
        selection.from,
        selection.to,
        markType.create({ threadId: parsedId.data }),
      ),
    );
  } catch {
    return 'mark-application-failed';
  }
  const range = findCommentThreadRange(editor.state.doc, parsedId.data);
  return range !== null && range.from <= selection.from && range.to >= selection.to
    ? null
    : 'mark-application-failed';
}

function validateCapturedSelection(
  editor: Editor,
  selection: CapturedCommentSelection,
): AnchorFailureReason | null {
  if (editor.isDestroyed) return 'editor-unavailable';
  if (!validRange(editor, selection) || selection.text.trim().length === 0) {
    return 'invalid-selection';
  }
  return commentQuoteText(editor.state.doc, selection.from, selection.to) === selection.text
    ? null
    : 'selection-changed';
}

function validRange(
  editor: Editor,
  range: { readonly from: number; readonly to: number },
): boolean {
  return (
    Number.isInteger(range.from) &&
    Number.isInteger(range.to) &&
    range.from >= 0 &&
    range.from < range.to &&
    range.to <= editor.state.doc.content.size
  );
}
