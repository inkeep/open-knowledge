import type { CommentThreadPassage } from '@inkeep/openknowledge-core/comments-api';

export type SavedPassage = CommentThreadPassage | null;

export type SavedPassageState =
  | { readonly kind: 'unread' }
  | { readonly kind: 'listed'; readonly passage: CommentThreadPassage }
  | { readonly kind: 'reading'; readonly previous: SavedPassage }
  | { readonly kind: 'read'; readonly passage: CommentThreadPassage }
  | { readonly kind: 'failed'; readonly previous: SavedPassage };

export type SavedPassageStateKind = SavedPassageState['kind'];

export type SavedPassageEvent =
  | { readonly kind: 'listed'; readonly passage: CommentThreadPassage }
  | { readonly kind: 'read-started' }
  | { readonly kind: 'read-succeeded'; readonly passage: CommentThreadPassage }
  | { readonly kind: 'read-failed' };

export type SavedPassageEventKind = SavedPassageEvent['kind'];

export type SavedPassageRefusal = 'no-read-in-flight';

export type SavedPassageStep =
  | { readonly kind: 'move'; readonly to: SavedPassageStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: SavedPassageRefusal };

const stay: SavedPassageStep = { kind: 'stay' };
const move = (to: SavedPassageStateKind): SavedPassageStep => ({ kind: 'move', to });
const noReadInFlight: SavedPassageStep = { kind: 'refuse', refusal: 'no-read-in-flight' };

export const SAVED_PASSAGE_TRANSITIONS: Readonly<
  Record<SavedPassageEventKind, Readonly<Record<SavedPassageStateKind, SavedPassageStep>>>
> = {
  listed: {
    unread: move('listed'),
    listed: move('listed'),
    reading: move('listed'),
    read: move('listed'),
    failed: move('listed'),
  },
  'read-started': {
    unread: move('reading'),
    listed: move('reading'),
    reading: stay,
    read: move('reading'),
    failed: move('reading'),
  },
  'read-succeeded': {
    unread: noReadInFlight,
    listed: noReadInFlight,
    reading: move('read'),
    read: noReadInFlight,
    failed: noReadInFlight,
  },
  'read-failed': {
    unread: noReadInFlight,
    listed: noReadInFlight,
    reading: move('failed'),
    read: noReadInFlight,
    failed: noReadInFlight,
  },
};

export const SAVED_PASSAGE_UNREAD: SavedPassageState = Object.freeze({ kind: 'unread' });

function known(state: SavedPassageState): SavedPassage {
  switch (state.kind) {
    case 'unread':
      return null;
    case 'listed':
    case 'read':
      return state.passage;
    case 'reading':
    case 'failed':
      return state.previous;
  }
}

function enter(state: SavedPassageState, event: SavedPassageEvent): SavedPassageState {
  switch (event.kind) {
    case 'listed':
      return { kind: 'listed', passage: event.passage };
    case 'read-started':
      return { kind: 'reading', previous: known(state) };
    case 'read-succeeded':
      return { kind: 'read', passage: event.passage };
    case 'read-failed':
      return { kind: 'failed', previous: known(state) };
  }
}

export function stepSavedPassage(
  state: SavedPassageState,
  event: SavedPassageEvent,
): { readonly step: SavedPassageStep; readonly next: SavedPassageState } {
  const step = SAVED_PASSAGE_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}
