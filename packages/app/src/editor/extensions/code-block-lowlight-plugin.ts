import { findChildren } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { editsParagraphText } from './edits-paragraph-text';

interface HastTextNode {
  type: 'text';
  value: string;
}

interface HastElementNode {
  type: 'element';
  tagName?: string;
  properties?: { className?: string[] };
  children: Array<HastTextNode | HastElementNode>;
}

type HastNode = HastTextNode | HastElementNode;

interface LowlightTree {
  children?: HastNode[];
}

export interface LowlightLike {
  highlight(language: string, value: string): LowlightTree;
  highlightAuto(value: string): LowlightTree;
  listLanguages(): string[];
  registered?(name: string): boolean;
}

const REHIGHLIGHT_META = 'rehighlight';

function parseNodes(
  nodes: HastNode[],
  classes: string[] = [],
): Array<{ text: string; classes: string[] }> {
  return nodes.flatMap((node) => {
    if (node.type === 'text') {
      return [{ text: node.value, classes }];
    }
    const nextClasses = [...classes, ...(node.properties?.className ?? [])];
    return parseNodes(node.children, nextClasses);
  });
}

function getDecorations(opts: {
  doc: PmNode;
  name: string;
  lowlight: LowlightLike;
  defaultLanguage: string | null;
  resolveLanguage: (language: string) => string;
  onUnsupported: (language: string) => void;
}): DecorationSet {
  const { doc, name, lowlight, defaultLanguage, resolveLanguage, onUnsupported } = opts;
  const decorations: Decoration[] = [];
  const registeredLanguages = lowlight.listLanguages();

  findChildren(doc, (node) => node.type.name === name).forEach((block) => {
    let from = block.pos + 1;
    const attr = (block.node.attrs.language || defaultLanguage) as string | null;
    if (!attr) return;
    const lang = resolveLanguage(attr);
    const supported = registeredLanguages.includes(lang) || (lowlight.registered?.(lang) ?? false);
    if (!supported) {
      onUnsupported(lang);
      return;
    }
    let tree: LowlightTree;
    try {
      tree = lowlight.highlight(lang, block.node.textContent);
    } catch {
      return;
    }
    const children = (tree.children ?? []) as HastNode[];
    for (const segment of parseNodes(children)) {
      const to = from + segment.text.length;
      if (segment.classes.length > 0) {
        decorations.push(
          Decoration.inline(from, to, {
            class: segment.classes.join(' '),
          }),
        );
      }
      from = to;
    }
  });

  return DecorationSet.create(doc, decorations);
}

export function LowlightPlugin(opts: {
  name: string;
  lowlight: LowlightLike;
  defaultLanguage: string | null;
  resolveLanguage: (language: string) => string;
  loadGrammar: (language: string) => Promise<boolean> | null;
}): Plugin {
  const { name, lowlight, defaultLanguage, resolveLanguage, loadGrammar } = opts;
  const key = new PluginKey<DecorationSet>('codeBlockLowlight');
  const loading = new Set<string>();
  let liveView: EditorView | null = null;

  const rehighlight = () => {
    liveView?.dispatch(liveView.state.tr.setMeta(key, REHIGHLIGHT_META));
  };

  const requestGrammar = (language: string) => {
    if (loading.has(language)) return;
    const load = loadGrammar(language);
    if (load === null) return;
    loading.add(language);
    void load.then((registered) => {
      loading.delete(language);
      if (registered) rehighlight();
    });
  };

  const decorate = (doc: PmNode) =>
    getDecorations({
      doc,
      name,
      lowlight,
      defaultLanguage,
      resolveLanguage,
      onUnsupported: requestGrammar,
    });

  const lowlightPlugin: Plugin = new Plugin({
    key: key,
    state: {
      init: (_config, { doc }) => decorate(doc),
      apply: (transaction, decorationSet, oldState, newState) => {
        if (transaction.getMeta(key) === REHIGHLIGHT_META) {
          return decorate(transaction.doc);
        }
        if (!transaction.docChanged || editsParagraphText(transaction)) {
          return decorationSet.map(transaction.mapping, transaction.doc);
        }
        const oldNodeName = oldState.selection.$head.parent.type.name;
        const newNodeName = newState.selection.$head.parent.type.name;
        const oldNodes = findChildren(oldState.doc, (node) => node.type.name === name);
        const newNodes = findChildren(newState.doc, (node) => node.type.name === name);

        if (
          [oldNodeName, newNodeName].includes(name) ||
          newNodes.length !== oldNodes.length ||
          transaction.steps.some((step) => {
            const s = step as unknown as { from?: number; to?: number };
            if (s.from === undefined || s.to === undefined) return false;
            return oldNodes.some(
              (node) =>
                (s.from as number) < node.pos + node.node.nodeSize && (s.to as number) > node.pos,
            );
          })
        ) {
          return decorate(transaction.doc);
        }
        return decorationSet.map(transaction.mapping, transaction.doc);
      },
    },
    props: {
      decorations(state) {
        return lowlightPlugin.getState(state);
      },
    },
    view(editorView) {
      liveView = editorView;
      return {
        destroy() {
          liveView = null;
        },
      };
    },
  });
  return lowlightPlugin;
}
