import { DocumentCodeBlockFidelity as BaseDocumentCodeBlockFidelity } from '@inkeep/openknowledge-core/extensions/code-block-fidelity';
import { textblockTypeInputRule } from '@tiptap/core';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { CodeBlockView } from './CodeBlockView';
import { createCodeBlockGrammars } from './code-block-grammars';
import { type LowlightLike, LowlightPlugin } from './code-block-lowlight-plugin';

// precedent #project-scope-as-one-unit app-wide: holds the highlight.js grammars fetched so far, which no project owns.
const grammars = createCodeBlockGrammars();

export const DocumentCodeBlockFidelity = BaseDocumentCodeBlockFidelity.extend({
  addOptions() {
    return {
      ...this.parent?.(),
      enableTabIndentation: true,
      tabSize: 2,
    } as ReturnType<NonNullable<typeof this.parent>>;
  },

  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockView);
  },

  addProseMirrorPlugins() {
    return [
      ...(this.parent?.() ?? []),
      LowlightPlugin({
        name: this.name,
        lowlight: grammars.lowlight as unknown as LowlightLike,
        defaultLanguage: null,
        resolveLanguage: (language) => grammars.resolve(language) ?? language,
        loadGrammar: grammars.load,
      }),
    ];
  },

  addInputRules() {
    return [
      ...(this.parent?.() ?? []),
      textblockTypeInputRule({
        find: /^```$/,
        type: this.type,
        getAttributes: () => ({ language: 'js' }),
      }),
    ];
  },
});
