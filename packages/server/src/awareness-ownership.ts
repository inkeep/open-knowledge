import { type Extension, isTransactionOrigin } from '@hocuspocus/server';

interface AwarenessChange {
  readonly updated: readonly number[];
}

export function createAwarenessOwnershipExtension(): Extension {
  return {
    extensionName: 'awareness-ownership',
    async afterLoadDocument({ document }) {
      document.awareness.on('update', ({ updated }: AwarenessChange, origin: unknown) => {
        if (!isTransactionOrigin(origin) || origin.source !== 'connection') return;
        // UPSTREAM(@hocuspocus/server@4.6.0): a connection owns only the clients it first added, so a client re-announced after clearing its state survives that connection's close.
        const owned = document.getClients(origin.connection);
        for (const clientId of updated) owned.add(clientId);
      });
    },
  };
}
