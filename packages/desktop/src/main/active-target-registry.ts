import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import type { EditorActiveTargetSnapshot } from '../shared/ipc-channels.ts';
import { WindowSnapshotRegistry } from './window-snapshot-registry.ts';

export function createEmptyActiveTarget(): EditorActiveTargetSnapshot {
  return { kind: null };
}

export class EditorActiveTargetRegistry extends WindowSnapshotRegistry<EditorActiveTargetSnapshot> {
  constructor() {
    super(createEmptyActiveTarget);
  }
}

export function documentPathFromActiveTarget(
  target: EditorActiveTargetSnapshot,
): DocumentPath | null {
  if (target.kind !== 'doc') return null;
  const path = DocumentPathSchema.safeParse(target.identifier);
  return path.success ? path.data : null;
}
