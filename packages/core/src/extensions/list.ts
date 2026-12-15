import {
  findParentNode,
  InputRule,
  isNodeSelection,
  mergeAttributes,
  Node,
  wrappingInputRule,
} from '@tiptap/core';
import type { NodeType, Node as PmNode } from '@tiptap/pm/model';
import { liftListItem as pmLiftListItem, wrapInList as pmWrapInList } from '@tiptap/pm/schema-list';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { findWrapping } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    list: {
      toggleBulletList: () => ReturnType;
      toggleOrderedList: () => ReturnType;
      toggleTaskList: () => ReturnType;
    };
  }
}

function isBulletList(node: PmNode): boolean {
  return node.type.name === 'list' && !node.attrs.ordered;
}

function isOrderedList(node: PmNode): boolean {
  return node.type.name === 'list' && !!node.attrs.ordered;
}

function hasTaskItems(node: PmNode): boolean {
  let found = false;
  node.forEach((child) => {
    if (child.type.name === 'listItem' && child.attrs.checked !== null) {
      found = true;
    }
  });
  return found;
}

function toggleListKind(
  state: EditorState,
  dispatch: ((tr: Transaction) => void) | undefined,
  listType: NodeType,
  itemType: NodeType,
  predicate: (node: PmNode) => boolean,
  listAttrs: Record<string, unknown>,
  itemAttrsOverride?: Record<string, unknown> | null,
): boolean {
  const parentList = findParentNode((node) => node.type.name === 'list')(state.selection);

  if (parentList && predicate(parentList.node)) {
    const { $from, $to } = state.selection;
    const range = $from.blockRange($to);
    if (!range) return false;
    return pmLiftListItem(itemType)(state, dispatch);
  }

  if (parentList) {
    if (!dispatch) return true;
    const { tr } = state;
    tr.setNodeMarkup(parentList.pos, undefined, {
      ...parentList.node.attrs,
      ...listAttrs,
    });
    if (itemAttrsOverride !== undefined) {
      parentList.node.forEach((child, offset) => {
        if (child.type.name === 'listItem') {
          const itemPos = parentList.pos + 1 + offset;
          tr.setNodeMarkup(itemPos, undefined, {
            ...child.attrs,
            ...itemAttrsOverride,
          });
        }
      });
    }
    dispatch(tr);
    return true;
  }

  const canWrap = pmWrapInList(listType, listAttrs)(state, undefined);
  if (!canWrap) return false;
  if (!dispatch) return true;

  const result = pmWrapInList(listType, listAttrs)(state, (tr) => {
    if (itemAttrsOverride) {
      const mappedPos = tr.mapping.map(state.selection.$from.pos);
      const $pos = tr.doc.resolve(mappedPos);
      for (let d = $pos.depth; d > 0; d--) {
        const node = $pos.node(d);
        if (node.type.name === 'listItem') {
          tr.setNodeMarkup($pos.before(d), undefined, {
            ...node.attrs,
            ...itemAttrsOverride,
          });
          break;
        }
      }
    }
    dispatch(tr);
  });
  return result;
}

function isCheckedMarker(marker: string | undefined): boolean {
  return marker === 'x' || marker === 'X';
}

function uppercaseMarker(marker: string | undefined): 'X' | null {
  return marker === 'X' ? 'X' : null;
}

function applyTaskItemRule(
  state: EditorState,
  range: { from: number; to: number },
  checked: boolean,
  checkboxChar: 'X' | null,
): boolean {
  const listType = state.schema.nodes.list;
  if (!listType) return false;

  const $from = state.doc.resolve(range.from);
  const itemDepth = $from.depth - 1;

  if (
    itemDepth > 0 &&
    $from.node(itemDepth).type.name === 'listItem' &&
    $from.index(itemDepth) === 0
  ) {
    const item = $from.node(itemDepth);
    state.tr.delete(range.from, range.to).setNodeMarkup($from.before(itemDepth), undefined, {
      ...item.attrs,
      checked,
      sourceCheckboxChar: checkboxChar,
    });
    return true;
  }

  const blockRange = $from.blockRange();
  if (!blockRange) return false;
  const wrapping = findWrapping(blockRange, listType, { ordered: false });
  if (!wrapping) return false;

  const tr = state.tr;
  tr.wrap(blockRange, wrapping);
  tr.delete(tr.mapping.map(range.from), tr.mapping.map(range.to));

  const $item = tr.doc.resolve(tr.mapping.map(range.from));
  for (let d = $item.depth; d > 0; d--) {
    const parentNode = $item.node(d);
    if (parentNode.type.name === 'listItem') {
      tr.setNodeMarkup($item.before(d), undefined, {
        ...parentNode.attrs,
        checked,
        sourceCheckboxChar: checkboxChar,
      });
      break;
    }
  }
  return true;
}

function setTaskBranchChecked(
  tr: Transaction,
  itemPos: number,
  item: PmNode,
  checked: boolean,
): Transaction {
  tr.setNodeAttribute(itemPos, 'checked', checked);
  item.descendants((node, offset) => {
    const isTask = node.type.name === 'listItem' && node.attrs.checked !== null;
    if (isTask && node.attrs.checked !== checked) {
      tr.setNodeAttribute(itemPos + 1 + offset, 'checked', checked);
    }
  });
  return tr;
}

export const BULLET_INPUT_RE = /^\s*([-+*])\s$/;
export const ORDERED_INPUT_RE = /^\s*(\d+)([.)])\s$/;
export const TASK_MARKER_INPUT_RE = /^\s*[-*+]\s\[([ xX]?)\]\s$/;
export const TASK_BARE_INPUT_RE = /^\s*\[([ xX]?)\]\s$/;

export const ListNode = Node.create({
  name: 'list',
  group: 'block list',
  content: 'listItem+',
  priority: 60,

  addAttributes() {
    return {
      ordered: { default: false },
      start: { default: 1 },
      spread: { default: false },
      bulletMarker: { default: null },
      listMarkerDelimiter: { default: null },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'ul',
        getAttrs: () => ({ ordered: false }),
      },
      {
        tag: 'ol',
        getAttrs: (el) => ({
          ordered: true,
          start: (el as HTMLElement).getAttribute('start')
            ? Number((el as HTMLElement).getAttribute('start'))
            : 1,
        }),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const tag = node.attrs.ordered ? 'ol' : 'ul';
    const extraAttrs: Record<string, unknown> = {};
    if (node.attrs.ordered && node.attrs.start !== 1) {
      extraAttrs.start = node.attrs.start;
    }
    return [tag, mergeAttributes(HTMLAttributes, extraAttrs), 0];
  },

  addCommands() {
    return {
      toggleBulletList:
        () =>
        ({ state, dispatch }) => {
          const listType = state.schema.nodes.list;
          const itemType = state.schema.nodes.listItem;
          if (!listType || !itemType) return false;
          return toggleListKind(
            state,
            dispatch,
            listType,
            itemType,
            (n) => isBulletList(n) && !hasTaskItems(n),
            { ordered: false },
            { checked: null },
          );
        },
      toggleOrderedList:
        () =>
        ({ state, dispatch }) => {
          const listType = state.schema.nodes.list;
          const itemType = state.schema.nodes.listItem;
          if (!listType || !itemType) return false;
          return toggleListKind(
            state,
            dispatch,
            listType,
            itemType,
            (n) => isOrderedList(n),
            { ordered: true },
            { checked: null },
          );
        },
      toggleTaskList:
        () =>
        ({ state, dispatch }) => {
          const listType = state.schema.nodes.list;
          const itemType = state.schema.nodes.listItem;
          if (!listType || !itemType) return false;
          return toggleListKind(
            state,
            dispatch,
            listType,
            itemType,
            (n) => isBulletList(n) && hasTaskItems(n),
            { ordered: false },
            { checked: false },
          );
        },
    };
  },

  addInputRules() {
    return [
      wrappingInputRule({
        find: BULLET_INPUT_RE,
        type: this.type,
        getAttributes: (match) => ({
          ordered: false,
          bulletMarker: match[1],
        }),
        joinPredicate: (_match, node) => node.attrs.ordered === false,
      }),
      wrappingInputRule({
        find: ORDERED_INPUT_RE,
        type: this.type,
        getAttributes: (match) => ({
          ordered: true,
          start: Number(match[1]),
          listMarkerDelimiter: match[2],
        }),
        joinPredicate: (_match, node) => node.attrs.ordered === true,
      }),
      new InputRule({
        find: TASK_MARKER_INPUT_RE,
        handler: ({ state, range, match }) =>
          applyTaskItemRule(state, range, isCheckedMarker(match[1]), uppercaseMarker(match[1]))
            ? undefined
            : null,
      }),
      new InputRule({
        find: TASK_BARE_INPUT_RE,
        handler: ({ state, range, match }) =>
          applyTaskItemRule(state, range, isCheckedMarker(match[1]), uppercaseMarker(match[1]))
            ? undefined
            : null,
      }),
    ];
  },

  addKeyboardShortcuts() {
    return {
      'Mod-Shift-8': () => this.editor.commands.toggleBulletList(),
      'Mod-Shift-7': () => this.editor.commands.toggleOrderedList(),
      'Mod-Shift-9': () => this.editor.commands.toggleTaskList(),
    };
  },
});

export interface ListItemOptions {
  dispatchToggle: (view: EditorView, tr: Transaction) => void;
}

export const ListItemNode = Node.create<ListItemOptions>({
  name: 'listItem',
  content: 'paragraph block*',
  defining: true,

  addOptions() {
    return { dispatchToggle: (view, tr) => view.dispatch(tr) };
  },

  addAttributes() {
    return {
      checked: { default: null },
      spread: { default: false },
      sourceMarkerSpacing: { default: null, rendered: false },
      sourceOrdinal: { default: null, rendered: false, keepOnSplit: false },
      sourceCheckboxChar: { default: null, rendered: false },
      sourceContinuationIndent: { default: null, rendered: false },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'li',
        getAttrs: (el) => {
          const checkbox = (el as HTMLElement).querySelector('input[type="checkbox"]');
          return {
            checked: checkbox ? (checkbox as HTMLInputElement).checked : null,
          };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    if (node.attrs.checked !== null) {
      return [
        'li',
        mergeAttributes(HTMLAttributes, {
          'data-type': 'taskItem',
          'data-checked': node.attrs.checked ? 'true' : 'false',
        }),
        [
          'label',
          { contenteditable: 'false' },
          [
            'input',
            {
              type: 'checkbox',
              ...(node.attrs.checked ? { checked: 'checked' } : {}),
            },
          ],
        ],
        ['div', 0],
      ];
    }
    return ['li', mergeAttributes(HTMLAttributes), 0];
  },

  addNodeView() {
    const { dispatchToggle } = this.options;
    return ({ node, getPos, editor, HTMLAttributes }) => {
      const li = document.createElement('li');
      Object.entries(
        mergeAttributes(
          HTMLAttributes,
          node.attrs.checked !== null
            ? { 'data-type': 'taskItem', 'data-checked': String(!!node.attrs.checked) }
            : {},
        ),
      ).forEach(([key, val]) => {
        if (val != null) li.setAttribute(key, String(val));
      });

      let checkboxLabel: HTMLLabelElement | null = null;
      let checkbox: HTMLInputElement | null = null;
      const contentDiv = document.createElement('div');

      const syncDisabled = () => {
        if (checkbox) checkbox.disabled = !editor.isEditable;
      };

      if (node.attrs.checked !== null) {
        checkboxLabel = document.createElement('label');
        checkboxLabel.contentEditable = 'false';

        checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = !!node.attrs.checked;
        syncDisabled();
        editor.on('update', syncDisabled);

        checkbox.addEventListener('change', () => {
          const pos = getPos();
          if (pos === undefined || typeof pos !== 'number') return;
          dispatchToggle(
            editor.view,
            setTaskBranchChecked(editor.view.state.tr, pos, node, checkbox?.checked ?? false),
          );
        });

        checkboxLabel.appendChild(checkbox);
        li.appendChild(checkboxLabel);
      }

      li.appendChild(contentDiv);

      return {
        dom: li,
        contentDOM: contentDiv,
        update(updatedNode: PmNode) {
          if (updatedNode.type !== node.type) return false;
          if ((updatedNode.attrs.checked !== null) !== (node.attrs.checked !== null)) {
            return false;
          }
          if (checkbox && updatedNode.attrs.checked !== null) {
            checkbox.checked = !!updatedNode.attrs.checked;
            checkbox.disabled = !editor.isEditable;
            li.setAttribute('data-checked', String(!!updatedNode.attrs.checked));
          }
          node = updatedNode;
          return true;
        },
        destroy() {
          editor.off('update', syncDisabled);
        },
      };
    };
  },

  addKeyboardShortcuts() {
    return {
      Enter: () => {
        const { $from, empty } = this.editor.state.selection;
        const item = $from.depth >= 2 ? $from.node(-1) : null;
        const startsNewTask =
          empty &&
          item?.type.name === this.name &&
          item.attrs.checked !== null &&
          $from.pos === $from.end();
        return this.editor.commands.splitListItem(
          this.name,
          startsNewTask ? { checked: false } : {},
        );
      },
      Tab: () => {
        const { selection } = this.editor.state;
        if (
          (isNodeSelection(selection) && selection.node.type === this.type) ||
          findParentNode((node) => node.type === this.type)(selection)
        ) {
          return this.editor.commands.sinkListItem(this.name);
        }
        return false;
      },
      'Shift-Tab': () => {
        const { $from } = this.editor.state.selection;
        for (let d = $from.depth; d > 0; d--) {
          if ($from.node(d).type.name === 'listItem') {
            return this.editor.commands.liftListItem(this.name);
          }
        }
        return false;
      },
    };
  },
});

export const List = ListNode;
export const ListItem = ListItemNode;
