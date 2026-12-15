import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

const readOnlyPointerSelectionKey = new PluginKey<boolean>('readOnlyPointerSelection');

export const ReadOnlyPointerSelection = Extension.create({
  name: 'readOnlyPointerSelection',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: readOnlyPointerSelectionKey,
        state: {
          init: () => false,
          apply: (tr) => tr.getMeta('pointer') === true,
        },
        view: () => ({
          update(view, prevState) {
            if (view.editable || !readOnlyPointerSelectionKey.getState(view.state)) return;
            const { selection } = view.state;
            if (selection.eq(prevState.selection)) return;
            const anchor = view.domAtPos(selection.anchor);
            const head = view.domAtPos(selection.head);
            view.dom.ownerDocument
              .getSelection()
              ?.setBaseAndExtent(anchor.node, anchor.offset, head.node, head.offset);
          },
        }),
      }),
    ];
  },
});
