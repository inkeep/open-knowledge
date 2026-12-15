import type { Editor } from '@tiptap/react';
import { useCommentsAvailable } from './provider';
import { V1CommentAnchorLayer } from './v1-anchor-decorations';

export function CommentAnchorLayer({
  editor,
  docId = null,
}: {
  editor: Editor;
  docId?: string | null;
}) {
  const available = useCommentsAvailable();
  return available ? <V1CommentAnchorLayer editor={editor} docId={docId} /> : null;
}
