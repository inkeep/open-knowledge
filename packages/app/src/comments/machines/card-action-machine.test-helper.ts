import type {
  CardActionEvent,
  CardActionEventKind,
  CardActionState,
  CardActionStateKind,
} from './card-action-machine';

export const STATES: Record<CardActionStateKind, CardActionState> = {
  idle: { kind: 'idle' },
  applying: { kind: 'applying', action: 'resolve' },
  confirming: { kind: 'confirming', action: 'delete-thread' },
};

export const EVENTS: Record<CardActionEventKind, CardActionEvent> = {
  started: { kind: 'started', action: 'delete-message' },
  applied: { kind: 'applied' },
  failed: { kind: 'failed' },
  unconfirmed: { kind: 'unconfirmed' },
  listed: { kind: 'listed' },
};
