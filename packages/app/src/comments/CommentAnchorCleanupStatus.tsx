import { findCommentThreadRange } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import type { Editor } from '@tiptap/react';
import { useEffect } from 'react';
import { useDocumentAccess } from '@/editor/document-access';
import {
  type CommentAnchorCleanupRecord,
  clearCommentAnchorCleanup,
  listCommentAnchorCleanups,
  openCommentDraftSession,
} from './comment-draft-repository';
import { useCommentDraftScope } from './use-comment-draft';
import { readCommentThread } from './v1-client';
import { isReadOnlyCommentEditor } from './v1-lifecycle';

async function reconcileDeletedHighlight(
  item: CommentAnchorCleanupRecord,
  editor: Editor,
  session: Awaited<ReturnType<typeof openCommentDraftSession>>,
): Promise<void> {
  if (editor.isDestroyed || isReadOnlyCommentEditor(editor)) return;
  const thread = await readCommentThread(item.threadId);
  if (
    thread.ok ||
    thread.reason !== 'not-found' ||
    editor.isDestroyed ||
    isReadOnlyCommentEditor(editor)
  )
    return;
  if (findCommentThreadRange(editor.state.doc, item.threadId) !== null) {
    try {
      editor.commands.unsetCommentThread(item.threadId);
    } catch {
      return;
    }
  }
  if (findCommentThreadRange(editor.state.doc, item.threadId) !== null) return;
  await clearCommentAnchorCleanup(session, item.threadId);
}

export function CommentAnchorCleanupStatus({
  docId,
  editor,
}: {
  docId: string | null;
  editor: Editor | null;
}) {
  'use no memo';
  const scope = useCommentDraftScope();
  const { canEdit, writeHold } = useDocumentAccess();
  const editable = canEdit && writeHold === null;
  useEffect(() => {
    if (!scope || !editable) return;
    let active = true;
    const reconcile = async () => {
      if (!active) return;
      try {
        const session = await openCommentDraftSession(scope);
        const items = await listCommentAnchorCleanups(session);
        if (!active) return;
        for (const item of items) {
          if (!active || editor === null || editor.isDestroyed || item.docId !== docId) continue;
          await reconcileDeletedHighlight(item, editor, session);
        }
      } catch {
        return;
      }
    };
    void reconcile();
    return () => {
      active = false;
    };
  }, [scope, docId, editor, editable]);
  return null;
}
