import { useEffect } from 'react';
import {
  installStaleTabReloadPrompt,
  waitForSavedWork,
  watchForSavedWork,
} from '@/lib/install-stale-tab-reload-prompt';
import { useDocumentContext } from './DocumentContext';

const SAVE_BEFORE_RELOAD_TIMEOUT_MS = 10_000;

export function StaleTabReloadPrompt(): null {
  const { providerPool: pool } = useDocumentContext();

  useEffect(() => {
    if (pool === null) return;
    return installStaleTabReloadPrompt({
      bridge: window.okDesktop,
      waitForSavedWork: () => waitForSavedWork(pool, SAVE_BEFORE_RELOAD_TIMEOUT_MS),
      watchForSavedWork: (onSaved) => watchForSavedWork(pool, onSaved),
      documentPathsToOpen: () => pool.documentPathsToOpenForReplay(),
      unsavedWorkReport: () => pool.unsavedWorkReport(),
      reload: () => window.location.reload(),
    });
  }, [pool]);

  return null;
}
