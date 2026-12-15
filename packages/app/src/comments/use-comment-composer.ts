import { useState, useSyncExternalStore } from 'react';
import { StepRunner } from '@/lib/machines/step-runner';
import {
  COMPOSING,
  type ComposerEvent,
  type ComposerEventKind,
  type ComposerRefusal,
  type ComposerState,
  type ComposerStateLabel,
  type ComposerStepRefusal,
  composerInFlight,
  composerStateLabel,
  currentComposerState,
  stepComposer,
} from './machines/composer-machine';
import { trackCommentsTransitions } from './machines/transition-telemetry';

class CommentComposer extends StepRunner<
  ComposerState,
  ComposerEvent,
  ComposerStepRefusal,
  ComposerStateLabel
> {
  constructor() {
    super({ initial: COMPOSING, step: stepComposer, label: composerStateLabel }, (initial) =>
      trackCommentsTransitions<ComposerStateLabel, ComposerEventKind>('composer', initial),
    );
  }

  step(event: ComposerEvent, revision: number | null = null): boolean {
    const stored = this.snapshot();
    const from = revision === null ? stored : currentComposerState(stored, revision);
    return this.stepFrom(from, event) !== null;
  }
}

export interface CommentComposerHandle {
  readonly state: ComposerState;
  readonly inFlight: boolean;
  begin(mode: 'check' | 'submit', revision: number): boolean;
  checked(): void;
  enqueued(): void;
  refused(reason: ComposerRefusal): void;
  kept(): void;
  dismiss(): void;
}

export function useCommentComposer(revision: number): CommentComposerHandle {
  const [composer] = useState(() => new CommentComposer());
  const stored = useSyncExternalStore(composer.subscribe, composer.snapshot, composer.snapshot);
  const state = currentComposerState(stored, revision);
  return {
    state,
    inFlight: composerInFlight(state),
    begin: (mode, at) => composer.step({ kind: mode, revision: at }, at),
    checked: () => void composer.step({ kind: 'checked' }),
    enqueued: () => void composer.step({ kind: 'enqueued' }),
    refused: (reason) => void composer.step({ kind: 'refused', reason }),
    kept: () => void composer.step({ kind: 'kept' }),
    dismiss: () => void composer.step({ kind: 'dismissed' }),
  };
}
