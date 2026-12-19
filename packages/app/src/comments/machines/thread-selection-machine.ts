export type ThreadPointerSource = 'hover' | 'focus';

export interface ThreadPointer {
  readonly hover: string | null;
  readonly focus: string | null;
}

export interface ThreadCardFocusRequest {
  readonly threadId: string;
  readonly messageId: string | null;
  readonly until: number | null;
}

interface ThreadSelectionMarks {
  readonly pointer: ThreadPointer;
  readonly focusRequest: ThreadCardFocusRequest | null;
}

export type ThreadSelectionState =
  | ({ readonly kind: 'closed' } & ThreadSelectionMarks)
  | ({ readonly kind: 'open'; readonly threadId: string } & ThreadSelectionMarks);

export type ThreadSelectionStateKind = ThreadSelectionState['kind'];

export type ThreadSelectionEvent =
  | { readonly kind: 'opened'; readonly threadId: string }
  | { readonly kind: 'closed' }
  | { readonly kind: 'left'; readonly threadId: string }
  | { readonly kind: 'reset' }
  | { readonly kind: 'pointed'; readonly source: ThreadPointerSource; readonly threadId: string }
  | { readonly kind: 'released'; readonly source: ThreadPointerSource; readonly threadId: string }
  | {
      readonly kind: 'focus-requested';
      readonly threadId: string;
      readonly messageId: string | null;
      readonly until: number;
    }
  | { readonly kind: 'focus-taken'; readonly threadId: string; readonly waitForDisplay?: boolean }
  | { readonly kind: 'focus-dropped'; readonly threadId: string };

export type ThreadSelectionEventKind = ThreadSelectionEvent['kind'];

export type ThreadSelectionStep =
  | { readonly kind: 'move'; readonly to: ThreadSelectionStateKind }
  | { readonly kind: 'stay' };

const stay: ThreadSelectionStep = { kind: 'stay' };
const move = (to: ThreadSelectionStateKind): ThreadSelectionStep => ({ kind: 'move', to });

export const THREAD_SELECTION_TRANSITIONS: Readonly<
  Record<ThreadSelectionEventKind, Readonly<Record<ThreadSelectionStateKind, ThreadSelectionStep>>>
> = {
  opened: { closed: move('open'), open: move('open') },
  closed: { closed: stay, open: move('closed') },
  left: { closed: stay, open: move('closed') },
  reset: { closed: move('closed'), open: move('closed') },
  pointed: { closed: move('closed'), open: move('open') },
  released: { closed: move('closed'), open: move('open') },
  'focus-requested': { closed: move('closed'), open: move('open') },
  'focus-taken': { closed: move('closed'), open: move('open') },
  'focus-dropped': { closed: move('closed'), open: move('open') },
};

export const THREAD_SELECTION_CLOSED: ThreadSelectionState = Object.freeze({
  kind: 'closed',
  pointer: Object.freeze({ hover: null, focus: null }),
  focusRequest: null,
});

function pointerAfter(pointer: ThreadPointer, event: ThreadSelectionEvent): ThreadPointer {
  switch (event.kind) {
    case 'pointed':
      return pointer[event.source] === event.threadId
        ? pointer
        : { ...pointer, [event.source]: event.threadId };
    case 'released':
      return pointer[event.source] === event.threadId
        ? { ...pointer, [event.source]: null }
        : pointer;
    case 'reset':
      return THREAD_SELECTION_CLOSED.pointer;
    case 'opened':
    case 'closed':
    case 'left':
    case 'focus-requested':
    case 'focus-taken':
    case 'focus-dropped':
      return pointer;
  }
}

function focusRequestAfter(
  request: ThreadCardFocusRequest | null,
  event: ThreadSelectionEvent,
): ThreadCardFocusRequest | null {
  switch (event.kind) {
    case 'focus-requested':
      return { threadId: event.threadId, messageId: event.messageId, until: event.until };
    case 'focus-taken':
      if (request?.threadId !== event.threadId) return request;
      return event.waitForDisplay ? { ...request, until: null } : null;
    case 'focus-dropped':
    case 'left':
      return request?.threadId === event.threadId ? null : request;
    case 'opened':
      return request?.threadId === event.threadId ? request : null;
    case 'reset':
      return null;
    case 'closed':
    case 'pointed':
    case 'released':
      return request;
  }
}

function enter(
  state: ThreadSelectionState,
  event: ThreadSelectionEvent,
  to: ThreadSelectionStateKind,
): ThreadSelectionState {
  const marks: ThreadSelectionMarks = {
    pointer: pointerAfter(state.pointer, event),
    focusRequest: focusRequestAfter(state.focusRequest, event),
  };
  switch (to) {
    case 'closed':
      return { kind: 'closed', ...marks };
    case 'open': {
      const threadId = event.kind === 'opened' ? event.threadId : openThreadOf(state);
      if (threadId === null) throw new Error(`a closed selection cannot open on ${event.kind}`);
      return { kind: 'open', threadId, ...marks };
    }
  }
}

export function stepThreadSelection(
  state: ThreadSelectionState,
  event: ThreadSelectionEvent,
): { readonly step: ThreadSelectionStep; readonly next: ThreadSelectionState } {
  const step = THREAD_SELECTION_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event, step.to) : state };
}

export function openThreadOf(state: ThreadSelectionState): string | null {
  return state.kind === 'open' ? state.threadId : null;
}

export function activeThreadOf(state: ThreadSelectionState): string | null {
  return state.pointer.hover ?? state.pointer.focus ?? openThreadOf(state);
}

export function cardFocusRequestOf(state: ThreadSelectionState, now: number): string | null {
  const request = state.focusRequest;
  return request?.until != null && now <= request.until ? request.threadId : null;
}

export function linkedCommentOf(
  state: ThreadSelectionState,
  threadId: string,
  now: number,
): ThreadCardFocusRequest | null {
  const request = state.focusRequest;
  if (request?.threadId !== threadId) return null;
  return request.until !== null && now > request.until ? null : request;
}

export type ThreadToggle = 'close' | 'open';

export function threadToggle(openThreadId: string | null, threadId: string): ThreadToggle {
  return openThreadId === threadId ? 'close' : 'open';
}

export function threadLeftEvents(
  state: ThreadSelectionState,
  threadId: string,
): readonly ThreadSelectionEvent[] {
  return [
    { kind: 'released', source: 'hover', threadId },
    { kind: 'released', source: 'focus', threadId },
    ...(state.focusRequest?.threadId === threadId
      ? [{ kind: 'focus-dropped', threadId } as const]
      : []),
    ...(openThreadOf(state) === threadId ? [{ kind: 'left', threadId } as const] : []),
  ];
}
