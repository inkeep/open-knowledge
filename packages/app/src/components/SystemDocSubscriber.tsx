import { CLOUD_AUTH_ERROR } from '@inkeep/openknowledge-core/cloud-request-headers';
import { DerivedViewChannelSchema } from '@inkeep/openknowledge-core/schemas/cc1';
import { useEffect, useRef } from 'react';
import * as Y from 'yjs';
import { useDocumentContext } from '@/editor/DocumentContext';
import { tabSessionId } from '@/editor/tab-identity';
import { raiseAgentReplyBanner } from '@/lib/agent-reply-banners';
import { buildAuthToken } from '@/lib/auth-token';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { getBrowserBrainPrincipal } from '@/lib/brain-capabilities';
import { brainOpenStateOf, setBrainOpenState } from '@/lib/brain-open-store';
import { registerBrainSessionRestore, reportBrainAccountChanged } from '@/lib/brain-session-ended';
import { dispatchCC1Stateless, SYSTEM_DOC_NAME } from '@/lib/cc1';
import { invalidateChannelResources } from '@/lib/data/resource';
import { createDerivedViewSignalThrottle } from '@/lib/derived-view-signal-throttle';
import {
  emitDocPersisted,
  emitDocumentsChanged,
  subscribeToDocumentsChanged,
} from '@/lib/documents-events';
import { setFolderSync } from '@/lib/folder-sync-store';
import {
  createCollaborationProvider,
  manageCollaborationProvider,
} from '@/lib/managed-collaboration-provider';
import { noteServerContentChanged } from '@/lib/server-content-changes';
import { createSyncedReconnectGate } from '@/lib/server-info-refresh';
import { bindSystemChannel } from '@/lib/system-channel-liveness';

export function SystemDocSubscriber() {
  const {
    collabUrl,
    collaborationSession,
    setSystemProvider,
    updateServerInstanceId,
    observeDiskAck,
    refreshServerInfo,
  } = useDocumentContext();

  const handlersRef = useRef({
    updateServerInstanceId,
    observeDiskAck,
    refreshServerInfo,
  });
  useEffect(() => {
    handlersRef.current = {
      updateServerInstanceId,
      observeDiskAck,
      refreshServerInfo,
    };
  });

  useEffect(() => {
    if (collabUrl === null || collaborationSession === null) return;
    const doc = new Y.Doc();
    const principal = getBrowserBrainPrincipal();
    let accountMismatch = false;
    const derivedViews = createDerivedViewSignalThrottle(emitDocumentsChanged);
    const provider = createCollaborationProvider(
      {
        name: SYSTEM_DOC_NAME,
        document: doc,
        token: buildAuthToken(
          null,
          principal === null ? null : { principalId: principal.id, tabSessionId },
          null,
        ),
        onAuthenticationFailed: ({ reason }) => {
          if (reason !== CLOUD_AUTH_ERROR.principalMismatch) return;
          accountMismatch = true;
          collaborationSession.detach(provider);
          reportBrainAccountChanged('collaboration');
        },
        onStateless: ({ payload }: { payload: string }) => {
          dispatchCC1Stateless(payload, {
            onServerInfo: (info) => {
              setBrainOpenState(brainOpenStateOf(info.projectOpen));
              setFolderSync(info.folderSync);
              handlersRef.current.updateServerInstanceId(info.serverInstanceId);
            },
            onDiskAck: (p) => {
              handlersRef.current.observeDiskAck(p.documentPath, p.sv);
              emitDocPersisted(p.documentPath);
            },
            onDerivedView: (p) => {
              if (p.ch === 'project-authorization')
                void recheckBrainAccess('authorization-changed');
              derivedViews.signal(p.ch, p.dirs);
            },
            onAgentReply: (reply) => {
              const notifications = window.okDesktop?.notifications;
              if (notifications === undefined) return;
              raiseAgentReplyBanner(reply, { notifications, isFocused: () => document.hasFocus() });
            },
            onContent: (content) => {
              noteServerContentChanged(content.docs);
            },
            onBrainOpen: (brainOpen) => {
              setBrainOpenState(brainOpenStateOf(brainOpen));
            },
            onUnreadableBrainOpen: (raw) => {
              console.warn(
                '[CC1] Unreadable project-open phase, reading the project as open:',
                raw.slice(0, 100),
              );
            },
            onUnreadableFolderSync: (raw) => {
              console.warn(
                '[CC1] Unreadable folder sync state, showing no folder sync state:',
                raw.slice(0, 100),
              );
            },
            onUnknown: (raw) => {
              console.warn('[CC1] Unparseable stateless payload, skipping:', raw.slice(0, 100));
            },
          });
        },
        onClose: ({ event }) => {
          console.warn('[CC1] __system__ connection closed:', event.code, event.reason);
        },
        onDisconnect: () => {
          console.warn('[CC1] __system__ disconnected - derived views may be stale');
        },
      },
      collaborationSession,
    );

    manageCollaborationProvider(provider, { connectedWhileHidden: true });
    const unregisterRestore = registerBrainSessionRestore(() => {
      if (!accountMismatch) return;
      accountMismatch = false;
      collaborationSession.attach(provider);
    });
    const unsubscribe = subscribeToDocumentsChanged((channels) => {
      invalidateChannelResources(channels);
    });

    const onReconnectSynced = createSyncedReconnectGate(() => {
      void handlersRef.current.refreshServerInfo();
    });
    const systemChannel = bindSystemChannel(() => provider.synced);
    provider.on('disconnect', () => systemChannel.lost());
    let resyncedBefore = false;
    provider.on('synced', () => {
      systemChannel.live();
      emitDocumentsChanged(
        [...DerivedViewChannelSchema.options],
        resyncedBefore ? { reconnect: true } : undefined,
      );
      void recheckBrainAccess(resyncedBefore ? 'immediate' : 'passive');
      resyncedBefore = true;
      onReconnectSynced();
    });

    const warnedStaleAgentClients = new Set<number>();
    const handleAwarenessChange = (): void => {
      if (process.env.NODE_ENV === 'test' || !provider.awareness) return;
      for (const [clientId, state] of provider.awareness.getStates().entries()) {
        if (warnedStaleAgentClients.has(clientId)) continue;
        const user = (state as { user?: { type?: string } }).user;
        if (user?.type === 'agent') {
          warnedStaleAgentClients.add(clientId);
          console.warn(
            `[agent-presence] observed stale AwarenessUser.type === 'agent' from clientID ${clientId} — probably a stale bundled client`,
          );
        }
      }
    };
    provider.awareness?.on('change', handleAwarenessChange);
    setSystemProvider(provider);

    return () => {
      derivedViews.dispose();
      unregisterRestore();
      unsubscribe();
      provider.awareness?.off('change', handleAwarenessChange);
      setSystemProvider(null);
      systemChannel.release();
      provider.destroy();
      doc.destroy();
    };
  }, [collabUrl, collaborationSession, setSystemProvider]);

  return null;
}
