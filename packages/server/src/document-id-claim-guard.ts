import { refuseExpectedPage } from './expected-page-refusal.ts';
import {
  incrementAuthDocDeleted,
  incrementAuthDocLineageMismatch,
  incrementAuthRenameRedirect,
} from './metrics.ts';
import type { Room } from './room-name.ts';
import { parseDocId } from './storage/doc-id.ts';
import type { DocRegistry } from './storage/providers.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';

export function runDocumentIdClaimGuard(
  room: Room,
  claimedDocumentId: string | undefined,
  registry: Pick<DocRegistry, 'pathForId' | 'idForPath'>,
): void {
  if (!claimedDocumentId || room.kind === 'system') return;
  const claimedId = parseDocId(claimedDocumentId);
  const currentName = registry.pathForId(claimedId);
  if (currentName === room.name) return;
  const heldId = room.kind === 'document' ? registry.idForPath(room.name) : undefined;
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
