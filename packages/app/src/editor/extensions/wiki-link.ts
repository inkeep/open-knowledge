import { WikiLink as BaseWikiLink } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { resolveWikiLinkTarget } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { NodeSelection } from '@tiptap/pm/state';
import { createElement } from 'react';
import { pushRoute } from '@/lib/app-route';
import { openExternalUrl } from '@/lib/external-link';
import { resolveLinkTargetIntent } from '../../components/link-target-intent';
import { hashFromAssetPath } from '../../lib/doc-hash';
import { getInteractionLayer } from '../interaction-layer-host';
import {
  openHashHrefInNewTab,
  openInternalHashHrefInNewTab,
  pushLinkedHashOnceListed,
  toInternalHashHref,
} from '../internal-link-helpers';
import {
  isLinkValidationVisible,
  subscribeToLinkValidationPolicy,
} from '../link-validation-policy';
import {
  getPageListCache,
  type PageListCacheSnapshot,
  pageListRefreshInFlightAttempt,
  subscribePageListCache,
  subscribePageListRefreshes,
  subscribePageListRefreshOutcomes,
} from '../page-list-cache';
import { isSafeNavigationUrl } from '../safe-navigation-url';
import { claimSingleFileLinkClick } from '../single-file-link-click';
import {
  isInMissingLinkBubbleMenu,
  repositionMissingLinkBubbleMenu,
} from './missing-wiki-link-bubble-menu';
import { WikiLinkPropPanel } from './WikiLinkPropPanel';
import { getWikiLinkResolutionCandidates, resolveWikiLinkAssetTarget } from './wiki-link-helpers';
import { configureWikiLinkSuggestion, wikiLinkSuggestionKey } from './wiki-link-suggestion';

export function resolveWikiLinkIntent(target: string, cache: PageListCacheSnapshot | null) {
  return resolveLinkTargetIntent(target, {
    pages: cache?.pages ?? new Set<string>(),
    folderPaths: cache?.folderPaths ?? new Set<string>(),
    pagesBySlug: cache?.pagesBySlug,
    pagesByBasename: cache?.pagesByBasename,
    fallbackTargets: getWikiLinkResolutionCandidates(target),
  });
}

let __wikiLinkNodeIdCounter = 0;

function nextWikiLinkNodeId(): string {
  return `wiki-link-${++__wikiLinkNodeIdCounter}`;
}

function __resetWikiLinkNodeIdCounterForTests(): void {
  __wikiLinkNodeIdCounter = 0;
}

function buildWikiLinkChipDom(params: {
  nodeId: string;
  target: string;
  alias: string | null;
  anchor: string | null;
  doc?: Pick<Document, 'createElement' | 'createTextNode'>;
}): HTMLElement {
  const docImpl: Pick<Document, 'createElement' | 'createTextNode'> =
    params.doc ??
    (typeof document !== 'undefined'
      ? document
      : ({
          createElement: null as never,
          createTextNode: null as never,
        } as never));

  const dom = docImpl.createElement('span') as HTMLElement;
  dom.setAttribute('data-wiki-link', '');
  dom.setAttribute('data-node-id', params.nodeId);
  dom.setAttribute('data-target', params.target);
  dom.setAttribute('data-alias', params.alias ?? '');
  dom.setAttribute('data-anchor', params.anchor ?? '');
  dom.setAttribute('contenteditable', 'false');
  dom.setAttribute('role', 'button');
  dom.setAttribute('tabindex', '0');
  dom.setAttribute(
    'aria-label',
    `Wiki link: ${params.target}${params.anchor ? `#${params.anchor}` : ''}`,
  );
  dom.classList.add('wiki-link-chip');
  dom.style.touchAction = 'manipulation';

  const labelText = params.alias ?? `${params.target}${params.anchor ? `#${params.anchor}` : ''}`;
  const labelNode = docImpl.createTextNode(labelText);
  dom.appendChild(labelNode);

  return dom;
}

const resolutionStates = new WeakMap<PageListCacheSnapshot, Map<string, string | null>>();
const RESOLUTION_CACHE_LIMIT = 512;

export function getWikiLinkResolutionState(
  target: string,
  anchor: string | null,
  cache: PageListCacheSnapshot | null,
): string | null {
  if (!cache) return computeWikiLinkResolutionState(target, anchor, cache);
  let states = resolutionStates.get(cache);
  if (!states) {
    states = new Map();
    resolutionStates.set(cache, states);
  }
  const key = JSON.stringify([target, anchor, isLinkValidationVisible()]);
  const cached = states.get(key);
  if (cached !== undefined) return cached;
  const state = computeWikiLinkResolutionState(target, anchor, cache);
  if (states.size >= RESOLUTION_CACHE_LIMIT) states.clear();
  states.set(key, state);
  return state;
}

function computeWikiLinkResolutionState(
  target: string,
  anchor: string | null,
  cache: PageListCacheSnapshot | null,
): string | null {
  if (!target) return null;
  const classified = resolveWikiLinkTarget(target, anchor, cache ?? new Set<string>());
  if (!classified) return null;
  if (classified.kind === 'external') return 'external';
  if (!cache) return 'loading';
  if (classified.kind === 'asset') {
    if (cache.assetPaths === undefined && cache.filePaths === undefined) return 'asset';
    return resolveWikiLinkAssetTarget(
      classified.url,
      cache.assetPaths ?? new Set(),
      cache.filePaths,
    )
      ? 'asset'
      : isLinkValidationVisible()
        ? 'unresolved'
        : null;
  }
  const intent = resolveWikiLinkIntent(target, cache);
  if (intent.kind !== 'create') return intent.displayState;
  return isLinkValidationVisible() ? 'unresolved' : null;
}

function syncWikiLinkResolutionState(dom: HTMLElement, state: string | null): void {
  const next = state ?? '';
  if (dom.getAttribute('data-resolution-state') === next) return;
  if (!next) {
    dom.removeAttribute('data-resolution-state');
    return;
  }
  dom.setAttribute('data-resolution-state', next);
}

export const WikiLink = BaseWikiLink.extend<{ docName: string }>({
  priority: 200,

  addOptions() {
    return {
      ...this.parent?.(),
      docName: '',
    };
  },

  addNodeView() {
    const noteDocName = this.options.docName;
    return ({ editor, node, getPos }) => {
      const nodeId = nextWikiLinkNodeId();
      const target = String(node.attrs.target ?? '');
      const alias = node.attrs.alias != null ? String(node.attrs.alias) : null;
      const anchor = node.attrs.anchor != null ? String(node.attrs.anchor) : null;
      const dom = buildWikiLinkChipDom({ nodeId, target, alias, anchor });

      let currentNode = node;

      const refreshResolutionState = () => {
        const liveTarget = String(currentNode.attrs.target ?? '');
        const liveAnchor =
          currentNode.attrs.anchor != null ? String(currentNode.attrs.anchor) : null;
        const snapshot = getPageListCache();
        syncWikiLinkResolutionState(
          dom,
          getWikiLinkResolutionState(liveTarget, liveAnchor, snapshot),
        );
      };
      refreshResolutionState();

      const safeGetPos = (): number | undefined => {
        const pos = getPos();
        return typeof pos === 'number' ? pos : undefined;
      };

      const layer = getInteractionLayer(editor);
      if (import.meta.env.DEV) {
        Object.defineProperty(dom, '__qa019ActiveInteractionNode', {
          get: () => layer.getActiveNode(),
        });
      }
      let pendingClickDocument: Document | null = null;
      let pendingActivation: {
        target: string;
        anchor: string | null;
      } | null = null;

      const clearPendingActivation = (): void => {
        pendingActivation = null;
        pendingClickDocument?.removeEventListener('pointerdown', cancelPendingActivation, true);
        pendingClickDocument?.removeEventListener('keydown', cancelPendingActivation, true);
        pendingClickDocument = null;
      };

      const cancelPendingActivation = (): void => {
        clearPendingActivation();
      };

      const activateWithCache = (
        activation: {
          target: string;
          anchor: string | null;
          newTab: boolean;
          newWindow: boolean;
        },
        cache: PageListCacheSnapshot | null,
      ): boolean => {
        const classified = resolveWikiLinkTarget(
          activation.target,
          activation.anchor,
          cache ?? new Set<string>(),
        );
        if (!classified) return false;
        if (classified.kind === 'doc') {
          if (cache === null) return false;
          const intent = resolveWikiLinkIntent(activation.target, cache);
          if (intent.kind === 'create') return false;
          const targetDocName =
            intent.kind === 'navigate' ? intent.hashDocName : classified.docName;
          if (activation.newTab) {
            openInternalHashHrefInNewTab({
              docName: targetDocName,
              anchor: classified.anchor,
            });
          } else {
            void pushLinkedHashOnceListed(targetDocName, () =>
              toInternalHashHref({ docName: targetDocName, anchor: classified.anchor }),
            );
          }
          return true;
        }
        if (classified.kind === 'asset') {
          const assetPath =
            resolveWikiLinkAssetTarget(
              classified.url,
              cache?.assetPaths ?? new Set<string>(),
              cache?.filePaths,
            ) ?? classified.url.replace(/^\//, '');
          if (activation.newTab) {
            openHashHrefInNewTab(hashFromAssetPath(assetPath));
          } else {
            pushRoute(hashFromAssetPath(assetPath));
          }
          return true;
        }
        if (!isSafeNavigationUrl(classified.url)) return false;
        openExternalUrl(classified.url, { newWindow: activation.newWindow });
        return true;
      };

      const replayPendingActivation = (cache: PageListCacheSnapshot): void => {
        const activation = pendingActivation;
        if (activation === null) return;
        clearPendingActivation();
        activateWithCache({ ...activation, newTab: false, newWindow: false }, cache);
      };

      const unsubscribePageListCache = subscribePageListCache(refreshResolutionState);
      const unsubscribePageListRefreshes = subscribePageListRefreshes(({ snapshot }) => {
        replayPendingActivation(snapshot);
      });
      const unsubscribePageListRefreshOutcomes = subscribePageListRefreshOutcomes(() => {
        const activation = pendingActivation;
        if (activation === null || pageListRefreshInFlightAttempt() !== null) return;
        clearPendingActivation();
      });
      const unsubscribePolicy = subscribeToLinkValidationPolicy(refreshResolutionState);

      const handlePrimary = ({
        newTab,
        newWindow = newTab,
        repeat,
      }: {
        newTab: boolean;
        newWindow?: boolean;
        repeat: boolean;
      }): boolean => {
        clearPendingActivation();
        const live = currentNode.attrs;
        const liveTarget = typeof live.target === 'string' ? live.target : '';
        if (!liveTarget) return false;
        const singleFileClick = claimSingleFileLinkClick(
          { text: liveTarget, kind: 'wiki' },
          noteDocName,
          { repeat },
        );
        if (singleFileClick !== null) return singleFileClick;
        const liveAnchor = typeof live.anchor === 'string' ? live.anchor : null;
        const cache = getPageListCache();
        const activation = { target: liveTarget, anchor: liveAnchor, newTab, newWindow };
        const classified = resolveWikiLinkTarget(
          liveTarget,
          liveAnchor,
          cache ?? new Set<string>(),
        );
        const needsCache =
          classified?.kind === 'doc' || (classified?.kind === 'asset' && classified.literal);
        if (cache !== null || !needsCache) {
          if (activateWithCache(activation, cache)) return true;
        }
        if (!needsCache || newTab || pageListRefreshInFlightAttempt() === null) return false;
        pendingActivation = { target: liveTarget, anchor: liveAnchor };
        pendingClickDocument = dom.ownerDocument;
        pendingClickDocument.addEventListener('pointerdown', cancelPendingActivation, true);
        pendingClickDocument.addEventListener('keydown', cancelPendingActivation, true);
        return false;
      };
      layer.register({
        type: 'wikiLink',
        nodeId,
        getPos: safeGetPos,
        controls: {
          propPanel: (ctx) =>
            createElement(WikiLinkPropPanel, {
              editor,
              nodeId: ctx.nodeId,
              getPos: safeGetPos,
              onClose: ctx.deactivate,
              onNavigate: (newTab: boolean, repeat: boolean, newWindow?: boolean) =>
                handlePrimary({ newTab, newWindow, repeat }),
            }),
        },
        handlePrimary,
        onDismiss: () => {
          const { selection } = editor.state;
          if (selection instanceof NodeSelection && selection.from === safeGetPos()) {
            editor.commands.setTextSelection(selection.to);
          }
        },
        ownsElement: (element) => isInMissingLinkBubbleMenu(editor, nodeId, element),
        onClickActivation: () => repositionMissingLinkBubbleMenu(editor),
      });

      return {
        dom,
        ignoreMutation: () => true,
        update: (updatedNode) => {
          if (updatedNode.type.name !== 'wikiLink') return false;
          const newTarget = String(updatedNode.attrs.target ?? '');
          const newAlias = updatedNode.attrs.alias != null ? String(updatedNode.attrs.alias) : null;
          const newAnchor =
            updatedNode.attrs.anchor != null ? String(updatedNode.attrs.anchor) : null;
          if (
            pendingActivation !== null &&
            (pendingActivation.target !== newTarget || pendingActivation.anchor !== newAnchor)
          ) {
            clearPendingActivation();
          }
          currentNode = updatedNode;
          dom.setAttribute('data-target', newTarget);
          dom.setAttribute('data-alias', newAlias ?? '');
          dom.setAttribute('data-anchor', newAnchor ?? '');
          dom.setAttribute(
            'aria-label',
            `Wiki link: ${newTarget}${newAnchor ? `#${newAnchor}` : ''}`,
          );
          const labelText = newAlias ?? `${newTarget}${newAnchor ? `#${newAnchor}` : ''}`;
          const lastChild = dom.lastChild;
          if (lastChild && lastChild.nodeType === 3) {
            lastChild.nodeValue = labelText;
          } else {
            dom.appendChild(dom.ownerDocument.createTextNode(labelText));
          }
          refreshResolutionState();
          return true;
        },
        destroy: () => {
          clearPendingActivation();
          layer.deregister(nodeId);
          unsubscribePageListCache();
          unsubscribePageListRefreshes();
          unsubscribePageListRefreshOutcomes();
          unsubscribePolicy();
        },
      };
    };
  },

  addKeyboardShortcuts() {
    return {
      Backspace: () => {
        // WARN: Reads @tiptap/suggestion internal state — verify shape on upgrades.
        const pluginState = wikiLinkSuggestionKey.getState(this.editor.state) as
          | { active: boolean }
          | undefined;
        if (pluginState?.active) return false;

        const { selection } = this.editor.state;
        if (!selection.empty) return false;

        const nodeBefore = selection.$from.nodeBefore;
        if (nodeBefore?.type.name === 'wikiLink') {
          const { state, view } = this.editor;
          view.dispatch(state.tr.delete(selection.from - nodeBefore.nodeSize, selection.from));
          return true;
        }
        return false;
      },
      Delete: () => {
        const pluginState = wikiLinkSuggestionKey.getState(this.editor.state) as
          | { active: boolean }
          | undefined;
        if (pluginState?.active) return false;

        const { selection } = this.editor.state;
        if (!selection.empty) return false;

        const nodeAfter = selection.$from.nodeAfter;
        if (nodeAfter?.type.name === 'wikiLink') {
          const { state, view } = this.editor;
          view.dispatch(state.tr.delete(selection.from, selection.from + nodeAfter.nodeSize));
          return true;
        }
        return false;
      },
    };
  },

  addProseMirrorPlugins() {
    return [configureWikiLinkSuggestion(this.editor)];
  },
});
