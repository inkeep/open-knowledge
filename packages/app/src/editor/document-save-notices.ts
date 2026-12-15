import { parseDocumentSaveNotice } from '@inkeep/openknowledge-core/document-save-notices';
import { registerBrainScopeReset } from '@/lib/brain-scope';

const refusedDocs = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function showDocumentSaveNotice(docName: string, payload: string): void {
  const notice = parseDocumentSaveNotice(payload);
  if (notice === undefined) return;
  if (notice.type === 'document-saves-refusal-cleared') {
    dismissDocumentSaveNotice(docName);
    return;
  }
  if (refusedDocs.has(docName)) return;
  refusedDocs.add(docName);
  notify();
}

export function dismissDocumentSaveNotice(docName: string): void {
  if (!refusedDocs.delete(docName)) return;
  notify();
}

export function dismissAllDocumentSaveNotices(): void {
  if (refusedDocs.size === 0) return;
  refusedDocs.clear();
  notify();
}

export function docSavesRefused(): string | null {
  for (const docName of refusedDocs) return docName;
  return null;
}

export function subscribeDocSavesRefused(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

registerBrainScopeReset(dismissAllDocumentSaveNotices);
