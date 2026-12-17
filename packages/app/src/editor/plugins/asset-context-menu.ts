import { IMAGE_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import type { LoneFileLinkRequest } from '@inkeep/openknowledge-core/shell-bridge';
import {
  extractAssetExtension,
  extractAssetPathExtension,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { resolveWikiLinkTarget } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import type { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { ReactRenderer } from '@tiptap/react';
import { documentPathForNavigationTarget } from '@/components/navigation-targets';
import { hasLocalFs } from '@/lib/brain-capabilities';
import { subscribeSyncedFolderActive, syncedFolderActive } from '@/lib/synced-folder';
import {
  BARE_HTML_IMAGE_RENDER_CLASS,
  findRenderableBareHtmlImages,
} from '../extensions/bare-html-image-decoration';
import { resolveImageReferenceHref } from '../extensions/ImageReferenceView';
import { resolveWikiLinkIntent } from '../extensions/wiki-link';
import { getInteractionLayer } from '../interaction-layer-host';
import { getPageListCache } from '../page-list-cache';
import { folderFileLink, openLinkedFile } from '../single-file-link-click';
import { effectiveWikiEmbedSrc } from '../wiki-embed-target';
import {
  AssetContextMenu,
  type AssetContextMenuProps,
  type AssetContextMenuRequest,
} from './AssetContextMenu';

export type ContextMenuTarget =
  | { readonly kind: 'asset' | 'image'; readonly relPath: string; readonly title: string }
  | {
      readonly kind: 'wiki-link';
      readonly relPath: string;
      readonly title: string;
      readonly documentPath: string | null;
    };

interface AssetReference {
  readonly ref: unknown;
  readonly literal: boolean;
  readonly kind: 'image' | 'asset';
}

const JSX_MEDIA_COMPONENTS: ReadonlyMap<
  string,
  { readonly literal: boolean; readonly kind: 'image' | 'asset' }
> = new Map([
  ['img', { literal: false, kind: 'image' }],
  ['CommonMarkImage', { literal: false, kind: 'image' }],
  ['WikiEmbedImage', { literal: true, kind: 'image' }],
  ['File', { literal: false, kind: 'asset' }],
  ['WikiEmbedFile', { literal: true, kind: 'asset' }],
]);

function assetReferenceOf(
  node: PmNode,
  sourceDocumentPath: string,
  doc: PmNode | undefined,
): AssetReference | null {
  const { attrs } = node;
  switch (node.type.name) {
    case 'image':
      return { ref: attrs.src, literal: false, kind: 'image' };
    case 'imageReference': {
      const identifier: unknown = attrs.identifier;
      if (doc === undefined || typeof identifier !== 'string') return null;
      return { ref: resolveImageReferenceHref(doc, identifier), literal: false, kind: 'image' };
    }
    case 'jsxComponent':
    case 'jsxInline': {
      const media = JSX_MEDIA_COMPONENTS.get(attrs.componentName);
      if (media === undefined) return null;
      return {
        ref: effectiveWikiEmbedSrc(
          attrs.componentName,
          attrs.props ?? {},
          sourceDocumentPath,
          getPageListCache(),
        ),
        ...media,
      };
    }
    case 'wikiLinkEmbed': {
      const target: unknown = attrs.target;
      const extension = typeof target === 'string' ? extractAssetExtension(target) : null;
      return {
        ref: attrs.resolvedSrc ?? target,
        literal: true,
        kind: extension !== null && IMAGE_EXTENSIONS.has(extension) ? 'image' : 'asset',
      };
    }
    default:
      return null;
  }
}

function classifyAssetReference(
  reference: AssetReference | null,
  sourceDocumentPath: string,
): ContextMenuTarget | null {
  if (reference === null || typeof reference.ref !== 'string') return null;
  const relPath = resolveAssetBrainPath(reference.ref, sourceDocumentPath, {
    literal: reference.literal,
  });
  if (relPath === null) return null;
  const extension = extractAssetPathExtension(relPath);
  if (extension === null || extension === 'md' || extension === 'mdx') return null;
  return { kind: reference.kind, relPath, title: relPath.split('/').pop() ?? relPath };
}

function linkedDocumentPath(target: string): string | null {
  const cache = getPageListCache();
  if (cache === null || resolveWikiLinkTarget(target, null, cache)?.kind !== 'doc') return null;
  const intent = resolveWikiLinkIntent(target, cache);
  return intent.kind === 'create' ? null : documentPathForNavigationTarget(intent.resolvedTarget);
}

export function classifyContextMenuTarget(
  node: PmNode,
  sourceDocumentPath: string,
  doc?: PmNode,
): ContextMenuTarget | null {
  if (node.type.name === 'wikiLink') {
    const target: unknown = node.attrs.target;
    if (typeof target !== 'string' || target === '') return null;
    const documentPath = linkedDocumentPath(target);
    return { kind: 'wiki-link', relPath: documentPath ?? target, title: target, documentPath };
  }
  return classifyAssetReference(
    assetReferenceOf(node, sourceDocumentPath, doc),
    sourceDocumentPath,
  );
}

function bareHtmlImageTargetAt(
  view: EditorView,
  widget: Element,
  sourceDocumentPath: string,
): ContextMenuTarget | null {
  const from = view.posAtDOM(widget, 0);
  const image = findRenderableBareHtmlImages(view.state.doc, sourceDocumentPath).find(
    (candidate) => candidate.from === from,
  );
  if (image === undefined) return null;
  return classifyAssetReference(
    { ref: image.props.src, literal: false, kind: 'image' },
    sourceDocumentPath,
  );
}

const ASSET_SURFACE_SELECTOR = 'img, a[href], [data-wiki-embed], [data-wiki-link]';

function ownerPosOf(view: EditorView, surface: Element): number | null {
  const pos = view.posAtDOM(surface, 0);
  const $pos = view.state.doc.resolve(pos);
  const candidates: number[] = [];
  if ($pos.nodeAfter) candidates.push(pos);
  if ($pos.nodeBefore) candidates.push(pos - $pos.nodeBefore.nodeSize);
  for (let depth = $pos.depth; depth >= 1; depth -= 1) candidates.push($pos.before(depth));
  return candidates.find((candidate) => view.nodeDOM(candidate)?.contains(surface)) ?? null;
}

function contextMenuTargetAt(
  view: EditorView,
  element: Element,
  sourceDocumentPath: string,
): ContextMenuTarget | null {
  const surface = element.closest(ASSET_SURFACE_SELECTOR);
  if (surface === null || !view.dom.contains(surface)) return null;
  const bareHtmlImage = surface.closest(`.${BARE_HTML_IMAGE_RENDER_CLASS}`);
  if (bareHtmlImage !== null && view.dom.contains(bareHtmlImage)) {
    return bareHtmlImageTargetAt(view, bareHtmlImage, sourceDocumentPath);
  }
  const owner = ownerPosOf(view, surface);
  if (owner === null) return null;
  const node = view.state.doc.nodeAt(owner);
  return node === null ? null : classifyContextMenuTarget(node, sourceDocumentPath, view.state.doc);
}

export type ContextMenuRoute =
  | { readonly kind: 'native'; readonly bridge: NonNullable<Window['okDesktop']> }
  | { readonly kind: 'in-app' }
  | { readonly kind: 'none' };

// WARN: localFs gate mirrors dispatchAssetClick in asset-dispatch/dispatcher.ts, fileLinkOpener in editor/file-url-link-click.ts and main's ok:shell:* asset handlers; main's file-link handler also opens Markdown files from any window but keeps openPath and reveal to windows that show files on this computer.
export function resolveContextMenuRoute(
  target: ContextMenuTarget,
  bridge: Window['okDesktop'],
  syncedFolder: boolean,
): ContextMenuRoute {
  if (bridge !== undefined && hasLocalFs({ okDesktop: bridge })) return { kind: 'native', bridge };
  if (target.kind === 'wiki-link' && (!syncedFolder || target.documentPath === null)) {
    return { kind: 'none' };
  }
  return { kind: 'in-app' };
}

function focusRestorer(editorView: EditorView, target: ContextMenuTarget): () => void {
  if (target.kind !== 'wiki-link') {
    const hadFocus = editorView.hasFocus();
    return () => {
      if (hadFocus && !editorView.isDestroyed) editorView.focus();
    };
  }
  const focused = editorView.root.activeElement;
  const focusedAtOpen =
    focused instanceof HTMLElement && editorView.dom.contains(focused) ? focused : null;
  return () => {
    if (focusedAtOpen === null || editorView.isDestroyed) return;
    if (focusedAtOpen !== editorView.dom && focusedAtOpen.isConnected) {
      focusedAtOpen.focus({ preventScroll: true });
      return;
    }
    editorView.focus();
  };
}

function singleFileLinkOf(target: ContextMenuTarget): LoneFileLinkRequest {
  return target.kind === 'wiki-link'
    ? { text: target.title, kind: 'wiki' }
    : folderFileLink(target.relPath);
}

const assetContextMenuKey = new PluginKey('asset-context-menu');

interface AssetContextMenuPluginOpts {
  readonly editor: Editor;
  readonly sourceDocumentPath: string;
}

export function createAssetContextMenuPlugin(opts: AssetContextMenuPluginOpts): Plugin {
  let menuOwnsPressInProgress = false;
  return new Plugin({
    key: assetContextMenuKey,
    props: {
      handleClick() {
        if (!menuOwnsPressInProgress) return false;
        menuOwnsPressInProgress = false;
        return true;
      },
    },
    view(editorView: EditorView) {
      let menu: ReactRenderer<unknown, AssetContextMenuProps> | null = null;
      let nextRequestId = 0;
      let openRequest: AssetContextMenuRequest | null = null;
      let releaseActivationHold: (() => void) | null = null;

      const setOpenRequest = (request: AssetContextMenuRequest | null) => {
        releaseActivationHold?.();
        releaseActivationHold =
          request?.target.kind === 'wiki-link'
            ? getInteractionLayer(opts.editor).holdActivation()
            : null;
        openRequest = request;
      };

      const onClose = (id: number) => {
        if (id !== openRequest?.id) return;
        setOpenRequest(null);
        menu?.updateProps({ request: null });
      };

      const closeMenuLeftWithoutEntries = () => {
        const shown = openRequest;
        if (shown === null || shown.target.kind !== 'wiki-link' || syncedFolderActive()) return;
        onClose(shown.id);
        shown.restoreFocus();
      };

      const openMenu = (request: AssetContextMenuRequest) => {
        if (request.target.kind === 'wiki-link') {
          menuOwnsPressInProgress = true;
        }
        setOpenRequest(request);
        if (menu === null) {
          const props: AssetContextMenuProps = { request, onClose };
          menu = new ReactRenderer(AssetContextMenu, { editor: opts.editor, props });
          document.body.appendChild(menu.element);
        } else {
          menu.updateProps({ request });
        }
      };

      const handler = (event: MouseEvent) => {
        if (!(event.target instanceof Element)) return;
        const target = contextMenuTargetAt(editorView, event.target, opts.sourceDocumentPath);
        if (target === null) return;
        const route = resolveContextMenuRoute(
          target,
          globalThis.window?.okDesktop,
          syncedFolderActive(),
        );
        switch (route.kind) {
          case 'none':
            return;
          case 'native':
            event.preventDefault();
            void route.bridge.shell
              .showAssetMenu({ relPath: target.relPath, title: target.title, kind: target.kind })
              .then((action) => {
                if (action === 'open-linked-file') void openLinkedFile(singleFileLinkOf(target));
              });
            return;
          case 'in-app': {
            event.preventDefault();
            nextRequestId += 1;
            openMenu({
              id: nextRequestId,
              x: event.clientX,
              y: event.clientY,
              target,
              restoreFocus: focusRestorer(editorView, target),
            });
            return;
          }
          default: {
            const exhaustive: never = route;
            return exhaustive;
          }
        }
      };

      const releasePressClaim = () => {
        menuOwnsPressInProgress = false;
      };

      editorView.dom.addEventListener('contextmenu', handler);
      editorView.dom.addEventListener('mousedown', releasePressClaim, true);
      const stopFollowingSyncedFolder = subscribeSyncedFolderActive(closeMenuLeftWithoutEntries);
      return {
        destroy() {
          stopFollowingSyncedFolder();
          editorView.dom.removeEventListener('contextmenu', handler);
          editorView.dom.removeEventListener('mousedown', releasePressClaim, true);
          setOpenRequest(null);
          menu?.destroy();
          menu = null;
        },
      };
    },
  });
}
