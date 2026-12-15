import type { Editor } from '@tiptap/react';
import { useCommentsAvailable } from './provider';
import { V1CommentSelectionAffordance } from './V1CommentSelectionAffordance';

export function CommentSelectionAffordance({
  editor,
  docName,
  docId = null,
  shortcutEnabled,
}: {
  editor: Editor;
  docName: string;
  docId?: string | null;
  shortcutEnabled: boolean;
}) {
  const available = useCommentsAvailable();
  if (!available) return null;
  return (
    <V1CommentSelectionAffordance
      editor={editor}
      docName={docName}
      docId={docId}
      shortcutEnabled={shortcutEnabled}
    />
  );
}
