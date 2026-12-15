import { useEffect } from 'react';
import { subscribeEditingResumed } from '@/lib/brain-open-store';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { installCollaborationLifecycle } from '@/lib/install-collaboration-lifecycle';
import { useDocumentContext } from './DocumentContext';
import { installEditorLifecycleFlush } from './install-editor-lifecycle-flush';
import { refreshOpenDocuments } from './refresh-documents-from-disk';

export function EditorLifecycleFlush(): null {
  const { providerPool: pool } = useDocumentContext();

  useEffect(() => installCollaborationLifecycle(), []);

  useEffect(() => {
    if (pool === null) return;
    return registerBrainSessionRecovery({
      save: (unsent, homeDeparture) =>
        unsent === 'refused' ? pool.keepRefusedEdits() : pool.prepareForNavigation(homeDeparture),
      resume: () => pool.resumeAccountSession(),
    });
  }, [pool]);

  useEffect(() => {
    if (pool === null) return;
    return subscribeEditingResumed(() => pool.resyncAll());
  }, [pool]);

  useEffect(() => {
    if (pool === null) return;
    let cancelRefresh: (() => void) | undefined;
    const stop = installEditorLifecycleFlush({
      onHide: () => pool.flushOnHide(),
      onVisible: () => pool.resyncOnVisible(),
      onResume: () => {
        cancelRefresh?.();
        cancelRefresh = refreshOpenDocuments(() => pool.openDocNames());
      },
    });
    return () => {
      stop();
      cancelRefresh?.();
    };
  }, [pool]);

  return null;
}
