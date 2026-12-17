import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useEffect, useSyncExternalStore } from 'react';
import { useDocumentEditorKind } from '@/components/use-document-editor-kind';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import { brainCapabilities } from './brain-capabilities';
import {
  isLatchedDoc,
  isOpenDoc,
  latchOpenDoc,
  releaseLatch,
  subscribeDeckSourceLatches,
} from './deck-source-latches';
import { useBooleanFrontmatterField } from './use-boolean-frontmatter-field';

type DeckSourceMode = 'deck' | 'latched' | 'none';

export interface DeckSource {
  readonly mode: DeckSourceMode;
  readonly forcesSource: boolean;
  readonly isLiveDeck: boolean;
  readonly chooseMode: (mode: EditorModeValue, applyMode: (mode: EditorModeValue) => void) => void;
}

export function useDeckSource(
  provider: HocuspocusProvider | null,
  documentPath: string | null,
): DeckSource {
  const editorKind = useDocumentEditorKind(documentPath);
  const eligible =
    provider !== null &&
    brainCapabilities().slideDecks !== 'dual-mode' &&
    editorKind === 'markdown';
  const deck = useBooleanFrontmatterField(provider, 'slides', eligible);
  const open = useSyncExternalStore(
    subscribeDeckSourceLatches,
    () => documentPath !== null && isOpenDoc(documentPath),
  );
  const latched = useSyncExternalStore(
    subscribeDeckSourceLatches,
    () => documentPath !== null && isLatchedDoc(documentPath),
  );
  const liveDeck = eligible && deck;
  useEffect(() => {
    if (liveDeck && open && documentPath !== null) latchOpenDoc(documentPath);
  }, [liveDeck, open, documentPath]);
  const mode: DeckSourceMode = !eligible ? 'none' : deck ? 'deck' : latched ? 'latched' : 'none';
  return {
    mode,
    forcesSource: mode !== 'none',
    isLiveDeck: mode === 'deck',
    chooseMode: (next, applyMode) => {
      if (next === 'wysiwyg' && mode === 'latched' && documentPath !== null)
        releaseLatch(documentPath);
      applyMode(next);
    },
  };
}
