import {
  type AssetRecord,
  type AssetSettlement,
  type ListedUpload,
  type PathFold,
  pathFold,
  sha256Bytes,
} from './asset-model.ts';

interface ListedDocument {
  readonly docName: string;
  readonly relPath: string;
}

export interface StoredFileHandoff {
  readonly settlement: AssetSettlement;
  readonly docName: string;
  readonly relPath: string;
}

export interface HandoffListing {
  readonly assets: readonly AssetRecord[];
  readonly uploads: readonly ListedUpload[];
  readonly documents: readonly ListedDocument[];
}

export function storedFilesReplacedByDocuments(
  settlements: readonly AssetSettlement[],
  uploadFolds: ReadonlySet<PathFold>,
  listing: HandoffListing,
): StoredFileHandoff[] {
  const listedIds = new Set(listing.assets.map((record) => record.assetId));
  const occupied = new Set<PathFold>([
    ...uploadFolds,
    ...listing.assets.map((record) => pathFold(record.path)),
    ...listing.uploads.map((upload) => pathFold(upload.path)),
  ]);
  const byPath = new Map(listing.documents.map((document) => [document.relPath, document]));
  const handoffs: StoredFileHandoff[] = [];
  for (const settlement of settlements) {
    if (settlement.cloudPath !== undefined || settlement.cloudSpellingUnknown === true) continue;
    if (listedIds.has(settlement.assetId) || occupied.has(settlement.relPathFold)) continue;
    const document = byPath.get(settlement.relPath);
    if (document === undefined) continue;
    handoffs.push({ settlement, docName: document.docName, relPath: document.relPath });
  }
  return handoffs;
}

export type HandoffBase =
  | { readonly kind: 'same' }
  | { readonly kind: 'base'; readonly text: string }
  | { readonly kind: 'unknown' };

const encoder = new TextEncoder();

export async function handoffBase(
  settledSha256: string,
  local: { readonly text: string; readonly bytes: Uint8Array },
  cloud: string,
  history: AsyncIterable<string>,
): Promise<HandoffBase> {
  if (local.text === cloud) return { kind: 'same' };
  if (sha256Bytes(local.bytes) === settledSha256) return { kind: 'base', text: local.text };
  if (sha256Bytes(encoder.encode(cloud)) === settledSha256) return { kind: 'base', text: cloud };
  for await (const text of history) {
    if (sha256Bytes(encoder.encode(text)) === settledSha256) return { kind: 'base', text };
  }
  return { kind: 'unknown' };
}
