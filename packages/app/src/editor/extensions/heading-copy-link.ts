import { t } from '@lingui/core/macro';
import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { hashFromDocOrArtifactName } from '@/lib/doc-hash';
import { copyLinkForHash } from '@/lib/document-link';
import { OPT_OUT_ATTR } from '../clipboard/index.ts';
import { editsParagraphText } from './edits-paragraph-text';
import { headingAnchorTargets } from './heading-anchors';

function copyLinkMarker(documentPath: string, slug: string): HTMLElement {
  const marker = document.createElement('span');
  marker.className = [
    "ok-heading-link ms-[0.3em] cursor-pointer select-none text-[oklch(0.62_0_0)] opacity-0 before:content-['#']",
    'transition-[opacity,color] duration-100 ease-out-strong motion-reduce:transition-none',
    'hover:text-foreground [:is(h1,h2,h3,h4,h5,h6):hover_&]:opacity-100 [@media(hover:none)]:hidden',
  ].join(' ');
  marker.title = t`Copy link`;
  marker.contentEditable = 'false';
  marker.setAttribute('aria-hidden', 'true');
  marker.setAttribute(OPT_OUT_ATTR, 'true');
  marker.addEventListener('mousedown', (event) => event.preventDefault());
  marker.addEventListener('click', () => {
    copyLinkForHash(hashFromDocOrArtifactName(documentPath, slug));
  });
  return marker;
}

function copyLinkDecorations(doc: PmNode, documentPath: string): DecorationSet {
  return DecorationSet.create(
    doc,
    headingAnchorTargets(doc).map(({ pos, node, id }) =>
      Decoration.widget(pos + node.nodeSize - 1, () => copyLinkMarker(documentPath, id), {
        side: 1,
        key: `heading-link:${id}`,
        ignoreSelection: true,
        stopEvent: () => true,
      }),
    ),
  );
}

export const HeadingCopyLink = Extension.create<{ documentPath: string }>({
  name: 'headingCopyLink',

  addOptions() {
    return { documentPath: '' };
  },

  addProseMirrorPlugins() {
    const { documentPath } = this.options;
    if (!documentPath) return [];
    return [
      new Plugin<DecorationSet>({
        state: {
          init: (_, state) => copyLinkDecorations(state.doc, documentPath),
          apply(tr, decorations) {
            if (!tr.docChanged) return decorations;
            if (editsParagraphText(tr)) return decorations.map(tr.mapping, tr.doc);
            return copyLinkDecorations(tr.doc, documentPath);
          },
        },
        props: {
          decorations(state) {
            return this.getState(state);
          },
        },
      }),
    ];
  },
});
