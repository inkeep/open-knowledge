import type { EditorState, Transaction } from '@tiptap/pm/state';
import {
  absolutePositionToRelativePosition,
  type ProsemirrorBinding,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from '@tiptap/y-tiptap';
import { type Doc, RelativePosition, type XmlFragment } from 'yjs';

export interface YSyncPositions {
  readonly doc: Doc;
  readonly type: XmlFragment;
  readonly binding: ProsemirrorBinding;
}

export function ySyncPositions(state: EditorState): YSyncPositions | null {
  const sync: Partial<YSyncPositions> | undefined = ySyncPluginKey.getState(state);
  if (sync?.doc === undefined || sync.type === undefined || sync.binding === undefined) return null;
  return { doc: sync.doc, type: sync.type, binding: sync.binding };
}

export function isYSyncTransaction(tr: Transaction): boolean {
  return tr.getMeta(ySyncPluginKey) !== undefined;
}

export function toRelativePosition(sync: YSyncPositions, pos: number): RelativePosition {
  return absolutePositionToRelativePosition(pos, sync.type, sync.binding.mapping);
}

export function toAbsolutePosition(sync: YSyncPositions, pos: RelativePosition): number | null {
  return relativePositionToAbsolutePosition(sync.doc, sync.type, pos, sync.binding.mapping);
}

export function beforeAnchoredItem(pos: RelativePosition): RelativePosition | null {
  return pos.item === null ? null : new RelativePosition(pos.type, pos.tname, pos.item, 0);
}
