import type {
  ThreadSelectionEvent,
  ThreadSelectionEventKind,
  ThreadSelectionState,
  ThreadSelectionStateKind,
} from './thread-selection-machine';

export const REQUEST = { threadId: 'requested', messageId: null, until: 5_000 };

export const STATES: Record<ThreadSelectionStateKind, ThreadSelectionState> = {
  closed: { kind: 'closed', pointer: { hover: 'hovered', focus: null }, focusRequest: REQUEST },
  open: {
    kind: 'open',
    threadId: 'opened',
    pointer: { hover: null, focus: 'focused' },
    focusRequest: REQUEST,
  },
};

export const EVENTS: Record<ThreadSelectionEventKind, ThreadSelectionEvent> = {
  opened: { kind: 'opened', threadId: 'next' },
  closed: { kind: 'closed' },
  left: { kind: 'left', threadId: 'requested' },
  reset: { kind: 'reset' },
  pointed: { kind: 'pointed', source: 'focus', threadId: 'pointed' },
  released: { kind: 'released', source: 'hover', threadId: 'hovered' },
  'focus-requested': {
    kind: 'focus-requested',
    threadId: 'linked',
    messageId: 'linked-reply',
    until: 9_000,
  },
  'focus-taken': { kind: 'focus-taken', threadId: 'requested' },
  'focus-dropped': { kind: 'focus-dropped', threadId: 'other' },
};
