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
  docName: string | null,
): DeckSource {
  const editorKind = useDocumentEditorKind(docName);
  const eligible =
    provider !== null &&
    brainCapabilities().slideDecks !== 'dual-mode' &&
    editorKind === 'markdown';
  const deck = useBooleanFrontmatterField(provider, 'slides', eligible);
  const open = useSyncExternalStore(
    subscribeDeckSourceLatches,
    () => docName !== null && isOpenDoc(docName),
  );
  const latched = useSyncExternalStore(
    subscribeDeckSourceLatches,
    () => docName !== null && isLatchedDoc(docName),
  );
  const liveDeck = eligible && deck;
  useEffect(() => {
    if (liveDeck && open && docName !== null) latchOpenDoc(docName);
  }, [liveDeck, open, docName]);
  const mode: DeckSourceMode = !eligible ? 'none' : deck ? 'deck' : latched ? 'latched' : 'none';
  return {
    mode,
    forcesSource: mode !== 'none',
    isLiveDeck: mode === 'deck',
    chooseMode: (next, applyMode) => {
      if (next === 'wysiwyg' && mode === 'latched' && docName !== null) releaseLatch(docName);
      applyMode(next);
    },
  };
}
