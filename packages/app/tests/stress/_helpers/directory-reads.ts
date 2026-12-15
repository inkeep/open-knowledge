import type { Page } from '@playwright/test';
import { isBrainFolderListing, readBrainListing } from '../../brain-listing.test-helper';

export async function readFolderPaths(baseURL: string) {
  const paths = new Map<string, string>();
  const { items } = await readBrainListing(baseURL, { kind: ['folder'] });
  for (const item of items) {
    if (item.folderId !== undefined) paths.set(item.folderId, item.path);
  }
  return folderPathResolver(paths);
}

function folderPathResolver(paths: ReadonlyMap<string, string>) {
  return (url: URL) => {
    const id = url.searchParams.get('folderId');
    return id === null ? (url.searchParams.get('folderPath') ?? '') : (paths.get(id) ?? id);
  };
}

interface DirectoryRead {
  readonly parentPath: string;
  readonly cursor: string | null;
}

export function recordDirectoryReads(page: Page) {
  let folderPath = folderPathResolver(new Map());
  const reads: DirectoryRead[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (!isBrainFolderListing(url)) return;
    if (request.headers()['if-none-match'] !== undefined || url.searchParams.get('limit') === '1')
      return;
    reads.push({
      get parentPath() {
        return folderPath(url);
      },
      cursor: url.searchParams.get('cursor'),
    });
  });
  return {
    reads,
    async loadFolderPaths(baseURL: string) {
      folderPath = await readFolderPaths(baseURL);
    },
  };
}
