import { type HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import { isClientPersistenceOrigin } from './client-persistence';

export function reconcileCacheLoadsThroughSync(provider: HocuspocusProvider): void {
  const document = provider.document;
  const sendUpdate = provider.boundDocumentUpdateHandler;
  document.off('update', sendUpdate);
  provider.boundDocumentUpdateHandler = (update, origin) => {
    if (!isClientPersistenceOrigin(origin)) {
      sendUpdate(update, origin);
      return;
    }
    if (
      provider.isAttached &&
      provider.configuration.websocketProvider.status === WebSocketStatus.Connected
    ) {
      provider.forceSync();
    }
  };
  document.on('update', provider.boundDocumentUpdateHandler);
}
