import type {
  KnownUploadedAsset,
  KnownUploadedDocument,
} from '@inkeep/openknowledge-core/schemas/api';

export function uploadedAsset(
  fields: Pick<KnownUploadedAsset, 'id' | 'path'> & Partial<KnownUploadedAsset>,
): KnownUploadedAsset {
  return {
    kind: 'asset',
    brainId: 'brain-1',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    size: 33,
    contentType: 'image/png',
    assetClass: 'png',
    mediaKind: 'image',
    sha256: 'a'.repeat(64),
    etag: '"sha256-current"',
    executable: false,
    status: 'complete',
    assetReason: null,
    ...fields,
  };
}

export function uploadedDocument(
  fields: Pick<KnownUploadedDocument, 'id' | 'path'> & Partial<KnownUploadedDocument>,
): KnownUploadedDocument {
  return {
    kind: 'document',
    brainId: 'brain-1',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    title: fields.path,
    documentType: 'markdown',
    size: 24,
    version: '1.1',
    executable: false,
    ...fields,
  };
}
