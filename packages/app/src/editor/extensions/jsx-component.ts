import { JsxComponent as BaseJsxComponent } from '@inkeep/openknowledge-core/extensions/jsx-component';
import type { NodeViewRenderer } from '@tiptap/core';
import { ReactNodeView, ReactNodeViewRenderer } from '@tiptap/react';
import { GroupContainerGapCursor } from '../selection/group-container-gap-cursor.ts';
import { componentChromePressPlugin } from './component-chrome-press';
import { JsxComponentView } from './JsxComponentView';
import {
  isSelfClosingComponent,
  SELF_CLOSING_BLOCK_ROOT_ATTRIBUTES,
  selfClosingComponentSelection,
} from './self-closing-component-selection.ts';

function rebuiltWhenSelfClosingChanges(createView: NodeViewRenderer): NodeViewRenderer {
  return (props) => {
    const view = createView(props);
    if (!(view instanceof ReactNodeView)) return view;
    const updateInPlace = view.update.bind(view);
    view.update = (node, decorations, innerDecorations) =>
      isSelfClosingComponent(node) === isSelfClosingComponent(view.node) &&
      updateInPlace(node, decorations, innerDecorations);
    return view;
  };
}

export const JsxComponent = BaseJsxComponent.extend<{ documentPath: string }>({
  draggable: true,

  addOptions() {
    return {
      ...this.parent?.(),
      documentPath: '',
    };
  },

  addExtensions() {
    return [GroupContainerGapCursor];
  },

  addProseMirrorPlugins() {
    return [selfClosingComponentSelection(this.editor), componentChromePressPlugin()];
  },

  addNodeView() {
    return rebuiltWhenSelfClosingChanges(
      ReactNodeViewRenderer(JsxComponentView, {
        trackNodeViewPosition: true,
        attrs: ({ node }): Record<string, string> =>
          isSelfClosingComponent(node) ? { ...SELF_CLOSING_BLOCK_ROOT_ATTRIBUTES } : {},
      }),
    );
  },
});
