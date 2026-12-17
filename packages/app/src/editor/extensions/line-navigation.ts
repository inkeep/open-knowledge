import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Extension } from '@tiptap/core';
import { Plugin, TextSelection } from '@tiptap/pm/state';
import { LINT_NAV_EVENT, type LintNavDetail } from '@/editor/lint-nav';
import { clearPendingSourceNavigation } from '@/editor/source-editor-navigation';
import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { blockIndexForLine, comparableChildCount, computeSourceBlockSpans } from '../block-spans';
import { runScrollNavigation } from '../scroll-restore-coordination';

interface LineNavigationOptions {
  documentPath: string;
  getSource?: () => string;
}

export const LineNavigation = Extension.create<LineNavigationOptions>({
  name: 'lineNavigation',

  addOptions() {
    return { documentPath: '', getSource: undefined };
  },

  addProseMirrorPlugins() {
    const { documentPath, getSource } = this.options;
    const md = new MarkdownManager({ extensions: coreExtensions });

    return [
      new Plugin({
        view(view) {
          function scrollToLine(detail: LintNavDetail): boolean {
            if (!view.dom.isConnected || view.dom.offsetParent === null) return false;
            const source = getSource?.() ?? md.serialize(view.state.doc.toJSON());
            const { spans, fmLineCount } = computeSourceBlockSpans(source, md);
            if (spans.length !== comparableChildCount(view.state.doc)) return false;
            if (fmLineCount > 0 && detail.line <= fmLineCount) return false;
            const index = blockIndexForLine(spans, detail.line);
            if (index === null) return false;
            let blockOffset = -1;
            view.state.doc.forEach((_node, offset, i) => {
              if (i === index) blockOffset = offset;
            });
            if (blockOffset < 0) return false;
            return runScrollNavigation(documentPath, 'problems-row', () => {
              view.dispatch(
                view.state.tr.setSelection(
                  TextSelection.near(view.state.doc.resolve(blockOffset + 1)),
                ),
              );
              view.focus();
              const blockDom = view.nodeDOM(blockOffset);
              if (blockDom instanceof HTMLElement) {
                blockDom.scrollIntoView({ behavior: smoothScrollBehavior(), block: 'start' });
              }
            });
          }

          function onLintNav(event: Event) {
            const detail = (event as CustomEvent<LintNavDetail>).detail;
            if (!detail || detail.documentPath !== documentPath) return;
            if (scrollToLine(detail)) {
              clearPendingSourceNavigation(documentPath);
              detail.onNavigated?.(view.dom);
            }
          }

          window.addEventListener(LINT_NAV_EVENT, onLintNav);
          return {
            destroy() {
              window.removeEventListener(LINT_NAV_EVENT, onLintNav);
            },
          };
        },
      }),
    ];
  },
});
