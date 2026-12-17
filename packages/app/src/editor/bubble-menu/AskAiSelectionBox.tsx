import type { Editor } from '@tiptap/react';
import { Suspense, useEffect, useState } from 'react';
import { selectedSpan } from '@/comments/selected-span';
import { subscribeToAskAiBoxRequests } from '@/components/handoff/ask-ai-selection-events';
import { useAskAiPassageCards } from '@/lib/acp/use-ask-ai-passage-cards';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { selectionSnapshotFromWysiwyg } from '../selection-context';
import type { AskAiPassage } from './AskAiBox';

const AskAiBox = lazyWithPreload(async () => ({ default: (await import('./AskAiBox')).AskAiBox }));

export function AskAiSelectionBox({
  editor,
  documentPath,
  active,
}: {
  editor: Editor;
  documentPath: string;
  active: boolean;
}) {
  const available = useAskAiPassageCards();
  const listening = active && available;
  const [passage, setPassage] = useState<AskAiPassage | null>(null);

  useEffect(() => {
    if (!listening) return;
    const stop = subscribeToAskAiBoxRequests(() => {
      const snapshot = selectionSnapshotFromWysiwyg(editor, documentPath);
      if (snapshot === null) return false;
      setPassage({ span: selectedSpan(editor.state.selection), snapshot });
      return true;
    });
    return () => {
      stop();
      setPassage(null);
    };
  }, [listening, editor, documentPath]);

  if (passage === null) return null;
  return (
    <Suspense fallback={null}>
      <AskAiBox
        key={`${passage.span.from}:${passage.span.to}`}
        editor={editor}
        passage={passage}
        onClose={() => setPassage(null)}
      />
    </Suspense>
  );
}
