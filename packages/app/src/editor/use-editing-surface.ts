import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useListedDocExt } from '@/components/use-document-editor-kind';
import { type DeckSource, useDeckSource } from '@/lib/use-deck-source';
import { type EditorSurface, fixedEditingSurfaceFor } from './selection-stats';
import type { EditorModeValue } from './use-editor-mode';

export function useFixedEditingSurface(
  docName: string | null,
  provider: HocuspocusProvider | null,
): EditorSurface | null {
  return usePageEditingSurface(docName, provider).fixedSurface;
}

export function usePageEditingSurface(
  docName: string | null,
  provider: HocuspocusProvider | null,
): { deckSource: DeckSource; fixedSurface: EditorSurface | null } {
  const docExt = useListedDocExt(docName);
  const deckSource = useDeckSource(provider, docName);
  return {
    deckSource,
    fixedSurface: deckSource.forcesSource ? 'source' : fixedEditingSurfaceFor(docName, docExt),
  };
}

export function useEditingSurface(
  docName: string | null,
  provider: HocuspocusProvider | null,
  editorMode: EditorModeValue,
): EditorSurface {
  return useFixedEditingSurface(docName, provider) ?? editorMode;
}
