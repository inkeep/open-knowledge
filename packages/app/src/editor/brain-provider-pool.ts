import { reportAppUpdateRequired } from '@/lib/app-update-required';
import {
  getBrowserBrainId,
  getBrowserBrainPrincipal,
  resolveStorageNamespace,
} from '@/lib/brain-capabilities';
import { refreshBrowserBrainAccess } from '@/lib/brain-principal';
import { getShownBrain } from '@/lib/brain-scope';
import { reportBrainAccountChanged } from '@/lib/brain-session-ended';
import type { CollaborationSession } from '@/lib/collaboration-session';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  presentedPendingBrain,
  subscribePresentedPendingBrain,
} from '@/lib/pending-brain-presentation';
import {
  holdsPendingBrainCopy,
  notePendingWriting,
  readPendingBrains,
} from '@/lib/pending-brain-record';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { brainStorageScope } from '@/lib/storage-scope';
import { createPagesMadeDuringSetup } from './pages-made-during-setup';
import { MAX_POOL, ProviderPool } from './provider-pool';
import { tabSessionId } from './tab-identity';

export function createBrainProviderPool(session: CollaborationSession): ProviderPool {
  const principal = getBrowserBrainPrincipal();
  const desktop = typeof window !== 'undefined' && window.okDesktop !== undefined;
  const shown = getShownBrain();
  const shownCloudBrainId = shown?.kind === 'cloud' ? shown.brain.brainId : null;
  const pendingBrainId = desktop ? shownCloudBrainId : getBrowserBrainId();
  const cloudWindow = pendingBrainId !== null;
  if (desktop && cloudWindow && principal === null) {
    throw new Error('Cloud collaboration requires an authenticated brain account');
  }
  const pool = new ProviderPool(MAX_POOL, {
    session,
    storageNamespace: resolveStorageNamespace(),
    storageScope: brainStorageScope(),
    backgroundSync: cloudWindow,
    ...(principal === null
      ? {}
      : {
          accountId: principal.id,
          refreshEditAccess: refreshBrowserBrainAccess,
          isPendingBrain: () =>
            pendingBrainId !== null && holdsPendingBrainCopy(principal.id, pendingBrainId),
        }),
  });
  if (cloudWindow)
    pool.setOnClientOutdated(() =>
      reportAppUpdateRequired({
        source: 'client-outdated',
        appVersion: window.okDesktop?.appVersion,
      }),
    );
  if (principal !== null) {
    pool.setTabIdentity({ principalId: principal.id, tabSessionId });
    pool.setOnPrincipalMismatch(() => reportBrainAccountChanged('collaboration'));
    const brainId = getBrowserBrainId();
    if (cloudWindow && brainId !== null) {
      const requestScope = takeBrainRequestScope();
      let listedWriting = new Set<string>();
      const listWritingOnThisDevice = () => {
        if (presentedPendingBrain() !== brainId) return;
        const writing = pool.documentPathsWithPendingEdits();
        if (writing.every((documentPath) => listedWriting.has(documentPath))) return;
        listedWriting = new Set(writing);
        emitDocumentsChanged(['files']);
      };
      let creatingPages = false;
      const triedPages = new Set<string>();
      const followPendingWriting = () => {
        if (pool.isDisposed || requestScope.signal.aborted) return;
        const record = readPendingBrains(principal.id).find(
          (pending) => pending.brainId === brainId,
        );
        if (record === undefined) return;
        if (pool.hasUnsavedWork()) {
          notePendingWriting(principal.id, brainId);
          listWritingOnThisDevice();
        } else if (record.phase === 'ready' && presentedPendingBrain() === null && !creatingPages) {
          creatingPages = true;
          void createPagesMadeDuringSetup(principal.id, brainId, requestScope, {
            triedPages,
            canFinish: () => !pool.isDisposed && !pool.hasUnsavedWork(),
          })
            .finally(() => {
              creatingPages = false;
            })
            .then((finished) => {
              if (!finished) followPendingWriting();
            });
        }
      };
      pool.addUnsyncedWorkListener(followPendingWriting);
      pool.addDisposeListener(subscribePresentedPendingBrain(followPendingWriting));
      followPendingWriting();
    }
  }
  return pool;
}
