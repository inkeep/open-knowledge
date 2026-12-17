import {
  asTargetNamespace,
  type TargetNamespace,
} from '@inkeep/openknowledge-core/utils/target-namespace';
import { folderIndexPaths } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { pageLabelOf, pageTitleOf } from '@/lib/listed-entry';
import type { PageMeta } from './PageListContext';

export type FolderOverviewEntry =
  | { kind: 'folder'; path: string; name: string; title: string; fileName?: string }
  | {
      kind: 'file';
      path: string;
      name: string;
      title: string;
      fileName?: string;
      size: number;
      modified: string;
    };

interface FolderOverviewData {
  title: string;
  children: FolderOverviewEntry[];
}

function getFolderTitle(
  folderPath: string,
  pages: TargetNamespace<'document'>,
  pageTitles: ReadonlyMap<string, string>,
): string {
  for (const link of folderIndexPaths(folderPath)) {
    const notePath = pages.resolve(link);
    const title = notePath === undefined ? undefined : pageTitles.get(notePath);
    if (title) return title;
  }
  return folderPath.split('/').pop() ?? folderPath;
}

function resolveTitle(
  documentPathOrPath: string,
  leafName: string,
  pageTitles: ReadonlyMap<string, string>,
): string {
  const raw = pageTitles.get(documentPathOrPath);
  if (raw && raw !== documentPathOrPath && raw !== pageLabelOf(documentPathOrPath)) return raw;
  return leafName;
}

function fileNameUnlessTitleShowsIt(
  title: string,
  fileName: string,
  shownName = fileName,
): string | undefined {
  const label = title.toLocaleLowerCase();
  if (label === shownName.toLocaleLowerCase() || label === fileName.toLocaleLowerCase()) {
    return undefined;
  }
  return fileName;
}

export function buildFolderOverviewData(
  folderPath: string,
  options: {
    pages: ReadonlySet<string>;
    pageTitles: ReadonlyMap<string, string>;
    pageMeta: ReadonlyMap<string, PageMeta>;
    folderPaths: ReadonlySet<string>;
  },
): FolderOverviewData {
  const prefix = folderPath === '' ? '' : `${folderPath}/`;
  const pages = asTargetNamespace('document', options.pages);

  const folders: FolderOverviewEntry[] = [...options.folderPaths]
    .filter((path) => path.startsWith(prefix))
    .map((path) => ({ path, rel: path.slice(prefix.length) }))
    .filter((e) => e.rel.length > 0 && !e.rel.includes('/'))
    .map(({ path, rel }) => {
      const title = getFolderTitle(path, pages, options.pageTitles);
      return {
        kind: 'folder' as const,
        path,
        name: rel,
        title,
        fileName: fileNameUnlessTitleShowsIt(title, rel),
      };
    });

  const files: FolderOverviewEntry[] = [...pages]
    .filter((path) => path.startsWith(prefix))
    .map((path) => ({ path, rel: path.slice(prefix.length) }))
    .filter((e) => e.rel.length > 0 && !e.rel.includes('/'))
    .map(({ path, rel }) => {
      const meta = options.pageMeta.get(path);
      const shownName = pageTitleOf(rel);
      const title = resolveTitle(path, shownName, options.pageTitles);
      return {
        kind: 'file' as const,
        path,
        name: rel,
        title,
        fileName: fileNameUnlessTitleShowsIt(title, rel, shownName),
        size: meta?.size ?? 0,
        modified: meta?.modified ?? '',
      };
    });

  const children = [...folders, ...files].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
    return a.title.localeCompare(b.title) || a.name.localeCompare(b.name);
  });

  return {
    title: getFolderTitle(folderPath, pages, options.pageTitles),
    children,
  };
}
