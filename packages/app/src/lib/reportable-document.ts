import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useEffect, useSyncExternalStore } from 'react';
import { useCommentDocumentId } from '@/comments/document-id';
import { isCloudHost, publicApiBrainId, subscribeBrowserBrain } from './brain-capabilities';
import { registerBrainScopeReset } from './brain-scope';

export interface ReportableDocument {
  readonly brainId: string;
  readonly documentId: string;
}

let current: ReportableDocument | null = null;
const listeners = new Set<() => void>();

function publish(next: ReportableDocument | null): void {
  if (
    current === next ||
    (current !== null &&
      next !== null &&
      current.brainId === next.brainId &&
      current.documentId === next.documentId)
  )
    return;
  current = next;
  for (const listener of listeners) listener();
}

export function showReportableDocument(document: ReportableDocument): () => void {
  publish(document);
  return () => {
    if (current?.brainId === document.brainId && current.documentId === document.documentId)
      publish(null);
  };
}

export function getReportableDocument(): ReportableDocument | null {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useReportableDocument(): ReportableDocument | null {
  return useSyncExternalStore(subscribe, getReportableDocument, () => null);
}

registerBrainScopeReset(() => {
  publish(null);
});

export function useShowReportableDocument(provider: HocuspocusProvider | null): void {
  const documentId = useCommentDocumentId(provider);
  const shownBrainId = useSyncExternalStore(subscribeBrowserBrain, publicApiBrainId, () => null);
  const brainId =
    typeof window !== 'undefined' && window.okDesktop == null && isCloudHost()
      ? shownBrainId
      : null;
  useEffect(() => {
    if (documentId === null || brainId === null) return;
    return showReportableDocument({ brainId, documentId });
  }, [brainId, documentId]);
}
