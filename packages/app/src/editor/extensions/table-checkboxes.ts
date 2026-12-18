import { normalizeReferenceLabel } from '@inkeep/openknowledge-core/markdown/reference-label';
import { i18n } from '@lingui/core';
import { t } from '@lingui/core/macro';
import { Extension } from '@tiptap/core';
import type { Node as PmNode, ResolvedPos } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { OPT_OUT_ATTR } from '../clipboard/index.ts';
import { dispatchAsOwnUndoStep } from '../undo-isolation';
import { editsParagraphText } from './edits-paragraph-text';

const markerPattern = /^\[[ xX]\]$/;

function checkboxName(position: ResolvedPos): string {
  const row = position.node(-2);
  const header = position.node(-3).firstChild?.maybeChild(position.index(-2));
  const column =
    header?.type.name === 'tableHeader' && !markerPattern.test(header.textContent)
      ? header.textContent
      : '';
  const task = row.children.find(
    (item) => item.textContent && !markerPattern.test(item.textContent),
  )?.textContent;
  return column && task ? t`${column}: ${task}` : column || task || t`Checkbox`;
}

type CheckboxUpdates = Map<Node, () => void>;
const checkboxKey = new PluginKey<{ decorations: DecorationSet; revision: number }>(
  'tableCheckboxes',
);

function tableCheckboxes(doc: PmNode, updates: CheckboxUpdates): DecorationSet {
  const decorations: Decoration[] = [];
  let checkedMarkerIsLink = false;
  doc.descendants((cell, pos) => {
    if (cell.type.name === 'linkRefDef' && typeof cell.attrs.label === 'string') {
      checkedMarkerIsLink ||= normalizeReferenceLabel(cell.attrs.label) === 'X';
      return false;
    }
    if (cell.type.name !== 'tableCell') return !cell.isTextblock;
    const paragraph = cell.firstChild;
    if (cell.childCount !== 1 || paragraph?.type.name !== 'paragraph') return false;
    const text = paragraph.firstChild;
    if (paragraph.childCount !== 1 || !text?.text || text.marks.length) return false;
    const marker = text.text;
    if (!markerPattern.test(marker)) return false;

    const start = pos + 2;
    decorations.push(
      Decoration.inline(start, start + marker.length, { class: 'ok-table-checkbox-marker' }),
      Decoration.widget(
        start,
        (view, getPos) => {
          const input = view.dom.ownerDocument.createElement('input');
          input.type = 'checkbox';
          input.className = 'ok-table-checkbox';
          input.setAttribute(OPT_OUT_ATTR, 'true');
          const sync = () => {
            const from = getPos();
            if (from === undefined) return;
            const position = view.state.doc.resolve(from);
            input.checked = position.parent.textContent !== '[ ]';
            input.disabled = !view.editable;
            const label = checkboxName(position);
            if (input.getAttribute('aria-label') !== label) input.setAttribute('aria-label', label);
          };
          updates.set(input, sync);
          sync();
          let pressedAt: number | undefined;
          const beginPress = () => {
            pressedAt = checkboxKey.getState(view.state)?.revision;
          };
          input.addEventListener('pointerdown', beginPress);
          input.addEventListener('keydown', (event) => {
            if (event.key === ' ' && !event.repeat) beginPress();
          });
          input.addEventListener('change', () => {
            const stale =
              pressedAt !== undefined && pressedAt !== checkboxKey.getState(view.state)?.revision;
            pressedAt = undefined;
            const from = getPos();
            if (stale || !view.editable || from === undefined) return sync();
            const value = view.state.schema.text(input.checked ? 'x' : ' ');
            const tr = view.state.tr.replaceWith(from + 1, from + 2, value);
            dispatchAsOwnUndoStep(view, tr);
            sync();
          });
          return input;
        },
        {
          key: 'table-checkbox',
          destroy: (input) => updates.delete(input),
          side: -1,
          stopEvent: (event) =>
            !(
              event instanceof KeyboardEvent &&
              (event.ctrlKey || event.metaKey) &&
              (/^[yz]$/i.test(event.key) || event.code === 'KeyZ' || event.code === 'KeyY')
            ),
        },
      ),
    );
    return false;
  });
  return checkedMarkerIsLink ? DecorationSet.empty : DecorationSet.create(doc, decorations);
}

export const TableCheckboxes = Extension.create({
  name: 'tableCheckboxes',

  addProseMirrorPlugins() {
    const updates: CheckboxUpdates = new Map();
    return [
      new Plugin({
        key: checkboxKey,
        state: {
          init: (_, state) => ({ decorations: tableCheckboxes(state.doc, updates), revision: 0 }),
          apply(tr, previous) {
            if (!tr.docChanged) return previous;
            if (editsParagraphText(tr))
              return { ...previous, decorations: previous.decorations.map(tr.mapping, tr.doc) };
            return {
              decorations: tableCheckboxes(tr.doc, updates),
              revision: previous.revision + 1,
            };
          },
        },
        props: {
          decorations(state) {
            const decorations = checkboxKey.getState(state)?.decorations;
            const { $from, empty } = state.selection;
            if (!decorations || !empty || $from.node(-1)?.type.name !== 'tableCell') {
              return decorations;
            }
            return decorations.remove(decorations.find($from.start(), $from.end()));
          },
        },
        view(view) {
          let editable = view.editable;
          const refresh = () => {
            for (const sync of updates.values()) sync();
          };
          const unsubscribe = i18n.on('change', refresh);
          return {
            update(next, previous) {
              if (
                editable === next.editable &&
                checkboxKey.getState(next.state)?.revision ===
                  checkboxKey.getState(previous)?.revision
              )
                return;
              editable = next.editable;
              refresh();
            },
            destroy: unsubscribe,
          };
        },
      }),
    ];
  },
});
