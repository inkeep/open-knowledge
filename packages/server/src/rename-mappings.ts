import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
export interface RenamedAssetMapping {
  fromPath: string;
  toPath: string;
}

export interface RenamedFolderMapping {
  fromFolder: string;
  toFolder: string;
}

export interface ManagedRenameRewrittenDoc {
  documentPath: DocumentPath;
  rewrites: number;
}
