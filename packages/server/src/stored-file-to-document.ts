import { decodeWholeFileUtf8 } from '@inkeep/openknowledge-core/asset-type';
import { documentSourceBytes } from '@inkeep/openknowledge-core/cloud-constants';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  isDocumentName,
  NAME_ONLY_SCOPE,
  routeAndAdmit,
  routedBytes,
} from '@inkeep/openknowledge-core/route-admit';
import type { BrainActionAuthority } from './brain-action-authority.ts';
import { skillFolderFiles } from './brain-create-route.ts';
import type { DocId } from './storage/doc-id.ts';
import type {
  AssetDocumentSwapRefusal,
  AssetDocumentSwapRequest,
  AssetDocumentSwapResult,
  AssetStore,
  DocMutationAttribution,
  DocRegistry,
  FolderAssetNode,
  FolderNode,
} from './storage/providers.ts';
import { storedObjectBytes } from './storage/stored-object-bytes.ts';

export interface StoredFileToDocumentRequest {
  readonly authority?: BrainActionAuthority;
  readonly path: DocumentPath;
  readonly heldText?: string;
  readonly restores?: DocId;
  readonly attribution: DocMutationAttribution;
}

type StoredFileToDocumentRefusal =
  | AssetDocumentSwapRefusal
  | 'not-utf8'
  | 'too-large'
  | 'ineligible';

export type StoredFileToDocumentResult =
  | Extract<AssetDocumentSwapResult, { readonly ok: true }>
  | { readonly ok: false; readonly reason: StoredFileToDocumentRefusal };

export interface StoredFileToDocumentDeps {
  readonly registry: Pick<DocRegistry, 'folderGraph' | 'resolvePath' | 'pathForId'>;
  readonly assetStore: Pick<AssetStore, 'get'>;
  readonly swap: (request: AssetDocumentSwapRequest) => Promise<AssetDocumentSwapResult>;
}

interface StoredFile {
  readonly path: string;
  readonly byteLength: number;
  readonly etag: string;
  readonly storedLeaf: string;
  readonly executable: boolean;
}

function storedFileAt(graph: readonly FolderNode[], path: string): StoredFile | undefined {
  const slash = path.lastIndexOf('/');
  const folder = graph.find((node) => node.path === (slash < 0 ? '' : path.slice(0, slash)));
  const file: FolderAssetNode | undefined = folder?.assets?.find((asset) => asset.path === path);
  if (file === undefined || file.state !== undefined) return undefined;
  const { byteLength, etag, storedLeaf, executable } = file;
  return etag === undefined || storedLeaf === undefined
    ? undefined
    : { path, byteLength, etag, storedLeaf, executable: executable === true };
}

export async function swapStoredFileForDocument(
  deps: StoredFileToDocumentDeps,
  request: StoredFileToDocumentRequest,
): Promise<StoredFileToDocumentResult> {
  const file = storedFileAt(deps.registry.folderGraph(), request.path);
  if (file === undefined) return { ok: false, reason: 'not-found' };
  if (!isDocumentName(file.path)) return { ok: false, reason: 'ineligible' };
  if (file.executable && skillFolderFiles(deps.registry)(file.path))
    return { ok: false, reason: 'ineligible' };
  if (request.heldText === undefined && file.byteLength > DOCUMENT_OPEN_BYTE_LIMIT)
    return { ok: false, reason: 'too-large' };
  const bytes =
    request.heldText === undefined
      ? await storedObjectBytes(deps.assetStore, file.storedLeaf)
      : new TextEncoder().encode(request.heldText);
  const text = request.heldText ?? decodeWholeFileUtf8(bytes);
  if (text === undefined) return { ok: false, reason: 'not-utf8' };
  if (documentSourceBytes(text) > DOCUMENT_OPEN_BYTE_LIMIT)
    return { ok: false, reason: 'too-large' };
  const verdict = routeAndAdmit(routedBytes(file.path, bytes), {
    ...NAME_ONLY_SCOPE,
    isSkillFolderFile: skillFolderFiles(deps.registry),
  });
  if (verdict.route !== 'page') return { ok: false, reason: 'ineligible' };
  return deps.swap({
    path: file.path,
    expectedEtag: file.etag,
    text,
    attribution: request.attribution,
    ...(request.restores === undefined ? {} : { restores: request.restores }),
    ...(request.authority === undefined ? {} : { authority: request.authority }),
  });
}
