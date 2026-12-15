import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type { Editor } from '@tiptap/core';
import type * as Y from 'yjs';
import { codeBlockCommentProviders } from '../../lib/code-block-comment-support';

const editorDocName = new WeakMap<Editor, string>();
const editorDocument = new WeakMap<
  Editor,
  { document: Y.Doc; provider: HocuspocusProvider | undefined }
>();

export function setEditorDocName(editor: Editor, docName: string | null): void {
  if (docName === null) {
    editorDocName.delete(editor);
    return;
  }
  editorDocName.set(editor, docName);
}

export function getEditorDocName(editor: Editor): string | null {
  return editorDocName.get(editor) ?? null;
}

export function setEditorDocument(
  editor: Editor,
  document: Y.Doc | null,
  provider?: HocuspocusProvider,
): void {
  if (document === null) {
    editorDocument.delete(editor);
    return;
  }
  editorDocument.set(editor, { document, provider });
}

export function editorSupportsCodeBlockComments(editor: Editor): boolean {
  const provider = editorDocument.get(editor)?.provider;
  return (
    provider === undefined || (provider.isAuthenticated && codeBlockCommentProviders.has(provider))
  );
}

export function documentLineageId(document: Y.Doc): string | null {
  const value = document.getMap(LIFECYCLE_ROOT).get(LINEAGE_DOC_ID_KEY);
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function getEditorPageId(editor: Editor): string | null {
  const document = editorDocument.get(editor)?.document;
  return document === undefined ? null : documentLineageId(document);
}

export function subscribeEditorPageId(editor: Editor, listener: () => void): () => void {
  const lifecycle = editorDocument.get(editor)?.document.getMap(LIFECYCLE_ROOT);
  if (lifecycle === undefined) return () => {};
  lifecycle.observe(listener);
  return () => lifecycle.unobserve(listener);
}
