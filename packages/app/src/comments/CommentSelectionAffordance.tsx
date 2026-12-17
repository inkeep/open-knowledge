import type { Editor } from '@tiptap/react';
import { useCommentsAvailable } from './provider';
import { V1CommentSelectionAffordance } from './V1CommentSelectionAffordance';

export function CommentSelectionAffordance({
  editor,
  documentPath,
  docId = null,
  shortcutEnabled,
}: {
  editor: Editor;
  documentPath: string;
  docId?: string | null;
  shortcutEnabled: boolean;
}) {
  const available = useCommentsAvailable();
  if (!available) return null;
  return (
    <V1CommentSelectionAffordance
      editor={editor}
      documentPath={documentPath}
      docId={docId}
      shortcutEnabled={shortcutEnabled}
    />
  );
}
