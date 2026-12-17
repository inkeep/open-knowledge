import type { OkEditorActiveTargetSnapshot } from '@inkeep/openknowledge-core/desktop-bridge';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import type { DocumentIndex } from '@/editor/document-index';

export function activeTargetSnapshot(
  target: ResolvedNavigationTarget | null,
  index: DocumentIndex,
): OkEditorActiveTargetSnapshot {
  switch (target?.kind) {
    case 'doc': {
      const path = index.listedPath(target.documentPath);
      return path === undefined ? { kind: null } : { kind: 'doc', identifier: path };
    }
    case 'folder':
      return { kind: 'folder', identifier: target.folderPath };
    case 'asset':
      return { kind: 'asset', identifier: target.assetPath };
    default:
      return { kind: null };
  }
}

export function sameActiveTargetSnapshot(
  a: OkEditorActiveTargetSnapshot,
  b: OkEditorActiveTargetSnapshot,
): boolean {
  if (a.kind === null || b.kind === null) return a.kind === b.kind;
  return a.kind === b.kind && a.identifier === b.identifier;
}
