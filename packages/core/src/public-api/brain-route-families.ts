export const BRAIN_PUBLIC_API_FAMILY_SEGMENTS = {
  bootstrap: 'bootstrap',
  usage: 'usage',
  server: 'server',
  settings: 'settings',
  comments: 'comments',
  documents: 'documents',
  assetLinks: 'asset-links',
  files: 'files',
  folders: 'folders',
  symlinks: 'symlinks',
  search: 'search',
  skills: 'skills',
  links: 'links',
  tags: 'tags',
  assets: 'assets',
  trash: 'trash',
  uploads: 'uploads',
  folderSync: 'folder-sync',
} as const;

export type BrainPublicApiFamily = keyof typeof BRAIN_PUBLIC_API_FAMILY_SEGMENTS;
