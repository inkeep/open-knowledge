import type { HocuspocusProvider, HocuspocusProviderConfiguration } from '@hocuspocus/provider';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type CollaborationSession, collaborationSessionFor } from './collaboration-session';

export interface ManagedCollaborationProviderOptions {
  forceSyncInterval?: number;
  prepareSuspend?: () => Promise<boolean>;
  canSuspend?: () => boolean;
  canResume?: () => boolean;
  canForceSync?: () => boolean;
  onSuspend?: () => void;
  onResume?: () => void;
  onSubscriptionEnd?: () => void;
  prepareDocumentReceipt?: (update: Uint8Array) => { applied: () => void };
  connectedWhileHidden?: boolean;
}

export interface ManagedCollaborationProvider {
  readonly suspended: boolean;
  suspend: () => void;
  resume: () => void;
  dispose: () => void;
}

export type CollaborationProviderConfiguration = Omit<
  HocuspocusProviderConfiguration,
  'url' | 'websocketProvider' | 'preserveTrailingSlash' | 'sessionAwareness' | 'forceSyncInterval'
>;

export function createCollaborationProvider(
  configuration: CollaborationProviderConfiguration,
  session: CollaborationSession,
): HocuspocusProvider {
  return session.createProvider(configuration);
}

export function destroyCollaborationProvider(provider: HocuspocusProvider): void {
  try {
    provider.destroy();
  } finally {
    const released = new Y.Doc();
    const releasedAwareness = new Awareness(released);
    releasedAwareness.destroy();
    provider.configuration.document = released;
    provider.configuration.awareness = releasedAwareness;
    provider.configuration.token = null;
  }
}

export function manageCollaborationProvider(
  provider: HocuspocusProvider,
  options: ManagedCollaborationProviderOptions = {},
): ManagedCollaborationProvider {
  const session = collaborationSessionFor(provider);
  const dispose = session.manage(provider, options);
  return {
    get suspended() {
      return session.isSubscriptionSuspended(provider);
    },
    suspend: () => session.suspendSubscription(provider),
    resume: () => session.resumeSubscription(provider),
    dispose,
  };
}
