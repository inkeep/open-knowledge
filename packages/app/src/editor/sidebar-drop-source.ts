import { type Extension, StateEffect, StateField } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { getSchema, type JSONContent } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import type * as Y from 'yjs';
import { hasSidebarDragType, parseThisWindowSidebarDragPayload } from '@/lib/sidebar-drag';
import {
  type ExistingPathReference,
  existingPathInsertContent,
} from './image-upload/existing-path-content';
import { SIDEBAR_DROP_INSERT_ATTRIBUTE, sidebarDropReference } from './sidebar-drop';
import { runAsOwnUndoStep } from './undo-isolation';
import { getSharedMarkdownManager } from './utils/md-singleton';

let insertSchema: Schema | null = null;

const setSlideDeck = StateEffect.define<boolean>();

const dropTargetsSlideDeck = StateField.define<boolean>({
  create: () => false,
  update: (slideDeck, transaction) =>
    transaction.effects.reduce(
      (value, effect) => (effect.is(setSlideDeck) ? effect.value : value),
      slideDeck,
    ),
});

export function applySidebarDropSlideDeck(view: EditorView, slideDeck: boolean): void {
  if (view.state.field(dropTargetsSlideDeck) === slideDeck) return;
  view.dispatch({ effects: setSlideDeck.of(slideDeck) });
}

export function createSidebarDropSourceExtension({
  documentPath,
  undoManager,
  slideDeck,
}: {
  documentPath: string;
  undoManager: Y.UndoManager;
  slideDeck: boolean;
}): Extension {
  return [
    dropTargetsSlideDeck.init(() => slideDeck),
    EditorView.contentAttributes.of({ [SIDEBAR_DROP_INSERT_ATTRIBUTE]: '' }),
    EditorView.domEventHandlers({
      dragover(event) {
        if (!event.dataTransfer || !hasSidebarDragType(event.dataTransfer)) return false;
        event.dataTransfer.dropEffect = 'copy';
        return true;
      },
      drop(event, view) {
        if (!hasSidebarDragType(event.dataTransfer)) return false;
        const payload = parseThisWindowSidebarDragPayload(event.dataTransfer);
        const reference = payload ? sidebarDropReference(payload) : null;
        if (!reference) return true;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
        const placement = placeSidebarDropText(
          view.state.doc.toString(),
          pos,
          sidebarDropSourceText(reference, documentPath, {
            slideDeck: view.state.field(dropTargetsSlideDeck),
          }),
        );
        runAsOwnUndoStep(undoManager, () =>
          view.dispatch({
            changes: { from: placement.from, insert: placement.insert },
            selection: placement.selection,
            userEvent: 'input.drop',
          }),
        );
        view.focus();
        return true;
      },
    }),
  ];
}

export function sidebarDropSourceText(
  reference: ExistingPathReference,
  fromDocumentPath: string,
  { slideDeck = false }: { slideDeck?: boolean } = {},
): string {
  const content = existingPathInsertContent(reference, fromDocumentPath, { slideDeck });
  const block: JSONContent = isInlineContent(content)
    ? { type: 'paragraph', content: [content] }
    : content;
  return getSharedMarkdownManager()
    .serialize({ type: 'doc', content: [block] })
    .replace(/\n+$/, '');
}

function isInlineContent(content: JSONContent): boolean {
  insertSchema ??= getSchema(sharedExtensions);
  return insertSchema.nodeFromJSON(content).isInline;
}

export interface SidebarDropTextPlacement {
  readonly from: number;
  readonly insert: string;
  readonly selection: { readonly anchor: number; readonly head: number };
}

interface WhitespaceRun {
  readonly newlines: number;
  readonly reachesDocumentEdge: boolean;
}

const BLANK_LINE = /^[ \t]*$/;

export function placeSidebarDropText(
  docText: string,
  pos: number,
  text: string,
): SidebarDropTextPlacement {
  const lineStart = pos === 0 ? 0 : docText.lastIndexOf('\n', pos - 1) + 1;
  const nextBreak = docText.indexOf('\n', pos);
  const lineEnd = nextBreak === -1 ? docText.length : nextBreak;
  if (!BLANK_LINE.test(docText.slice(lineStart, lineEnd))) {
    return { from: pos, insert: text, selection: { anchor: pos, head: pos + text.length } };
  }
  const lead = '\n'.repeat(breaksBefore(whitespaceRun(docText, pos, -1), pos > lineStart));
  const trail = '\n'.repeat(breaksAfter(whitespaceRun(docText, pos, 1), pos < lineEnd));
  const anchor = pos + lead.length;
  return {
    from: pos,
    insert: `${lead}${text}${trail}`,
    selection: { anchor, head: anchor + text.length },
  };
}

function breaksBefore(run: WhitespaceRun, sharesLineWithSpace: boolean): number {
  const lineBreak = sharesLineWithSpace ? 1 : 0;
  return run.reachesDocumentEdge ? lineBreak : Math.max(lineBreak, 2 - run.newlines);
}

function breaksAfter(run: WhitespaceRun, sharesLineWithSpace: boolean): number {
  const lineBreak = sharesLineWithSpace || run.newlines === 0 ? 1 : 0;
  return run.reachesDocumentEdge ? lineBreak : Math.max(lineBreak, 2 - run.newlines);
}

function whitespaceRun(docText: string, pos: number, direction: 1 | -1): WhitespaceRun {
  let newlines = 0;
  for (let index = direction === 1 ? pos : pos - 1; index >= 0 && index < docText.length; ) {
    const char = docText[index];
    if (char === '\n') newlines += 1;
    else if (char !== ' ' && char !== '\t') return { newlines, reachesDocumentEdge: false };
    index += direction;
  }
  return { newlines, reachesDocumentEdge: true };
}
