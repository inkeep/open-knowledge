import { normalizeDocRelativeAssetUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import {
  htmlAttributeUrl,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { type Editor, Extension } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { ReactRenderer } from '@tiptap/react';
import { BareImg, type ImageProps } from '../components/Image';
import { normalizeDocRelativeSrcset } from './media-render-props.ts';
import { plainTextInsertion } from './plain-text-insertion';

const pluginKey = new PluginKey<DecorationSet>('bareHtmlImageDecoration');

export const BARE_HTML_IMAGE_RENDER_CLASS = 'ok-bare-html-image-render';

interface BareTagMatch {
  index: number;
  raw: string;
}

export interface RenderableBareHtmlImage extends BareTagMatch {
  from: number;
  to: number;
  props: ImageProps;
}

export function findBareHtmlImageTags(text: string): BareTagMatch[] {
  const matches: BareTagMatch[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const index = text.indexOf('<img', cursor);
    if (index === -1) break;
    const afterName = text[index + 4];
    if (afterName !== '>' && afterName !== undefined && !/\s/.test(afterName)) {
      cursor = index + 4;
      continue;
    }
    let quote: '"' | "'" | null = null;
    let end = index + 4;
    for (; end < text.length; end += 1) {
      const character = text[end];
      if (quote !== null) {
        if (character === quote) quote = null;
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '>') {
        break;
      } else if (character === '<') {
        break;
      }
    }
    if (text[end] === '>') matches.push({ index, raw: text.slice(index, end + 1) });
    cursor = Math.max(index + 4, end + 1);
  }
  return matches;
}

export function imageElementProps(image: Element): ImageProps {
  const loading = image.getAttribute('loading');
  const decoding = image.getAttribute('decoding');
  const fetchpriority = image.getAttribute('fetchpriority');
  const crossorigin = image.getAttribute('crossorigin');
  const referrerpolicy = image.getAttribute('referrerpolicy');
  return {
    src: image.getAttribute('src') ?? undefined,
    alt: image.getAttribute('alt') ?? '',
    width: image.getAttribute('width') ?? undefined,
    height: image.getAttribute('height') ?? undefined,
    title: image.getAttribute('title') ?? undefined,
    srcset: image.getAttribute('srcset') ?? undefined,
    sizes: image.getAttribute('sizes') ?? undefined,
    loading: loading === 'eager' || loading === 'lazy' ? loading : undefined,
    decoding:
      decoding === 'sync' || decoding === 'async' || decoding === 'auto' ? decoding : undefined,
    fetchpriority:
      fetchpriority === 'high' || fetchpriority === 'low' || fetchpriority === 'auto'
        ? fetchpriority
        : undefined,
    crossorigin:
      crossorigin === '' || crossorigin === 'anonymous' || crossorigin === 'use-credentials'
        ? crossorigin
        : undefined,
    referrerpolicy:
      referrerpolicy === '' ||
      referrerpolicy === 'no-referrer' ||
      referrerpolicy === 'no-referrer-when-downgrade' ||
      referrerpolicy === 'origin' ||
      referrerpolicy === 'origin-when-cross-origin' ||
      referrerpolicy === 'same-origin' ||
      referrerpolicy === 'strict-origin' ||
      referrerpolicy === 'strict-origin-when-cross-origin' ||
      referrerpolicy === 'unsafe-url'
        ? referrerpolicy
        : undefined,
  };
}

function imagePropsFromElement(
  image: HTMLImageElement,
  sourceDocumentPath: string,
): ImageProps | null {
  const written = image.getAttribute('src');
  const src = written === null ? null : htmlAttributeUrl(written);
  if (src === null || resolveAssetBrainPath(src, sourceDocumentPath, { literal: false }) === null) {
    return null;
  }

  const props = imageElementProps(image);
  return {
    ...props,
    src: normalizeDocRelativeAssetUrl(src, sourceDocumentPath),
    srcset:
      props.srcset === undefined
        ? undefined
        : normalizeDocRelativeSrcset(props.srcset, sourceDocumentPath),
  };
}

export function parseBareHtmlImage(raw: string, sourceDocumentPath: string): ImageProps | null {
  if (!raw.startsWith('<img') || raw.endsWith('/>')) return null;
  const template = document.createElement('template');
  template.innerHTML = raw;
  if (template.content.childNodes.length !== 1) return null;
  const image = template.content.firstElementChild;
  if (!(image instanceof HTMLImageElement)) return null;
  return imagePropsFromElement(image, sourceDocumentPath);
}

function isLiteralOnlyContext(node: ProseMirrorNode, parent: ProseMirrorNode | null): boolean {
  if (parent?.type.spec.code === true || parent?.type.name.toLowerCase().includes('codeblock')) {
    return true;
  }
  return node.marks.some((mark) =>
    ['code', 'escapeMark', 'sourceLiteral'].includes(mark.type.name),
  );
}

export function findRenderableBareHtmlImages(
  doc: ProseMirrorNode,
  sourceDocumentPath: string,
): RenderableBareHtmlImage[] {
  const images: RenderableBareHtmlImage[] = [];
  doc.descendants((node, pos, parent) => {
    if (!node.isText || node.text === undefined || isLiteralOnlyContext(node, parent)) return;
    for (const match of findBareHtmlImageTags(node.text)) {
      const props = parseBareHtmlImage(match.raw, sourceDocumentPath);
      if (props === null) continue;
      const from = pos + match.index;
      images.push({ ...match, from, to: from + match.raw.length, props });
    }
  });
  return images;
}

function buildDecorations(
  doc: ProseMirrorNode,
  editor: Editor,
  sourceDocumentPath: string,
): DecorationSet {
  const decorations: Decoration[] = [];
  for (const match of findRenderableBareHtmlImages(doc, sourceDocumentPath)) {
    const { from, to, props } = match;
    let renderer: ReactRenderer<typeof BareImg> | null = null;
    decorations.push(
      Decoration.inline(from, to, {
        'aria-hidden': 'true',
        class: 'hidden ok-bare-html-image-source',
      }),
      Decoration.widget(
        from,
        () => {
          renderer = new ReactRenderer(BareImg, {
            editor,
            props,
            as: 'span',
            className: BARE_HTML_IMAGE_RENDER_CLASS,
          });
          renderer.element.setAttribute('contenteditable', 'false');
          return renderer.element;
        },
        {
          side: -1,
          key: `${from}:${match.raw}`,
          destroy: () => renderer?.destroy(),
        },
      ),
    );
  }
  return DecorationSet.create(doc, decorations);
}

function needsImageScan(transaction: Transaction, previous: DecorationSet): boolean {
  if (!transaction.docChanged) return false;
  if (previous !== DecorationSet.empty) return true;
  const insertion = plainTextInsertion(transaction);
  if (!insertion) return true;
  const block = transaction.doc.resolve(insertion.from).parent;
  return block.textContent.includes('<img');
}

export function createBareHtmlImageDecoration(sourceDocumentPath: string): Extension {
  return Extension.create({
    name: 'bareHtmlImageDecoration',
    addProseMirrorPlugins() {
      const editor = this.editor;
      return [
        new Plugin<DecorationSet>({
          key: pluginKey,
          state: {
            init: (_, state) => buildDecorations(state.doc, editor, sourceDocumentPath),
            apply(transaction, previous) {
              if (!needsImageScan(transaction, previous)) return previous;
              return buildDecorations(transaction.doc, editor, sourceDocumentPath);
            },
          },
          props: {
            decorations: (state) => pluginKey.getState(state) ?? DecorationSet.empty,
          },
        }),
      ];
    },
  });
}
