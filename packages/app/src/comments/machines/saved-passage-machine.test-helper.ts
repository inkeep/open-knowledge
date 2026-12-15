import type {
  SavedPassageEvent,
  SavedPassageEventKind,
  SavedPassageState,
  SavedPassageStateKind,
} from './saved-passage-machine';

export const before = { kind: 'current', text: 'before' } as const;
export const after = { kind: 'current', text: 'after' } as const;

export const STATES: Record<SavedPassageStateKind, SavedPassageState> = {
  unread: { kind: 'unread' },
  listed: { kind: 'listed', passage: before },
  reading: { kind: 'reading', previous: before },
  read: { kind: 'read', passage: before },
  failed: { kind: 'failed', previous: before },
};

export const EVENTS: Record<SavedPassageEventKind, SavedPassageEvent> = {
  listed: { kind: 'listed', passage: after },
  'read-started': { kind: 'read-started' },
  'read-succeeded': { kind: 'read-succeeded', passage: { kind: 'lost', reason: null } },
  'read-failed': { kind: 'read-failed' },
};
