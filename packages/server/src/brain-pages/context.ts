import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { RawWriterId } from '../agent-id.ts';
import type { BrainActionAccess } from '../brain-action-authority.ts';
import type { BrainApplication } from '../brain-application.ts';
import { isSupportedDocFile } from '../doc-extensions.ts';
import type { PageOverTextSibling, PageOverTextSiblingResult } from '../document-to-stored-file.ts';
import { foldAssetName } from '../storage/asset-naming-policy.ts';
import type { AgentWriteAttribution, DocRegistry, FolderNode } from '../storage/providers.ts';

export interface PageWrite {
  readonly application: BrainApplication;
  readonly attribution: AgentWriteAttribution;
  readonly actionAccess?: BrainActionAccess;
  readonly writerKey: string;
  readonly requestId: string;
}

export function textSiblingTakeover({
  application,
  attribution,
  actionAccess,
}: Pick<PageWrite, 'application' | 'attribution' | 'actionAccess'>): (
  page: PageOverTextSibling,
) => Promise<PageOverTextSiblingResult> {
  const { placePageOverTextSibling } = application;
  if (placePageOverTextSibling === undefined)
    return async () => ({ ok: false, reason: 'not-found' });
  const caller = { attribution, ...(actionAccess === undefined ? {} : { actionAccess }) };
  return (page) => placePageOverTextSibling(page, caller);
}

export function recordPageCreator(
  application: BrainApplication,
  path: DocumentPath,
  content: string | undefined,
  suppliedWriterId: RawWriterId | undefined,
): void {
  if (suppliedWriterId === undefined || !content) return;
  const documentId = application.docRegistry.idForPath(path);
  if (documentId !== undefined)
    application.sessionManager.recordAgentCreate(documentId, suppliedWriterId);
}

export function isStoredFilePath(graph: readonly FolderNode[], path: string): boolean {
  return graph.some((folder) => folder.assets?.some((asset) => asset.path === path) === true);
}

export function assetKindNamesDocument(registry: DocRegistry, path: string): boolean {
  if (!isSupportedDocFile(path)) return false;
  const fold = foldAssetName(path);
  return !registry
    .folderGraph()
    .some((folder) => folder.assets?.some((asset) => foldAssetName(asset.path) === fold));
}
