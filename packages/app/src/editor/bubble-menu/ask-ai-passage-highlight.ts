import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

const askAiPassageKey = new PluginKey<DecorationSet>('okAskAiPassage');

const PASSAGE_ATTRIBUTES = {
  'data-ask-ai-passage': '',
  style: 'background-color:var(--selection-soft);border-radius:2px',
};

export function highlightAskAiPassage(
  editor: Editor,
  span: { readonly from: number; readonly to: number },
): () => void {
  editor.registerPlugin(
    new Plugin<DecorationSet>({
      key: askAiPassageKey,
      state: {
        init: (_config, state) =>
          DecorationSet.create(state.doc, [
            Decoration.inline(span.from, span.to, PASSAGE_ATTRIBUTES),
          ]),
        apply: (tr, decorations) => decorations.map(tr.mapping, tr.doc),
      },
      props: {
        decorations: (state) => askAiPassageKey.getState(state),
      },
    }),
  );
  return () => {
    editor.unregisterPlugin(askAiPassageKey);
  };
}
