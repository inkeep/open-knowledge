import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useLayoutEffect, useState } from 'react';
import { useDocumentEditorKind } from '@/components/use-document-editor-kind';
import { type DocumentStats, EMPTY_STATS } from '@/lib/document-stats';
import { watchDocumentStats } from '@/lib/document-stats-watch';

export function useDocumentStats(
  provider: HocuspocusProvider | null,
  activeDocName: string | null,
): DocumentStats | 'pending' {
  const [stats, setStats] = useState<DocumentStats | 'pending'>(EMPTY_STATS);
  const editorKind = useDocumentEditorKind(activeDocName);
  const kindKnown = editorKind !== null;
  const plainText = editorKind === 'text';

  useLayoutEffect(() => {
    if (!provider || !activeDocName || !kindKnown) {
      setStats(EMPTY_STATS);
      return;
    }

    return watchDocumentStats(provider.document.getText('source'), {
      plainText,
      onStats: setStats,
    });
  }, [provider, activeDocName, kindKnown, plainText]);

  return stats;
}
