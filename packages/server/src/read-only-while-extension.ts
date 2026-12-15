import type { Extension } from '@hocuspocus/server';

export function createReadOnlyWhileExtension(writable: () => boolean): Extension {
  const madeReadOnly = new WeakSet<object>();
  return {
    extensionName: 'read-only-while',
    async beforeHandleMessage({ connection }) {
      if (!writable()) {
        if (connection.readOnly) return;
        connection.readOnly = true;
        madeReadOnly.add(connection);
        return;
      }
      if (madeReadOnly.delete(connection)) connection.readOnly = false;
    },
  };
}
