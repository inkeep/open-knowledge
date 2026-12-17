import type { HocuspocusProvider } from '@hocuspocus/provider';
import { type ReactNode, use } from 'react';
import { type CollaborationError, syncPromiseForSuspense } from '@/editor/sync-promise';

interface DocumentBoundaryProps {
  documentPath: string;
  provider: HocuspocusProvider;
  children: ReactNode;
  collaborationError?: CollaborationError;
}

export function DocumentBoundary({
  documentPath,
  provider,
  children,
  collaborationError,
}: DocumentBoundaryProps) {
  if (collaborationError) throw collaborationError;
  use(syncPromiseForSuspense(documentPath, provider));
  return <>{children}</>;
}
