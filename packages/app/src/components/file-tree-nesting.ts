import { markdownTreeExtension } from './file-tree-path-helpers';

export type NestedFileParents = ReadonlyMap<string, string>;

export const NO_NESTED_PARENTS: NestedFileParents = new Map();

export interface NestedFileView {
  readonly parents: NestedFileParents;
  readonly children: ReadonlyMap<string, readonly string[]>;
  readonly visiblePaths: readonly string[];
  readonly hiddenPaths: readonly string[];
}

function splitTreePath(path: string): { readonly folder: string; readonly leaf: string } {
  const slash = path.lastIndexOf('/');
  return { folder: path.slice(0, slash + 1), leaf: path.slice(slash + 1) };
}

function nameWithoutFinalExtension(leaf: string): string {
  const dot = leaf.lastIndexOf('.');
  return dot > 0 ? leaf.slice(0, dot) : leaf;
}

export function nestedFileParents(treePaths: readonly string[]): NestedFileParents {
  const files = treePaths.filter((path) => !path.endsWith('/'));
  const pagesByName = new Map<string, string[]>();
  for (const path of files) {
    const { folder, leaf } = splitTreePath(path);
    const extension = markdownTreeExtension(leaf);
    if (extension === null) continue;
    const key = `${folder}${leaf.slice(0, -extension.length)}`;
    const pages = pagesByName.get(key);
    if (pages === undefined) pagesByName.set(key, [path]);
    else pages.push(path);
  }
  const parents = new Map<string, string>();
  for (const path of files) {
    const { folder, leaf } = splitTreePath(path);
    if (markdownTreeExtension(leaf) !== null) continue;
    const pages = pagesByName.get(`${folder}${nameWithoutFinalExtension(leaf)}`);
    if (pages?.length === 1 && pages[0] !== undefined) parents.set(path, pages[0]);
  }
  return parents;
}

export function nestedFileView(
  treePaths: readonly string[],
  expandedPages: ReadonlySet<string>,
  parents: NestedFileParents = nestedFileParents(treePaths),
): NestedFileView {
  const children = new Map<string, string[]>();
  for (const [child, page] of parents) {
    const held = children.get(page);
    if (held === undefined) children.set(page, [child]);
    else held.push(child);
  }
  const visiblePaths: string[] = [];
  const hiddenPaths: string[] = [];
  for (const path of treePaths) {
    const page = parents.get(path);
    if (page === undefined || expandedPages.has(page)) visiblePaths.push(path);
    else hiddenPaths.push(path);
  }
  return { parents, children, visiblePaths, hiddenPaths };
}

export type NestedRowState =
  | {
      readonly kind: 'page';
      readonly expanded: boolean;
      readonly posInSet: number;
      readonly setSize: number;
    }
  | {
      readonly kind: 'nested';
      readonly page: string;
      readonly level: number;
      readonly posInSet: number;
      readonly setSize: number;
    }
  | { readonly kind: 'sibling'; readonly posInSet: number; readonly setSize: number };

function treeLevel(path: string): number {
  return (path.endsWith('/') ? path.slice(0, -1) : path).split('/').length;
}

function folderOf(path: string): string {
  return splitTreePath(path.endsWith('/') ? path.slice(0, -1) : path).folder;
}

export function nestedRowStates(
  view: NestedFileView,
  expandedPages: ReadonlySet<string>,
  compare: (left: string, right: string) => number,
): ReadonlyMap<string, NestedRowState> {
  const states = new Map<string, NestedRowState>();
  const foldersWithPages = new Set([...view.children.keys()].map(folderOf));
  const rowsByFolder = new Map<string, string[]>();
  for (const path of view.visiblePaths) {
    if (view.parents.has(path)) continue;
    const folder = folderOf(path);
    if (!foldersWithPages.has(folder)) continue;
    const rows = rowsByFolder.get(folder);
    if (rows === undefined) rowsByFolder.set(folder, [path]);
    else rows.push(path);
  }
  for (const rows of rowsByFolder.values()) {
    rows.sort(compare);
    rows.forEach((path, index) => {
      const position = { posInSet: index + 1, setSize: rows.length };
      states.set(
        path,
        view.children.has(path)
          ? { kind: 'page', expanded: expandedPages.has(path), ...position }
          : { kind: 'sibling', ...position },
      );
    });
  }
  for (const [page, held] of view.children) {
    if (!expandedPages.has(page)) continue;
    const ordered = [...held].sort(compare);
    ordered.forEach((path, index) => {
      states.set(path, {
        kind: 'nested',
        page,
        level: treeLevel(path) + 1,
        posInSet: index + 1,
        setSize: ordered.length,
      });
    });
  }
  return states;
}

export const NO_NESTED_ROWS: ReadonlyMap<string, NestedRowState> = new Map();

export function nestedRowStatesSignature(states: ReadonlyMap<string, NestedRowState>): string {
  return JSON.stringify([...states]);
}

export function withHiddenTailsOnTheirPage(
  tails: ReadonlyMap<string, string>,
  parents: NestedFileParents,
  expandedPages: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const shown = new Map(tails);
  for (const [path, directory] of tails) {
    const page = parents.get(path);
    if (page !== undefined && !expandedPages.has(page)) shown.set(page, directory);
  }
  return shown;
}

export function withNestPageExpanded(
  expandedPages: ReadonlySet<string>,
  pagePath: string,
  expanded: boolean,
): ReadonlySet<string> {
  if (expandedPages.has(pagePath) === expanded) return expandedPages;
  const next = new Set(expandedPages);
  if (expanded) next.add(pagePath);
  else next.delete(pagePath);
  return next;
}

export function withNestPagesExpanded(
  expandedPages: ReadonlySet<string>,
  pagePaths: readonly string[],
): ReadonlySet<string> {
  let next = expandedPages;
  for (const pagePath of pagePaths) next = withNestPageExpanded(next, pagePath, true);
  return next;
}

export function pinnedNestPagesFor(
  parents: NestedFileParents,
  treePaths: Iterable<string>,
): readonly string[] {
  const pages = new Set<string>();
  for (const path of treePaths) {
    const page = parents.get(path);
    if (page !== undefined) pages.add(page);
  }
  return [...pages].sort();
}
