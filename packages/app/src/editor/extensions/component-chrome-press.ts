import { Plugin, TextSelection } from '@tiptap/pm/state';

export function isComponentChromeTarget(
  editorDom: HTMLElement,
  target: EventTarget | null,
): boolean {
  if (!(target instanceof Element)) return false;
  const island = target.closest('[contenteditable="false"]');
  if (!island || island === editorDom || !editorDom.contains(island)) return false;
  if (island.hasAttribute('data-self-closing-block')) return true;
  const wrapper = island.closest('.jsx-component-wrapper');
  if (!wrapper) return false;
  const content = wrapper.querySelector('[data-node-view-content]');
  if (!content || content.getAttribute('contenteditable') === 'false') return true;
  return !content.contains(island);
}

export function componentChromePressPlugin(): Plugin {
  return new Plugin({
    props: {
      handleDOMEvents: {
        mousedown: (view, event) => {
          if (isComponentChromeTarget(view.dom, event.target)) return true;
          if (view.editable && !view.hasFocus()) view.focus();
          return false;
        },
      },
      handleClickOn(view, pos, node, _nodePos, _event, direct) {
        const { selection } = view.state;
        if (
          !direct &&
          node.type.name === 'jsxComponent' &&
          view.editable &&
          view.hasFocus() &&
          selection instanceof TextSelection &&
          selection.empty &&
          selection.head === pos &&
          view.dom.ownerDocument.getSelection()?.rangeCount === 0
        ) {
          view.focus();
        }
        return false;
      },
    },
  });
}
