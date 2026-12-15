import type { Hocuspocus } from '@hocuspocus/server';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';

export type ReleaseHeldEdits = (documentName: DocumentPath) => void;

export type SettleReceivedEdits = (documentName: DocumentPath) => Promise<void>;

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
