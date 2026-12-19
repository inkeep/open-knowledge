import {
  type AnchorContext,
  findQuoteRange,
} from '@inkeep/openknowledge-core/comments/anchor-search';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { t } from '@lingui/core/macro';
import type { Editor } from '@tiptap/core';
import { requestDocPanelTab } from '@/components/doc-panel-events';
import { getVisibleEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import { FULL_PAGE_CM_HOST_SELECTORS } from '@/editor/document-scrollports';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { hashFromDocPath, isSameHash, navigateToHash } from '@/lib/doc-hash';
import { toast } from '@/lib/toast';
import { COMMENT_REVEAL_WAIT_MS } from './reveal-timing';
import { scrollAnchorIntoView } from './scroll-to-anchor';
import { emitOpenThread, subscribeOpenThread } from './thread-bus';

const REVEAL_WAIT_MS = COMMENT_REVEAL_WAIT_MS;

const RETRY_MS = 80;

const SETTLE_MS = 1_500;

const INTENT_EVENTS = ['wheel', 'touchstart', 'mousedown', 'keydown'] as const;

const OTHER_DOCUMENT_VIEWS = [
  ...Object.values(FULL_PAGE_CM_HOST_SELECTORS),
  '[data-excalidraw-doc-editor]',
].join(', ');

function otherVisibleView(documentPath: string): HTMLElement | undefined {
  const host = document.querySelector(`[data-ok-activity-host="${CSS.escape(documentPath)}"]`);
  const views = host?.querySelectorAll<HTMLElement>(OTHER_DOCUMENT_VIEWS) ?? [];
  return [...views].find((view) => view.checkVisibility({ visibilityProperty: true }));
}

type CommentRevealInput = {
  documentPath: string;
  threadId: string;
  onDestinationComplete?: (target: HTMLElement) => void;
  onGiveUp?: () => void;
} & (
  | {
      path: DocumentPath;
      quote: string;
      context?: AnchorContext;
      revealInCurrentDocument?: never;
    }
  | {
      path?: never;
      quote?: never;
      context?: never;
      revealInCurrentDocument: (editor: Editor) => HTMLElement | null;
    }
);

export function revealComment(input: CommentRevealInput): void {
  const isCurrentDocument = input.revealInCurrentDocument !== undefined;
  let editorSeen = false;
  let found = false;
  let landedAt: number | null = null;
  let range: { from: number; to: number } | null = null;
  let sizeAtLastFind = -1;

  const openThread = (destination: HTMLElement | undefined): void => {
    landedAt = Date.now();
    emitOpenThread(input.threadId);
    if (destination) input.onDestinationComplete?.(destination);
  };

  const attempt = (): boolean => {
    const editor = getVisibleEditorForDoc(input.documentPath);
    if (input.quote === '') {
      if (landedAt !== null) return true;
      const view = editor ? getEditorView(editor)?.dom : otherVisibleView(input.documentPath);
      if (!editor && !view) return false;
      openThread(view);
      return true;
    }
    if (!editor || editor.isDestroyed) return false;
    if (input.revealInCurrentDocument !== undefined) {
      const destination = input.revealInCurrentDocument(editor);
      if (destination === null) return false;
      if (landedAt === null) {
        landedAt = Date.now();
        input.onDestinationComplete?.(destination);
      }
      return true;
    }
    editorSeen = true;
    const size = editor.state.doc.content.size;
    if (range === null || size !== sizeAtLastFind) {
      range = findQuoteRange(editor.state.doc, input.quote, input.context);
      sizeAtLastFind = size;
    }
    found = range !== null;
    if (!range) return false;
    if (!scrollAnchorIntoView(editor, () => range, input.documentPath, { instant: true }))
      return false;
    if (landedAt === null) openThread(getEditorView(editor)?.dom);
    return true;
  };

  if (input.revealInCurrentDocument === undefined) {
    requestDocPanelTab('comments');
    attempt();

    if (getVisibleEditorForDoc(input.documentPath) === null) {
      navigateToHash(hashFromDocPath(input.path));
    }
  }

  let settled = false;
  const stop = (): void => {
    if (settled) return;
    settled = true;
    if (landedAt === null) input.onGiveUp?.();
    unsubscribe();
    unsubscribeRoute();
    unsubscribeSelection?.();
    window.clearInterval(ticker);
    window.clearTimeout(deadline);
    for (const event of INTENT_EVENTS) window.removeEventListener(event, onIntent, true);
  };
  const onIntent = (): void => stop();
  const tick = (): void => {
    if (settled || !attempt() || landedAt === null) return;
    if (Date.now() - landedAt >= SETTLE_MS) stop();
  };
  const route = currentRoute();
  const unsubscribeRoute = subscribeRoute(() => {
    if (!isSameHash(currentRoute(), route)) stop();
  });
  const unsubscribe = subscribeEditorRegistry(tick);
  const unsubscribeSelection = isCurrentDocument ? subscribeOpenThread(stop) : undefined;
  const ticker = window.setInterval(tick, RETRY_MS);
  const deadline = window.setTimeout(() => {
    if (landedAt === null && !isCurrentDocument) {
      toast.show({
        title: !editorSeen
          ? t`That document didn't open in time. Try again once it has synced.`
          : found
            ? t`Couldn't scroll to that passage. Try again.`
            : t`Couldn't find that passage — the text it was on may have changed.`,
        tone: 'error',
      });
    }
    stop();
  }, REVEAL_WAIT_MS);
  for (const event of INTENT_EVENTS) window.addEventListener(event, onIntent, true);
  tick();
}
