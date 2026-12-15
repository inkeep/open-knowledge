import type {
  ComposerSessionEvent,
  ComposerSessionEventKind,
  ComposerSessionState,
  ComposerSessionStateKind,
} from './composer-session-machine';

export const SELECTION = { from: 1, to: 6, text: 'Hello' };
export const OTHER_SELECTION = { from: 8, to: 13, text: 'world' };

export const STATES: Record<ComposerSessionStateKind, ComposerSessionState> = {
  closed: { kind: 'closed' },
  waiting: { kind: 'waiting', on: 'document', id: 'first', selection: SELECTION },
  open: { kind: 'open', id: 'bound', docId: 'doc-0', selection: SELECTION },
};

export const EVENTS: Record<ComposerSessionEventKind, ComposerSessionEvent> = {
  opened: { kind: 'opened', id: 'second', docId: 'doc-1', selection: OTHER_SELECTION },
  'opened-unbound': { kind: 'opened-unbound', id: 'third', selection: OTHER_SELECTION },
  submitted: { kind: 'submitted' },
  dismissed: { kind: 'dismissed' },
  'document-resolved': { kind: 'document-resolved', docId: 'doc-1' },
  'document-replaced': { kind: 'document-replaced' },
};
