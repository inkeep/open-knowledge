import type {
  RenamedAssetMapping,
  RenamedDocMapping,
} from '@inkeep/openknowledge-core/schemas/api';
import type { TreeMove } from '@/lib/content-trash';

function movedTreePath(path: string, move: TreeMove): string | null {
  if (move.from.endsWith('/')) {
    return path.startsWith(move.from) ? `${move.to}${path.slice(move.from.length)}` : null;
  }
  return path === move.from ? move.to : null;
}

export function treeMovesToConfirmedPaths(
  moves: readonly TreeMove[],
  renamed: readonly RenamedDocMapping[],
  renamedAssets: readonly RenamedAssetMapping[],
): TreeMove[] {
  const confirmed = new Map([
    ...renamed.map((entry) => [entry.fromPath, entry.toPath] as const),
    ...renamedAssets.map((entry) => [entry.fromPath, entry.toPath] as const),
  ]);
  return moves.map((move) => {
    const to = confirmed.get(move.from);
    return to === undefined || to === move.to ? move : { from: move.from, to };
  });
}

export function withPendingTreeMoves(
  paths: readonly string[],
  moves: readonly TreeMove[],
): string[] {
  if (moves.length === 0) return [...paths];
  const shown = new Set<string>();
  for (const path of paths) {
    let next = path;
    for (const move of moves) {
      const moved = movedTreePath(next, move);
      if (moved !== null) {
        next = moved;
        break;
      }
    }
    shown.add(next);
  }
  return [...shown];
}

export function foldersMovedBy(
  folderPaths: Iterable<string>,
  moves: readonly TreeMove[],
): Set<string> {
  const movedFolders = moves.filter((move) => move.to.endsWith('/'));
  return new Set(
    [...folderPaths].filter((path) => movedFolders.some((move) => path.startsWith(move.to))),
  );
}

export type FolderExpansionState = 'expanded' | 'collapsed' | 'absent';

type FolderExpansion = (folderPath: string) => FolderExpansionState;

export function expandedFoldersMovedBy(
  listedFolders: readonly string[],
  moves: readonly TreeMove[],
  expansionOf: FolderExpansion,
): Set<string> {
  const carried = new Set<string>();
  for (const folderPath of listedFolders) {
    const [destination] = withPendingTreeMoves([folderPath], moves);
    if (destination === undefined || destination === folderPath) continue;
    const atDestination = expansionOf(destination);
    const state = atDestination === 'absent' ? expansionOf(folderPath) : atDestination;
    if (state === 'expanded') carried.add(destination);
  }
  return carried;
}

function parentTreeDirectory(treePath: string): string {
  const trimmed = treePath.endsWith('/') ? treePath.slice(0, -1) : treePath;
  return trimmed.slice(0, trimmed.lastIndexOf('/') + 1);
}

export function foldersStillCarried(
  carried: ReadonlySet<string>,
  listedPaths: readonly string[],
  expansionOf: FolderExpansion,
): Set<string> {
  const listed = new Set(listedPaths);
  const kept = new Set<string>();
  for (const folderPath of [...carried].sort()) {
    const state = expansionOf(folderPath);
    if (state !== 'absent') {
      if (state === 'expanded' && !listed.has(folderPath)) kept.add(folderPath);
      continue;
    }
    const parent = parentTreeDirectory(folderPath);
    const parentOpen = parent === '' || kept.has(parent) || expansionOf(parent) === 'expanded';
    if (listed.has(folderPath) || parentOpen) kept.add(folderPath);
  }
  return kept;
}
