import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { DOCUMENT_SCROLL_HOST_SELECTOR } from '@/editor/document-scrollports';
import {
  claimScrollerForNavigation,
  registerLandingScrollOwner,
} from '@/editor/scroll-restore-coordination';
import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { getEditorPath } from './doc-context';

const FOOTNOTE_HREF_RE = /^#fn(?:ref)?-/;

function missedDefinitionScrollTop(pane: Element, definition: HTMLElement): number | undefined {
  if (pane.clientHeight === 0 || definition.getClientRects().length === 0) return;
  const paneTop = pane.getBoundingClientRect().top + pane.clientTop;
  const definitionTop = definition.getBoundingClientRect().top;
  const style = getComputedStyle(pane);
  const visibleTop = paneTop + (Number.parseFloat(style.scrollPaddingTop) || 0);
  const visibleBottom =
    paneTop + pane.clientHeight - (Number.parseFloat(style.scrollPaddingBottom) || 0);
  if (Math.round(definitionTop - visibleTop) >= 0 && definitionTop < visibleBottom) return;
  const margin = Number.parseFloat(getComputedStyle(definition).scrollMarginTop);
  return Math.floor(pane.scrollTop + definitionTop - visibleTop - margin);
}

function scrollToDefinition(pane: Element, top: number): unknown {
  return pane.scrollTo({ top, behavior: smoothScrollBehavior() });
}

export const FootnoteAnchorScroll = Extension.create({
  name: 'footnoteAnchorScroll',

  addProseMirrorPlugins() {
    const editor = this.editor;
    let cancelPending: (() => void) | undefined;
    return [
      new Plugin({
        view: () => ({ destroy: () => cancelPending?.() }),
        props: {
          handleDOMEvents: {
            click(view, event) {
              const target = event.target;
              if (!(target instanceof Element)) return false;
              const anchor = target.closest('a[href^="#fn"]');
              if (!(anchor instanceof HTMLAnchorElement)) return false;
              const href = anchor.getAttribute('href') ?? '';
              if (!FOOTNOTE_HREF_RE.test(href)) return false;
              cancelPending?.();
              const targetId = href.slice(1);
              event.preventDefault();
              const doc = view.dom.ownerDocument;
              const forward = href.startsWith('#fn-');
              const selector = `#${CSS.escape(targetId)}`;
              const definition = forward
                ? view.dom.querySelector<HTMLElement>(selector)
                : doc.getElementById(targetId);
              if (!definition) return true;
              const pane = forward ? view.dom.closest(DOCUMENT_SCROLL_HOST_SELECTOR) : null;
              const documentPath = pane ? getEditorPath(editor) : null;
              if (documentPath && !claimScrollerForNavigation(documentPath, 'footnote'))
                return true;
              const result: unknown = definition.scrollIntoView({
                behavior: smoothScrollBehavior(),
                block: 'start',
              });
              if (!pane || !(result instanceof Promise)) return true;

              const route = currentRoute();
              const attempt = new AbortController();
              const pendingDiagramHeights = new Map<Element, number>();
              let recoveryFinished = false;
              let diagramLayoutChanged = false;
              const cancel = () => {
                if (cancelPending !== cancel) return;
                cancelPending = undefined;
                attempt.abort();
                diagramObserver.disconnect();
                unsubscribeRoute();
                owner?.release();
              };
              const isCurrent = () =>
                currentRoute() === route &&
                getEditorPath(editor) === documentPath &&
                view.dom.closest(DOCUMENT_SCROLL_HOST_SELECTOR) === pane &&
                view.dom.querySelector(selector) === definition;
              const precedesDefinition = (diagram: Element) =>
                view.dom.contains(diagram) &&
                Boolean(
                  diagram.compareDocumentPosition(definition) & Node.DOCUMENT_POSITION_FOLLOWING,
                );
              const settle = () => {
                if (attempt.signal.aborted || !recoveryFinished) return;
                if (!isCurrent()) {
                  cancel();
                  return;
                }
                for (const [diagram, previousHeight] of pendingDiagramHeights) {
                  const precedes = precedesDefinition(diagram);
                  if (precedes && diagram.classList.contains('mermaid-rendering')) continue;
                  pendingDiagramHeights.delete(diagram);
                  if (
                    precedes &&
                    diagram.matches('.mermaid-ready, .mermaid-error') &&
                    diagram.getBoundingClientRect().height !== previousHeight
                  ) {
                    diagramLayoutChanged = true;
                  }
                }
                if (pendingDiagramHeights.size > 0) return;
                const correctionTop = diagramLayoutChanged
                  ? missedDefinitionScrollTop(pane, definition)
                  : undefined;
                cancel();
                if (correctionTop !== undefined) scrollToDefinition(pane, correctionTop);
              };
              const diagramObserver = new MutationObserver(settle);
              cancelPending = cancel;
              const unsubscribeRoute = subscribeRoute(cancel);
              const owner = documentPath
                ? registerLandingScrollOwner(documentPath, {
                    yieldsToNavigation: true,
                    yieldsToNewLanding: true,
                    supersede: cancel,
                  })
                : undefined;
              const options = { signal: attempt.signal, capture: true, passive: true };
              const onInput = (input: Event) => {
                if (input.isTrusted) cancel();
              };
              for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown', 'click']) {
                doc.addEventListener(type, onInput, options);
              }
              void result.then(() => {
                if (attempt.signal.aborted) return;
                if (!isCurrent()) {
                  cancel();
                  return;
                }
                const correctionTop = missedDefinitionScrollTop(pane, definition);
                const recovery =
                  correctionTop === undefined ? undefined : scrollToDefinition(pane, correctionTop);
                for (const diagram of view.dom.querySelectorAll(
                  '.mermaid-rendering[data-component-type="mermaid"]',
                )) {
                  if (precedesDefinition(diagram)) {
                    pendingDiagramHeights.set(diagram, diagram.getBoundingClientRect().height);
                  }
                }
                if (pendingDiagramHeights.size === 0) {
                  cancel();
                  return;
                }
                diagramObserver.observe(view.dom, {
                  subtree: true,
                  childList: true,
                  attributeFilter: ['class'],
                });
                void Promise.resolve(recovery).then(() => {
                  recoveryFinished = true;
                  settle();
                }, cancel);
              }, cancel);
              return true;
            },
          },
        },
      }),
    ];
  },
});
