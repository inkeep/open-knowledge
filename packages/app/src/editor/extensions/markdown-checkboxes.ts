import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import { getWikiLinkText } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { normalizeReferenceLabel } from '@inkeep/openknowledge-core/markdown/reference-label';
import { i18n } from '@lingui/core';
import { t } from '@lingui/core/macro';
import { Extension } from '@tiptap/core';
import type { Node as PmNode, ResolvedPos } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { OPT_OUT_ATTR } from '../clipboard/index.ts';
import { dispatchAsOwnUndoStep } from '../undo-isolation';
import { editsParagraphText } from './edits-paragraph-text';

const markerPattern = /^\[[ xX]\]$/;

function isMarkerText(node: PmNode) {
  return node.isText && node.marks.every((mark) => mark.type.name === COMMENT_THREAD_MARK_NAME);
}

type LineMarkers = Map<number, { lineNumber: number; label: string }>;

interface CheckboxView {
  inputs: Map<Node, { sync: () => void; view: EditorView }>;
  labels: WeakMap<PmNode, LineMarkers>;
  recoveringFocus: boolean;
}

function paragraphMarkers(paragraph: PmNode, checkboxes: CheckboxView) {
  const cached = checkboxes.labels.get(paragraph);
  if (cached) return cached;
  const labels: LineMarkers = new Map();
  let lineNumber = 0;
  let start = 0;
  let plainMarker = true;
  let line = '';
  function finish(next: number) {
    if (
      plainMarker &&
      markerPattern.test(line.slice(0, 3)) &&
      (line.length === 3 || line[3] === ' ' || line[3] === '\t')
    ) {
      labels.set(start, { lineNumber, label: line.slice(3).trim() });
    }
    start = next;
    lineNumber++;
    plainMarker = true;
    line = '';
  }
  paragraph.forEach((child, offset) => {
    if (child.type.name === 'hardBreak') {
      finish(offset + child.nodeSize);
      return;
    }
    if (!child.isText && offset - start <= 3) plainMarker = false;
    if (child.type.name === 'wikiLink') {
      const { alias, target, anchor } = child.attrs;
      line += getWikiLinkText({ alias, target, anchor });
      return;
    }
    if (!child.text) {
      line += child.attrs.alt || '';
      return;
    }
    let at = offset;
    for (const part of child.text.split(/[\r\n]/)) {
      if (at > offset) finish(at);
      if (part.length && at - start < 3 && !isMarkerText(child)) plainMarker = false;
      line += part;
      at += part.length + 1;
    }
  });
  finish(paragraph.content.size);
  checkboxes.labels.set(paragraph, labels);
  return labels;
}

function checkboxName(position: ResolvedPos, checkboxes: CheckboxView): string {
  if (position.node(-1)?.type.name !== 'tableCell') {
    return (
      paragraphMarkers(position.parent, checkboxes).get(position.parentOffset)?.label || t`Checkbox`
    );
  }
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

const checkboxKey = new PluginKey<{ decorations: DecorationSet; revision: number }>(
  'markdownCheckboxes',
);

function pressTarget(position: ResolvedPos) {
  return position.node(-1)?.type.name === 'tableCell' ? position.node(-3) : position.parent;
}

function addCheckbox(
  decorations: Decoration[],
  start: number,
  checkboxes: CheckboxView,
  index = 0,
) {
  decorations.push(
    Decoration.inline(start, start + 3, { class: 'ok-markdown-checkbox-marker' }),
    Decoration.widget(
      start,
      (view, getPos) => {
        const input = view.dom.ownerDocument.createElement('input');
        input.type = 'checkbox';
        input.className = 'ok-markdown-checkbox';
        input.setAttribute(OPT_OUT_ATTR, 'true');
        const sync = () => {
          const from = getPos();
          if (from === undefined) return;
          const position = view.state.doc.resolve(from);
          const middle = position.parentOffset + 1;
          input.checked = position.parent.textBetween(middle, middle + 1) !== ' ';
          input.disabled = !view.editable;
          const label = checkboxName(position, checkboxes);
          if (input.getAttribute('aria-label') !== label) input.setAttribute('aria-label', label);
        };
        checkboxes.inputs.set(input, { sync, view });
        sync();
        let press: { from: number; target: PmNode; revision: number | undefined } | undefined;
        const beginPress = () => {
          const from = getPos();
          if (from !== undefined)
            press = {
              from,
              target: pressTarget(view.state.doc.resolve(from)),
              revision: checkboxKey.getState(view.state)?.revision,
            };
        };
        input.addEventListener('pointerdown', beginPress);
        input.addEventListener('pointercancel', () => {
          press = undefined;
        });
        input.addEventListener('keydown', (event) => {
          if (event.key === ' ' && !event.repeat) beginPress();
        });
        input.addEventListener('change', () => {
          const started = press;
          press = undefined;
          const from = getPos();
          if (!view.editable || from === undefined) return sync();
          if (
            started &&
            started.revision !== checkboxKey.getState(view.state)?.revision &&
            (started.from !== from || !started.target.eq(pressTarget(view.state.doc.resolve(from))))
          )
            return sync();
          const middle = view.state.doc.nodeAt(from + 1);
          if (!middle || !isMarkerText(middle)) return sync();
          const value = view.state.schema.text(input.checked ? 'x' : ' ', middle.marks);
          const tr = view.state.tr.replaceWith(from + 1, from + 2, value);
          dispatchAsOwnUndoStep(view, tr);
          sync();
        });
        return input;
      },
      {
        key: `markdown-checkbox-${index}`,
        marks: [],
        destroy(input) {
          const view = checkboxes.inputs.get(input)?.view;
          checkboxes.inputs.delete(input);
          const doc = input.ownerDocument;
          if (view && doc?.activeElement === input) {
            queueMicrotask(() => {
              if (!view.isDestroyed && view.dom.isConnected && doc.activeElement === doc.body) {
                checkboxes.recoveringFocus = true;
                view.focus();
              }
            });
          }
        },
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
}

function markdownCheckboxes(doc: PmNode, checkboxes: CheckboxView): DecorationSet {
  const decorations: Decoration[] = [];
  let checkedMarkerIsLink = false;
  let cellEnd = -1;
  doc.descendants((node, pos, parent) => {
    if (node.type.name === 'linkRefDef' && typeof node.attrs.label === 'string') {
      checkedMarkerIsLink ||= normalizeReferenceLabel(node.attrs.label) === 'X';
      return false;
    }
    if (node.type.name === 'tableHeader' || node.type.name === 'tableCell') {
      cellEnd = Math.max(cellEnd, pos + node.nodeSize);
    }
    if (node.type.name === 'tableCell') {
      const paragraph = node.firstChild;
      if (
        node.childCount === 1 &&
        paragraph?.type.name === 'paragraph' &&
        paragraph.content.size === 3 &&
        paragraph.children.every(isMarkerText) &&
        markerPattern.test(paragraph.textContent)
      ) {
        addCheckbox(decorations, pos + 2, checkboxes);
      }
      return true;
    }
    if (node.type.name !== 'paragraph') return !node.isTextblock;
    if (pos >= cellEnd && (parent === doc || parent?.type.name === 'blockquote')) {
      for (const [offset, marker] of paragraphMarkers(node, checkboxes)) {
        addCheckbox(decorations, pos + 1 + offset, checkboxes, marker.lineNumber);
      }
    }
    return false;
  });
  return checkedMarkerIsLink ? DecorationSet.empty : DecorationSet.create(doc, decorations);
}

export const MarkdownCheckboxes = Extension.create({
  name: 'markdownCheckboxes',

  addProseMirrorPlugins() {
    const checkboxes: CheckboxView = {
      inputs: new Map(),
      labels: new WeakMap(),
      recoveringFocus: false,
    };
    return [
      new Plugin({
        key: checkboxKey,
        state: {
          init: (_, state) => ({
            decorations: markdownCheckboxes(state.doc, checkboxes),
            revision: 0,
          }),
          apply(tr, previous) {
            if (!tr.docChanged) return previous;
            const step = tr.steps[0];
            if (
              editsParagraphText(tr) &&
              step instanceof ReplaceStep &&
              !/\[[ xX]\]/.test(tr.before.resolve(step.from).parent.textContent) &&
              !/\[[ xX]\]/.test(tr.doc.resolve(step.from).parent.textContent)
            )
              return { ...previous, decorations: previous.decorations.map(tr.mapping, tr.doc) };
            return {
              decorations: markdownCheckboxes(tr.doc, checkboxes),
              revision: previous.revision + 1,
            };
          },
        },
        props: {
          handleKeyDown(_view, event) {
            if (!event.repeat) checkboxes.recoveringFocus = false;
            return checkboxes.recoveringFocus && event.key === ' ';
          },
          decorations(state) {
            const decorations = checkboxKey.getState(state)?.decorations;
            const { $from, empty } = state.selection;
            if (!decorations || !empty || $from.parent.type.name !== 'paragraph')
              return decorations;
            if ($from.node(-1)?.type.name === 'tableCell')
              return decorations.remove(decorations.find($from.start(), $from.end()));
            const marker = decorations
              .find($from.pos, $from.pos)
              .find(({ from, to }) => from < $from.pos && $from.pos < to);
            return marker
              ? decorations.remove(decorations.find(marker.from, marker.to))
              : decorations;
          },
        },
        view(view) {
          let editable = view.editable;
          const refresh = () => {
            for (const { sync } of checkboxes.inputs.values()) sync();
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
