import type { PrincipalIdentity } from '@/lib/principal-identity';
import type {
  PrincipalEvent,
  PrincipalEventKind,
  PrincipalState,
  PrincipalStateKind,
} from './principal-machine';

export const me: PrincipalIdentity = {
  id: 'me',
  display_name: 'Me',
  display_email: '',
  displayName: 'Me',
  displayEmail: '',
  source: 'authenticated',
  createdAt: '2026-01-01T00:00:00.000Z',
};
export const other: PrincipalIdentity = {
  ...me,
  id: 'other',
  display_name: 'Other',
  displayName: 'Other',
};

export const STATES: Record<PrincipalStateKind, PrincipalState> = {
  resolving: { kind: 'resolving' },
  failed: { kind: 'failed', failures: 2, reason: 'unreachable' },
  retrying: { kind: 'retrying', failures: 2, reason: 'unreachable' },
  known: { kind: 'known', principal: me },
};

export const EVENTS: Record<PrincipalEventKind, PrincipalEvent> = {
  'read-started': { kind: 'read-started' },
  'read-succeeded': { kind: 'read-succeeded', principal: other },
  'read-failed': { kind: 'read-failed', reason: 'unreadable' },
  'bind-failed': { kind: 'bind-failed' },
};
