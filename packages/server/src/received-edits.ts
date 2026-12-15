import type { Hocuspocus } from '@hocuspocus/server';
import type { DocName } from './storage/providers.ts';

export type ReleaseHeldEdits = (documentName: DocName) => void;

export type SettleReceivedEdits = (documentName: DocName) => Promise<void>;

export function settleReceivedEditsOf(
  hocuspocus: Pick<Hocuspocus, 'documents'>,
  releaseHeldEdits: ReleaseHeldEdits | undefined,
): SettleReceivedEdits {
  return async (documentName) => {
    releaseHeldEdits?.(documentName);
    const document = hocuspocus.documents.get(documentName);
    if (document === undefined) return;
    await Promise.all(
      document.getConnections().map((connection) => connection.waitForPendingMessages()),
    );
  };
}
