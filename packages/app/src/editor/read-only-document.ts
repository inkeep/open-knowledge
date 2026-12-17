import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { HocuspocusAuthRejectionReason } from '@inkeep/openknowledge-server';
import type { Transaction } from 'yjs';
import type { PrincipalIdentity } from '@/lib/principal-identity';

export type ReadOnlyRejection =
  | (typeof COLLABORATION_REJECTION)['permissionDenied' | 'residentLimit' | 'documentOpenTooLarge']
  | Exclude<
      HocuspocusAuthRejectionReason,
      'rename-redirect' | (typeof COLLABORATION_REJECTION)['temporarilyUnavailable']
    >
  | 'unknown-rejection'
  | 'policy-close';

export interface ReadOnlyDocument {
  readonly documentPath: string;
  readonly docExt: string;
  readonly collaborationUrl: string;
  readonly principal: PrincipalIdentity;
  readonly onRejected: (rejection: ReadOnlyRejection) => void;
  readonly onDisconnected: () => void;
  readonly onRenameRedirect: (documentPath: string) => void;
}

// precedent #project-scope-as-one-unit app-wide: weak provider identity must remain read-only through teardown after a project switch.
const readOnlyProviders = new WeakMap<HocuspocusProvider, { receiving: boolean }>();

export function markReadOnlyDocumentProvider(provider: HocuspocusProvider): void {
  const state = { receiving: false };
  readOnlyProviders.set(provider, state);
  provider.document.on('beforeObserverCalls', (transaction: Transaction) => {
    state.receiving = !transaction.local && transaction.origin === provider;
  });
  provider.document.on('afterTransaction', () => {
    state.receiving = false;
  });
}

export function isReadOnlyDocumentProvider(provider: HocuspocusProvider): boolean {
  return readOnlyProviders.has(provider);
}

export function isReceivingReadOnlyDocumentUpdate(provider: HocuspocusProvider): boolean {
  return readOnlyProviders.get(provider)?.receiving === true;
}
