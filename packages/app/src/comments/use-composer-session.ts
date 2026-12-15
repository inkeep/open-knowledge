import type { Editor } from '@tiptap/react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { StepRunner } from '@/lib/machines/step-runner';
import {
  COMPOSER_SESSION_CLOSED,
  type ComposerSessionEvent,
  type ComposerSessionEventKind,
  type ComposerSessionLabel,
  type ComposerSessionSelection,
  type ComposerSessionState,
  composerSessionLabel,
  stepComposerSession,
} from './machines/composer-session-machine';
import { trackCommentsTransitions } from './machines/transition-telemetry';
import { setV1CommentDraftRange } from './v1-anchor-decorations';

class ComposerSessionRunner {
  readonly editor: Editor;
  private documentId: string | null;
  private lastKnownDocumentId: string | null;
  private readonly machine = new StepRunner(
    { initial: COMPOSER_SESSION_CLOSED, step: stepComposerSession, label: composerSessionLabel },
    (initial) =>
      trackCommentsTransitions<ComposerSessionLabel, ComposerSessionEventKind>(
        'composer_session',
        initial,
      ),
    (next, event) => {
      if (event.kind === 'opened' || event.kind === 'opened-unbound') {
        setV1CommentDraftRange(this.editor, { from: event.selection.from, to: event.selection.to });
      } else if (next.kind === 'closed') {
        setV1CommentDraftRange(this.editor, null);
      }
    },
  );

  constructor(editor: Editor, documentId: string | null) {
    this.editor = editor;
    this.documentId = documentId;
    this.lastKnownDocumentId = documentId;
  }

  subscribe = this.machine.subscribe;

  snapshot = this.machine.snapshot;

  private dispatch(event: ComposerSessionEvent): void {
    this.machine.send(event);
  }

  open = (id: string, selection: ComposerSessionSelection, docId: string | null): boolean => {
    if (docId !== this.documentId) return false;
    this.dispatch(
      docId === null
        ? { kind: 'opened-unbound', id, selection }
        : { kind: 'opened', id, docId, selection },
    );
    return true;
  };

  submitted = (): void => this.dispatch({ kind: 'submitted' });

  dismissed = (): void => this.dispatch({ kind: 'dismissed' });

  documentIs(docId: string | null): void {
    if (docId === this.documentId) return;
    this.documentId = docId;
    if (docId === null) return;
    const known = this.lastKnownDocumentId;
    this.lastKnownDocumentId = docId;
    this.dispatch(
      known === null || known === docId
        ? { kind: 'document-resolved', docId }
        : { kind: 'document-replaced' },
    );
  }
}

export function useComposerSession(
  editor: Editor,
  docId: string | null,
): {
  readonly state: ComposerSessionState;
  readonly open: (id: string, selection: ComposerSessionSelection, docId: string | null) => boolean;
  readonly submitted: () => void;
  readonly dismissed: () => void;
} {
  const [runner, setRunner] = useState(() => new ComposerSessionRunner(editor, docId));
  if (runner.editor !== editor) setRunner(new ComposerSessionRunner(editor, docId));
  const state = useSyncExternalStore(runner.subscribe, runner.snapshot, runner.snapshot);
  useEffect(() => runner.documentIs(docId), [runner, docId]);
  return {
    state,
    open: runner.open,
    submitted: runner.submitted,
    dismissed: runner.dismissed,
  };
}
