import { parseDocumentSaveNotice } from '@inkeep/openknowledge-core/document-save-notices';
import { registerBrainScopeReset } from '@/lib/brain-scope';

const refusedDocs = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function showDocumentSaveNotice(documentPath: string, payload: string): void {
  const notice = parseDocumentSaveNotice(payload);
  if (notice === undefined) return;
  if (notice.type === 'document-saves-refusal-cleared') {
    dismissDocumentSaveNotice(documentPath);
    return;
  }
  if (refusedDocs.has(documentPath)) return;
  refusedDocs.add(documentPath);
  notify();
}

export function dismissDocumentSaveNotice(documentPath: string): void {
  if (!refusedDocs.delete(documentPath)) return;
  notify();
}

export function dismissAllDocumentSaveNotices(): void {
  if (refusedDocs.size === 0) return;
  refusedDocs.clear();
  notify();
}

export function docSavesRefused(): string | null {
  for (const documentPath of refusedDocs) return documentPath;
  return null;
}

export function subscribeDocSavesRefused(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

registerBrainScopeReset(dismissAllDocumentSaveNotices);
