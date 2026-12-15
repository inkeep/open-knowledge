import type {
  ComposerEvent,
  ComposerEventKind,
  ComposerState,
  ComposerStateKind,
} from './composer-machine';

export const STATES: Record<ComposerStateKind, ComposerState> = {
  composing: { kind: 'composing' },
  checking: { kind: 'checking', revision: 4 },
  queueing: { kind: 'queueing', revision: 4 },
  queued: { kind: 'queued', revision: 4 },
  refused: { kind: 'refused', reason: 'selection-changed' },
};

export const EVENTS: Record<ComposerEventKind, ComposerEvent> = {
  check: { kind: 'check', revision: 7 },
  submit: { kind: 'submit', revision: 7 },
  checked: { kind: 'checked' },
  enqueued: { kind: 'enqueued' },
  refused: { kind: 'refused', reason: 'not-saved' },
  kept: { kind: 'kept' },
  dismissed: { kind: 'dismissed' },
};
