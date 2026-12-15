import { getLogger } from '@inkeep/openknowledge-server/storage-runtime';
import type { WritesListener } from '../db/contract.ts';

const log = getLogger('sqlite-storage:link-table-writes');

export interface LinkTableWrites {
  readonly committed: WritesListener;
  readonly onCommitted: (listener: () => void) => () => void;
}

export function observeLinkTableWrites(): LinkTableWrites {
  const listeners = new Set<() => void>();
  return {
    committed(written) {
      if (!written.has('link-index')) return;
      for (const listener of listeners)
        try {
          listener();
        } catch (error) {
          log.warn({ err: error }, 'a link table write listener failed');
        }
    },
    onCommitted(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
