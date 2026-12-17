import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useListedDocExt } from '@/components/use-document-editor-kind';
import { type DeckSource, useDeckSource } from '@/lib/use-deck-source';
import { type EditorSurface, fixedEditingSurfaceFor } from './selection-stats';
import type { EditorModeValue } from './use-editor-mode';

export function useFixedEditingSurface(
  documentPath: string | null,
  provider: HocuspocusProvider | null,
): EditorSurface | null {
  return usePageEditingSurface(documentPath, provider).fixedSurface;
}

export function usePageEditingSurface(
  documentPath: string | null,
  provider: HocuspocusProvider | null,
): { deckSource: DeckSource; fixedSurface: EditorSurface | null } {
  const docExt = useListedDocExt(documentPath);
  const deckSource = useDeckSource(provider, documentPath);
  return {
    deckSource,
    fixedSurface: deckSource.forcesSource ? 'source' : fixedEditingSurfaceFor(documentPath, docExt),
  };
}

export function useEditingSurface(
  documentPath: string | null,
  provider: HocuspocusProvider | null,
  editorMode: EditorModeValue,
): EditorSurface {
  return useFixedEditingSurface(documentPath, provider) ?? editorMode;
}
