import { useLayoutEffect } from 'react';
import { useDocumentContext } from './DocumentContext';
import { retainBrainHumanPresence } from './human-presence-activity';

export function PendingBrainPresence() {
  const { systemProvider } = useDocumentContext();
  useLayoutEffect(() => {
    if (systemProvider) return retainBrainHumanPresence(systemProvider);
  }, [systemProvider]);
  return null;
}
