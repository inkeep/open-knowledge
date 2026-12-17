import { useLayoutEffect } from 'react';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import {
  getFullPageCmEntryForDoc,
  subscribeFullPageCmViewRegistry,
} from '@/editor/full-page-cm-views';
import type { ProviderPool } from '@/editor/provider-pool';
import { getEditorView } from '@/editor/utils/get-editor-view';

const DESTINATION_FOCUS_DEADLINE_MS = 10_000;

const EDITOR_SURFACES = '.ProseMirror[contenteditable="true"], .cm-content[contenteditable="true"]';

export function focusDestinationEditor(
  scope: ParentNode,
  isDestination: (editor: HTMLElement) => boolean = () => true,
): boolean {
  for (const editor of scope.querySelectorAll<HTMLElement>(EDITOR_SURFACES)) {
    if (!isDestination(editor)) continue;
    if (editor.closest('[inert]') !== null || editor.getClientRects().length === 0) continue;
    if (getComputedStyle(editor).visibility === 'hidden') continue;
    editor.focus({ preventScroll: true });
    if (document.activeElement === editor) return true;
  }
  return false;
}

export function onDestinationFocusAbandoned(abandon: () => void): () => void {
  const deadline = window.setTimeout(abandon, DESTINATION_FOCUS_DEADLINE_MS);
  window.addEventListener('pointerdown', abandon, true);
  window.addEventListener('keydown', abandon, true);
  return () => {
    window.clearTimeout(deadline);
    window.removeEventListener('pointerdown', abandon, true);
    window.removeEventListener('keydown', abandon, true);
  };
}

function mainEditorFocusTarget(documentPath: string, focused: Element) {
  const visualTarget = () => {
    const editor = getEditorForDoc(documentPath);
    return editor ? getEditorView(editor)?.dom : undefined;
  };
  if (visualTarget() === focused) {
    return { read: visualTarget, subscribe: subscribeEditorRegistry };
  }

  const codeMirror = getFullPageCmEntryForDoc(documentPath);
  if (codeMirror?.view.contentDOM !== focused || codeMirror.host === 'mermaidDocEditor') {
    return null;
  }
  return {
    read: () => {
      const replacement = getFullPageCmEntryForDoc(documentPath);
      return replacement?.host === codeMirror.host ? replacement.view.contentDOM : undefined;
    },
    subscribe: subscribeFullPageCmViewRegistry,
  };
}

export function useEditorFocusAfterServerRestart(
  pool: ProviderPool | null,
  documentPath: string | undefined,
  scope: HTMLElement | undefined,
): void {
  useLayoutEffect(() => {
    if (!pool || !documentPath || !scope) return;

    let stopWaiting: (() => void) | undefined;
    const cancel = () => {
      stopWaiting?.();
      stopWaiting = undefined;
    };
    const unsubscribe = pool.onServerRestartRecoveryStart((documentPaths) => {
      cancel();
      if (!documentPaths.includes(documentPath) || !document.hasFocus()) return;
      const focused = document.activeElement;
      if (!focused?.matches(EDITOR_SURFACES) || !scope.contains(focused)) return;
      const target = mainEditorFocusTarget(documentPath, focused);
      if (!target) return;
      const previousEntry = pool.entries.get(documentPath);
      const focusChanges = new AbortController();
      const restore = () => {
        const recovery = pool.getServerRestartRecoveryState();
        if (recovery.kind !== 'idle' && recovery.failedPaths.includes(documentPath)) {
          cancel();
          return;
        }
        if (recovery.kind === 'recovering' && recovery.documentPaths.includes(documentPath)) return;
        const entry = pool.entries.get(documentPath);
        if (entry?.kind !== 'active' || entry === previousEntry) return;
        const active = document.activeElement;
        if (!document.hasFocus() || (active !== null && active !== document.body)) {
          cancel();
          return;
        }
        const replacement = target.read();
        if (
          replacement &&
          replacement !== focused &&
          focusDestinationEditor(scope, (editor) => editor === replacement)
        ) {
          cancel();
        }
      };
      const observer = new MutationObserver(restore);
      observer.observe(scope, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['inert', 'style', 'class', 'contenteditable'],
      });
      const unsubscribeEditor = target.subscribe(restore);
      stopWaiting = () => {
        observer.disconnect();
        unsubscribeEditor();
        focusChanges.abort();
      };
      document.addEventListener('focusin', cancel, {
        capture: true,
        signal: focusChanges.signal,
      });
      window.addEventListener('blur', cancel, { signal: focusChanges.signal });
    });
    return () => {
      unsubscribe();
      cancel();
    };
  }, [pool, documentPath, scope]);
}
