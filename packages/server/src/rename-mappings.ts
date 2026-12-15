export interface RenamedAssetMapping {
  fromPath: string;
  toPath: string;
}

export interface RenamedFolderMapping {
  fromFolder: string;
  toFolder: string;
}

export interface ManagedRenameRewrittenDoc {
  docName: string;
  rewrites: number;
}
