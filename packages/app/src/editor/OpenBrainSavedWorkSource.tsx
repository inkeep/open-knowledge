import { useEffect } from 'react';
import { setOpenBrainSavedWork } from '@/lib/open-brain-saved-work';
import { useDocumentContext } from './DocumentContext';

export function OpenBrainSavedWorkSource(): null {
  const { providerPool: pool } = useDocumentContext();

  useEffect(() => {
    if (pool === null) return;
    return setOpenBrainSavedWork(pool);
  }, [pool]);

  return null;
}
