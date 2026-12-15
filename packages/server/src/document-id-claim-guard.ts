import { isSystemDoc } from './cc1-broadcast.ts';
import { refuseExpectedPage } from './expected-page-refusal.ts';
import {
  incrementAuthDocDeleted,
  incrementAuthDocLineageMismatch,
  incrementAuthRenameRedirect,
} from './metrics.ts';
import { parseDocId } from './storage/doc-id.ts';
import type { DocRegistry } from './storage/providers.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';

export function runDocumentIdClaimGuard(
  documentName: string,
  claimedDocumentId: string | undefined,
  registry: Pick<DocRegistry, 'nameForId' | 'idForName'>,
): void {
  if (!claimedDocumentId || isSystemDoc(documentName)) return;
  const claimedId = parseDocId(claimedDocumentId);
  const currentName = registry.nameForId(claimedId);
  if (currentName === documentName) return;
  const heldId = registry.idForName(documentName);
  if (heldId !== undefined && heldId !== claimedId) {
    incrementAuthDocLineageMismatch();
    setActiveSpanAttributes({ 'auth.reason': 'doc-lineage-mismatch' });
    refuseExpectedPage('doc-lineage-mismatch');
  }
  if (currentName === undefined) {
    incrementAuthDocDeleted();
    setActiveSpanAttributes({ 'auth.reason': 'doc-deleted' });
    refuseExpectedPage('doc-deleted');
  }
  incrementAuthRenameRedirect();
  setActiveSpanAttributes({ 'auth.reason': 'rename-redirect' });
  refuseExpectedPage('rename-redirect', currentName);
}
