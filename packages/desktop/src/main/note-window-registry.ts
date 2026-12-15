import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type BrainIdentity, type BrainKey, brainKey } from '@inkeep/openknowledge-core/names';
import type { AppWindowId } from './app-windows/registry.ts';

export type { NoteWindowEntryPoint } from '@inkeep/openknowledge-core/desktop-bridge';

export interface NoteWindowEntry<W> {
  readonly id: AppWindowId;
  readonly window: W;
  readonly brain: BrainIdentity;
  readonly path: DocumentPath;
}

export interface NoteWindowTable<W> {
  add(entry: NoteWindowEntry<W>): void;
  remove(id: AppWindowId): void;
  get(id: AppWindowId): NoteWindowEntry<W> | undefined;
  showDoc(id: AppWindowId, path: DocumentPath): boolean;
  touch(id: AppWindowId): void;
  findForDoc(brain: BrainIdentity, path: DocumentPath): NoteWindowEntry<W> | undefined;
  ofBrain(brain: BrainIdentity): readonly NoteWindowEntry<W>[];
  all(): readonly NoteWindowEntry<W>[];
}

interface TableRow<W> {
  entry: NoteWindowEntry<W>;
  readonly key: BrainKey;
  touched: number;
}

export function createNoteWindowTable<W>(): NoteWindowTable<W> {
  const rows = new Map<AppWindowId, TableRow<W>>();
  let touches = 0;
  const byTouch = (): readonly TableRow<W>[] =>
    [...rows.values()].sort((a, b) => a.touched - b.touched);

  return {
    add(entry) {
      touches += 1;
      rows.set(entry.id, { entry, key: brainKey(entry.brain), touched: touches });
    },
    remove(id) {
      rows.delete(id);
    },
    get: (id) => rows.get(id)?.entry,
    showDoc(id, path) {
      const row = rows.get(id);
      if (row === undefined) return false;
      row.entry = { ...row.entry, path };
      return true;
    },
    touch(id) {
      const row = rows.get(id);
      if (row === undefined) return;
      touches += 1;
      row.touched = touches;
    },
    findForDoc(brain, path) {
      const key = brainKey(brain);
      return byTouch()
        .filter((row) => row.key === key && row.entry.path === path)
        .at(-1)?.entry;
    },
    ofBrain(brain) {
      const key = brainKey(brain);
      return byTouch()
        .filter((row) => row.key === key)
        .map((row) => row.entry);
    },
    all: () => byTouch().map((row) => row.entry),
  };
}
