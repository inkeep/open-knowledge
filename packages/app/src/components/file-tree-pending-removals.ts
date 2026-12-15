import { registerBrainScopeReset } from '@/lib/brain-scope';
import { type HeldTreeRow, heldTreeRows } from './file-tree-held-rows';
import { applyDeleteToDocuments, type FileTreeTarget } from './file-tree-operations';
import type { FileEntry } from './file-tree-utils';

export interface PendingTreeRemoval {
  readonly kind: FileTreeTarget['kind'];
  readonly path: string;
}

interface TrashInFlight {
  readonly removals: readonly PendingTreeRemoval[];
  readonly settled: Promise<readonly PendingTreeRemoval[]>;
}

const removals = heldTreeRows<PendingTreeRemoval>();
const trashesInFlight = new Set<TrashInFlight>();

registerBrainScopeReset(() => {
  trashesInFlight.clear();
});

export function holdPendingTreeRemoval(
  removal: PendingTreeRemoval,
): Pick<HeldTreeRow<PendingTreeRemoval>, 'release'> {
  return removals.hold(removal);
}

export function usePendingTreeRemovals(): readonly PendingTreeRemoval[] {
  return removals.useRows();
}

export function withoutPendingTreeRemovals(
  entries: readonly FileEntry[],
  pending: readonly PendingTreeRemoval[],
): readonly FileEntry[] {
  if (pending.length === 0) return entries;
  const pathsOf = (kind: PendingTreeRemoval['kind']) =>
    pending.filter((removal) => removal.kind === kind).map((removal) => removal.path);
  let shown = applyDeleteToDocuments([...entries], pathsOf('file'), undefined, pathsOf('asset'));
  for (const folderPath of pathsOf('folder')) shown = applyDeleteToDocuments(shown, [], folderPath);
  return shown;
}

export function removalCovers(outer: PendingTreeRemoval, inner: PendingTreeRemoval): boolean {
  const outerIsFolder = outer.kind === 'folder';
  return (
    (outerIsFolder === (inner.kind === 'folder') && outer.path === inner.path) ||
    (outerIsFolder && inner.path.startsWith(`${outer.path}/`))
  );
}

export function trackTrash(
  removed: readonly PendingTreeRemoval[],
  settled: Promise<readonly PendingTreeRemoval[]>,
): void {
  const entry: TrashInFlight = { removals: removed, settled };
  trashesInFlight.add(entry);
  void settled.then(() => {
    trashesInFlight.delete(entry);
  });
}

export function trashesTouching(
  places: readonly PendingTreeRemoval[],
): Promise<readonly PendingTreeRemoval[]> | null {
  const earlier = [...trashesInFlight].filter(({ removals: removed }) =>
    removed.some((removal) =>
      places.some((place) => removalCovers(removal, place) || removalCovers(place, removal)),
    ),
  );
  if (earlier.length === 0) return null;
  return Promise.all(earlier.map(({ settled }) => settled)).then((all) => all.flat());
}
