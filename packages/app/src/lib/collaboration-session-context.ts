import { createContext, use } from 'react';
import type { CollaborationSession } from './collaboration-session';

export const CollaborationSessionContext = createContext<CollaborationSession | null | undefined>(
  undefined,
);

export function useCollaborationSession(): CollaborationSession | null {
  const session = use(CollaborationSessionContext);
  if (session === undefined) {
    throw new Error('useCollaborationSession must be used within <DocumentProvider />');
  }
  return session;
}
