import type { OkNoteWindowMainAction } from '@inkeep/openknowledge-core/desktop-bridge';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { revealQueue } from '@/comments/reveal-queue';
import { requestDocPanelTab } from '@/components/doc-panel-events';
import { requestActiveTerminalInput } from '@/components/handoff/terminal-input-events';
import { requestTerminalLaunch } from '@/components/handoff/terminal-launch-events';
import { requestAgentThreadLaunch } from '@/components/handoff/thread-launch-events';
import { currentDocumentIndex } from '@/editor/page-list-cache';
import {
  closeBrainSettingsInAddress,
  currentRoute,
  pushRouteClosingSettings,
} from '@/lib/app-route';
import { hashFromListedDoc, isSameHash } from '@/lib/doc-hash';
import { isNoteWindow } from '@/lib/note-window-mode';

export function dispatchNoteWindowMainAction(
  action: OkNoteWindowMainAction,
  target: Window | EventTarget,
): void {
  switch (action.kind) {
    case 'active-input':
      requestActiveTerminalInput(
        action.text,
        {
          newTab: action.newTab,
          submit: action.submit,
          target: action.target,
        },
        target,
      );
      return;
    case 'agent-thread':
      requestAgentThreadLaunch(
        {
          agent: action.agentId === '' ? null : { source: action.agentSource, id: action.agentId },
          prompt: action.prompt,
          docName: action.docName,
          titleHint: action.titleHint,
          attachments: null,
          newChatSettings: action.newChatSettings,
          entryPoint: 'note-window',
        },
        target,
      );
      return;
    case 'terminal-launch':
      requestTerminalLaunch(
        action.prompt,
        action.cli,
        {
          stage: action.stage,
          ...(action.scratchPrompt === undefined ? {} : { scratchPrompt: action.scratchPrompt }),
        },
        target,
      );
      return;
    case 'reveal-comments': {
      if (action.scope === 'queue') {
        revealQueue();
        return;
      }
      requestDocPanelTab('comments', target);
      if (typeof window === 'undefined' || target !== window) return;
      const nextHash = hashFromListedDoc(currentDocumentIndex(), action.docName);
      if (nextHash === null) return;
      if (isSameHash(currentRoute(), nextHash)) closeBrainSettingsInAddress();
      else pushRouteClosingSettings(nextHash);
      return;
    }
  }
}

export function NoteWindowMainActionReceiver({ editorShown }: { readonly editorShown: boolean }) {
  const editorTakesActions = useRef(false);
  const keptWhileEditorHidden = useRef<OkNoteWindowMainAction[]>([]);

  useLayoutEffect(() => {
    if (!editorShown) editorTakesActions.current = false;
  }, [editorShown]);

  useEffect(() => {
    if (!editorShown) return;
    editorTakesActions.current = true;
    for (const action of keptWhileEditorHidden.current.splice(0)) {
      dispatchNoteWindowMainAction(action, window);
    }
  }, [editorShown]);

  useEffect(() => {
    if (isNoteWindow()) return;
    const subscribe = window.okDesktop?.noteWindow?.onMainAction;
    if (typeof subscribe !== 'function') return;
    return subscribe((action) => {
      if (editorTakesActions.current) dispatchNoteWindowMainAction(action, window);
      else keptWhileEditorHidden.current.push(action);
    });
  }, []);

  return null;
}
