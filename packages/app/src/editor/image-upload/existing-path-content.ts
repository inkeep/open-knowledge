import { wikiLinkHoldsTarget } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { isExternalHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { encodeHrefPath } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { wikiLinkTargetForPage } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import type { JSONContent } from '@tiptap/core';
import { getPageListCache } from '../page-list-cache.ts';
import { mediaSrcOfAssetPath } from '../utils/media-src.ts';
import {
  buildMediaJsxNodeData,
  fileCardHoldsPath,
  pickInsertShape,
  shortestImageRef,
  wikiEmbedHoldsPath,
} from './index.ts';

export type ExistingPathReference =
  | { kind: 'page'; documentPath: string }
  | { kind: 'file'; path: string };

type InsertKind = ReturnType<typeof pickInsertShape>['kind'];

export function existingPathInsertContent(
  reference: ExistingPathReference,
  fromDocumentPath: string,
  { slideDeck = false }: { slideDeck?: boolean } = {},
): JSONContent {
  const path = reference.kind === 'page' ? reference.documentPath : reference.path;
  const wikiTarget =
    reference.kind === 'page'
      ? wikiLinkTargetForPage(reference.documentPath, getPageListCache()?.pages ?? [])
      : reference.path;
  const resolvedSrc = `/${path}`;
  const shape = pickInsertShape(path).kind;
  const kind = insertKindFor(
    slideDeck && (shape === 'jsx-video' || shape === 'jsx-audio') ? 'wikiembed' : shape,
    wikiTarget,
    fromDocumentPath,
  );
  switch (kind) {
    case 'wiki-link':
      return {
        type: 'wikiLink',
        attrs: { target: wikiTarget, alias: null, anchor: null },
      };
    case 'jsx-img':
      return slideDeck
        ? { type: 'image', attrs: { src: mediaSrcOfAssetPath(path), alt: fileStem(path) } }
        : buildMediaJsxNodeData(kind, mediaSrcOfAssetPath(path));
    case 'jsx-video':
    case 'jsx-audio':
      return buildMediaJsxNodeData(kind, mediaSrcOfAssetPath(path));
    case 'jsx-file':
      return {
        type: 'jsxComponent',
        attrs: {
          componentName: 'WikiEmbedFile',
          kind: 'element',
          attributes: [],
          sourceRaw: '',
          sourceDirty: true,
          props: { src: resolvedSrc, target: path, alias: null, anchor: null, size: null },
        },
      };
    case 'wikiembed':
      return {
        type: 'wikiLinkEmbed',
        attrs: { target: path, alias: null, anchor: null, resolvedSrc },
      };
    case 'markdown-link':
      return {
        type: 'text',
        text: basename(wikiTarget),
        marks: [
          {
            type: 'link',
            attrs: { href: encodeHrefPath(shortestImageRef(path, fromDocumentPath)) },
          },
        ],
      };
  }
}

function insertKindFor(kind: InsertKind, wikiTarget: string, fromDocumentPath: string): InsertKind {
  switch (kind) {
    case 'wiki-link':
      return wikiLinkHoldsTarget(wikiTarget) && !isExternalHref(wikiTarget)
        ? kind
        : 'markdown-link';
    case 'jsx-file':
      return fileCardHoldsPath(wikiTarget, fromDocumentPath) ? kind : 'markdown-link';
    case 'wikiembed':
      return wikiEmbedHoldsPath(wikiTarget) ? kind : 'markdown-link';
    case 'jsx-img':
    case 'jsx-video':
    case 'jsx-audio':
    case 'markdown-link':
      return kind;
  }
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function fileStem(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}
