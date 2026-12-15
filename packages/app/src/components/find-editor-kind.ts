import type { DocumentEditorKind } from './document-editor-kind';

export type FindEditorKind = Extract<DocumentEditorKind, 'markdown' | 'text'>;

export function findEditorKindOf(editorKind: DocumentEditorKind | null): FindEditorKind | null {
  return editorKind === 'markdown' || editorKind === 'text' ? editorKind : null;
}
