import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useLayoutEffect, useState } from 'react';
import { useDocumentEditorKind } from '@/components/use-document-editor-kind';
import { type DocumentStats, EMPTY_STATS } from '@/lib/document-stats';
import { watchDocumentStats } from '@/lib/document-stats-watch';

export function useDocumentStats(
  provider: HocuspocusProvider | null,
  activePath: string | null,
): DocumentStats | 'pending' {
  const [stats, setStats] = useState<DocumentStats | 'pending'>(EMPTY_STATS);
  const editorKind = useDocumentEditorKind(activePath);
  const kindKnown = editorKind !== null;
  const plainText = editorKind === 'text';

  useLayoutEffect(() => {
    if (!provider || !activePath || !kindKnown) {
      setStats(EMPTY_STATS);
      return;
    }

    return watchDocumentStats(provider.document.getText('source'), {
      plainText,
      onStats: setStats,
    });
  }, [provider, activePath, kindKnown, plainText]);

  return stats;
}
