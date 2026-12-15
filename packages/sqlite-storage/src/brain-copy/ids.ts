import {
  parseResourceId,
  prefixedResourceIdOfLegacyId,
  RESOURCE_ID_PREFIXES,
} from '@inkeep/openknowledge-core/resource-ids';

export type BrainCopyIdKind =
  | 'brain'
  | 'document'
  | 'folder'
  | 'asset'
  | 'assetVersion'
  | 'symlink'
  | 'commentThread'
  | 'commentMessage'
  | 'catalogEvent'
  | 'historyCapture'
  | 'upload'
  | 'brainOperation';

export const BRAIN_COPY_REFUSAL_CODES = [
  'not-initialized',
  'source-schema-older',
  'source-schema-newer',
  'import-in-progress',
  'migration-pending',
  'unmappable-id',
  'unmapped-id-reference',
  'archive-gap',
  'archive-unreadable',
  'unclassified-table',
  'table-unreadable',
  'orphaned-folder',
  'storage-unavailable',
  'source-changed',
  'unknown-thread-mark',
  'undecodable-update',
  'asset-unreadable',
  'destination-not-empty',
  'destination-mismatch',
  'destination-holds-other-attempt',
  'read-only-violation',
  'source-too-large',
  'not-a-copy',
  'destination-sealed',
  'source-mismatch',
  'cleanup-pending',
  'held-by-another-copy',
  'not-held',
  'workspace-not-prefixed',
  'invalid-start-record',
  'switchover-not-recorded',
  'switchover-recorded-differently',
  'switched-over',
  'switchover-unfinished',
  'placement-unclear',
  'site-still-served',
  'site-unreadable',
  'not-this-brain',
  'held',
  'switchover-recorded',
  'copy-ledger',
  'erasure-recorded',
] as const;

export type BrainCopyRefusalCode = (typeof BRAIN_COPY_REFUSAL_CODES)[number];

export class BrainCopyRefusedError extends Error {
  readonly code: BrainCopyRefusalCode;
  readonly details: Readonly<Record<string, string>>;

  constructor(
    code: BrainCopyRefusalCode,
    message: string,
    details: Readonly<Record<string, string>> = {},
  ) {
    super(message);
    this.name = 'BrainCopyRefusedError';
    this.code = code;
    this.details = details;
  }
}

export function copiedIdFor(kind: BrainCopyIdKind, sourceId: string): string {
  const parsed = parseResourceId(sourceId);
  if (parsed?.form === 'prefixed' && parsed.kind === kind) return sourceId;
  const copied = prefixedResourceIdOfLegacyId(kind, sourceId);
  if (copied !== undefined) return copied;
  throw new BrainCopyRefusedError(
    'unmappable-id',
    `${JSON.stringify(sourceId)} is not a ${kind} id this copy can carry: it is neither a UUID nor a ${RESOURCE_ID_PREFIXES[kind]} id`,
    { kind, id: sourceId },
  );
}

export function copiedBrainId(sourceBrainId: string): string {
  const copied =
    parseResourceId(sourceBrainId)?.form === 'legacy'
      ? prefixedResourceIdOfLegacyId('brain', sourceBrainId)
      : undefined;
  if (copied === undefined)
    throw new BrainCopyRefusedError(
      'unmappable-id',
      `${JSON.stringify(sourceBrainId)} is not a UUID brain id, so there is no prefixed brain to copy it into`,
      { kind: 'brain', id: sourceBrainId },
    );
  return copied;
}

export function derivedCopyDestination(sourceBrainId: string): string | null {
  return parseResourceId(sourceBrainId)?.form === 'legacy' ? copiedBrainId(sourceBrainId) : null;
}

function isPrefixedBrainId(id: string): boolean {
  const parsed = parseResourceId(id);
  return parsed?.form === 'prefixed' && parsed.kind === 'brain';
}

export function requireCopyDestination(sourceBrainId: string, destinationBrainId: string): void {
  if (parseResourceId(sourceBrainId)?.form === 'legacy') {
    const twin = copiedBrainId(sourceBrainId);
    if (destinationBrainId === twin) return;
    throw new BrainCopyRefusedError(
      'destination-mismatch',
      `Brain ${sourceBrainId} has a UUID id, so it is copied into ${twin}, the same 128 bits in the prefixed form, not into ${destinationBrainId}`,
      { kind: 'brain', id: destinationBrainId },
    );
  }
  if (!isPrefixedBrainId(sourceBrainId))
    throw new BrainCopyRefusedError(
      'unmappable-id',
      `${JSON.stringify(sourceBrainId)} is neither a UUID nor a prefixed brain id, so this copy cannot carry it`,
      { kind: 'brain', id: sourceBrainId },
    );
  if (!isPrefixedBrainId(destinationBrainId) || destinationBrainId === sourceBrainId)
    throw new BrainCopyRefusedError(
      'destination-mismatch',
      `Brain ${sourceBrainId} already has a prefixed id, so it is copied into a newly minted prefixed brain id, not into ${JSON.stringify(destinationBrainId)}`,
      { kind: 'brain', id: destinationBrainId },
    );
}
