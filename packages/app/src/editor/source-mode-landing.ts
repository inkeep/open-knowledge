import { EditorView } from '@codemirror/view';
import type * as Y from 'yjs';
import { getEditorForDoc } from './active-editor';
import { type LandingHandle, startLanding } from './landing-controller';
import {
  findScrollContainer,
  getSharedResolver,
  resolveSourceLandingTarget,
  safeCoordsAtPos,
  sourceTargetMetrics,
} from './mode-switch-landing';
import { flashSourceLanding } from './plugins/landing-flash-source';
import { registerLandingScrollOwner } from './scroll-restore-coordination';
import {
  clearPendingSourceNavigation,
  type SelectionOffsetNavigation,
} from './source-editor-navigation';
import type { EditorModeValue } from './use-editor-mode';
import { getEditorView } from './utils/get-editor-view';

export function startSourceLanding(params: {
  view: EditorView;
  documentPath: string;
  navigation: SelectionOffsetNavigation;
  ydoc: Y.Doc;
  transition?: { from: EditorModeValue; to: EditorModeValue };
}): LandingHandle | null {
  const { view, documentPath, navigation, ydoc, transition } = params;
  const wysiwygEditor = getEditorForDoc(documentPath);
  const pmDoc = wysiwygEditor ? getEditorView(wysiwygEditor)?.state.doc : undefined;
  if (!pmDoc) return null;
  const resolved = resolveSourceLandingTarget(navigation, {
    source: view.state.doc.toString(),
    pmDoc,
    ydoc,
    resolver: getSharedResolver(),
  });
  if (!resolved) return null;
  const container = findScrollContainer();
  if (!container) return null;
  const target = resolved;
  const isJump = navigation.intent === 'jump';
  const landingOffset = isJump ? target.point : target.blockStart;
  view.dispatch({ effects: EditorView.scrollIntoView(landingOffset, { y: 'start' }) });

  let cancelled = false;
  let handle: LandingHandle | null = null;
  const pendingOwner = registerLandingScrollOwner(documentPath, {
    yieldsToNavigation: !isJump,
    supersede: () => {
      cancelled = true;
      pendingOwner.release();
    },
  });
  const MAX_RENDER_FRAMES = 8;
  const beginWhenRendered = (attempt: number): void => {
    if (cancelled) return;
    if (safeCoordsAtPos(view, landingOffset) === null && attempt < MAX_RENDER_FRAMES) {
      requestAnimationFrame(() => beginWhenRendered(attempt + 1));
      return;
    }
    try {
      if (isJump) {
        view.dispatch({ selection: { anchor: landingOffset } });
        view.focus();
      }
    } finally {
      pendingOwner.release();
    }
    handle = startLanding({
      documentPath,
      container,
      contentColumn: view.contentDOM,
      measureTarget: () => sourceTargetMetrics(view, container, landingOffset),
      placement: isJump ? 'center' : 'top',
      intent: isJump ? 'jump' : 'toggle',
      grade: target.confidence,
      landedMode: 'source',
      transition,
      onOutcome: isJump
        ? (outcome) => {
            if (outcome.status === 'landed') {
              flashSourceLanding(view, target.blockStart, target.blockEnd, target.confidence);
            }
          }
        : undefined,
      onDiscardQueuedTarget: () => clearPendingSourceNavigation(documentPath),
    });
  };
  beginWhenRendered(0);
  return {
    cancel: (reason) => {
      cancelled = true;
      pendingOwner.release();
      handle?.cancel(reason);
    },
  };
}
