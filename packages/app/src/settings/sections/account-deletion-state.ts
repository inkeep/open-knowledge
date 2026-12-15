import type {
  AccountDeletionBrainHandover,
  AccountDeletionWorkspaceChoice,
} from '@inkeep/openknowledge-core/cloud-account-deletion';
import { CLOUD_EMAIL_CODE_LENGTH } from '@inkeep/openknowledge-core/cloud-constants';
import type {
  AccountDeletionCodeOutcome,
  AccountDeletionOutcome,
} from '@/lib/data/account-deletion';
import { msUntil } from '@/lib/time';

export interface ReviewedPreview {
  readonly email: string;
  readonly digest: string;
  readonly workspaces: readonly AccountDeletionWorkspaceChoice[];
  readonly brains: readonly AccountDeletionBrainHandover[];
}

export type WorkspacePick =
  | { readonly kind: 'delete' }
  | { readonly kind: 'hand-over'; readonly newOwnerId: string };

export interface OwnershipPicks {
  readonly workspaces: ReadonlyMap<string, WorkspacePick>;
  readonly brains: ReadonlyMap<string, string>;
}

export const NO_PICKS: OwnershipPicks = { workspaces: new Map(), brains: new Map() };

export interface SentCode {
  readonly reviewed: ReviewedPreview;
  readonly expiresAt: string | null;
}

export interface CodeEntry {
  readonly value: string;
  readonly rejected: boolean;
}

export type CodeRefusal = Extract<
  AccountDeletionOutcome,
  { readonly kind: 'wrong-code' | 'too-many-attempts' | 'expired' | 'too-many-tries' }
>;

export type CodeSendFailure = Extract<
  AccountDeletionCodeOutcome,
  { readonly kind: 'too-many-codes' | 'not-sent' }
>;

export type DeletionFailure =
  | CodeSendFailure
  | Extract<AccountDeletionOutcome, { readonly kind: 'busy' | 'failed' | 'unconfirmed' }>;

export type CodeNote =
  | { readonly kind: 'none' }
  | { readonly kind: 'resent'; readonly at: number }
  | { readonly kind: 'refused'; readonly refusal: CodeRefusal }
  | { readonly kind: 'failed'; readonly failure: DeletionFailure };

export type ReviewNotice = 'none' | 'changed' | 'blocked';

export interface FocusRequest {
  readonly target: 'code' | 'code-selected' | 'notice';
}

export type AccountDeletionState =
  | { readonly kind: 'closed'; readonly sent: SentCode | null }
  | {
      readonly kind: 'reviewing';
      readonly sent: SentCode | null;
      readonly entry: CodeEntry;
      readonly picks: OwnershipPicks;
      readonly notice: ReviewNotice;
      readonly failure: CodeSendFailure | null;
      readonly work: 'idle' | 'sending-code';
      readonly focus: FocusRequest | null;
    }
  | {
      readonly kind: 'entering';
      readonly sent: SentCode | null;
      readonly entry: CodeEntry;
      readonly picks: OwnershipPicks;
      readonly reviewed: ReviewedPreview;
      readonly note: CodeNote;
      readonly work: 'idle' | 'sending-code' | 'deleting';
      readonly focus: FocusRequest | null;
    }
  | {
      readonly kind: 'leaving';
      readonly entry: CodeEntry;
      readonly reviewed: ReviewedPreview;
    };

export type AccountDeletionEvent =
  | { readonly kind: 'opened'; readonly at: number }
  | { readonly kind: 'dismissed' }
  | { readonly kind: 'code-typed'; readonly value: string }
  | {
      readonly kind: 'workspace-picked';
      readonly workspaceId: string;
      readonly pick: WorkspacePick;
    }
  | { readonly kind: 'brain-picked'; readonly brainId: string; readonly newOwnerId: string | null }
  | { readonly kind: 'code-requested' }
  | {
      readonly kind: 'code-answered';
      readonly reviewed: ReviewedPreview;
      readonly outcome: AccountDeletionCodeOutcome;
      readonly at: number;
    }
  | { readonly kind: 'continued'; readonly reviewed: ReviewedPreview }
  | { readonly kind: 'deletion-requested' }
  | { readonly kind: 'deletion-answered'; readonly outcome: AccountDeletionOutcome };

type OpenState = Extract<AccountDeletionState, { readonly kind: 'reviewing' | 'entering' }>;
type Reviewing = Extract<AccountDeletionState, { readonly kind: 'reviewing' }>;
type Entering = Extract<AccountDeletionState, { readonly kind: 'entering' }>;

export const CLOSED_ACCOUNT_DELETION: AccountDeletionState = { kind: 'closed', sent: null };

const EMPTY_ENTRY: CodeEntry = { value: '', rejected: false };
const NO_NOTE: CodeNote = { kind: 'none' };

function usable(sent: SentCode, at: number): boolean {
  const left = msUntil(sent.expiresAt, at);
  return left === null || left > 0;
}

function codeEntryValue(typed: string): string {
  return typed.replace(/\D/g, '').slice(0, CLOUD_EMAIL_CODE_LENGTH);
}

function review(
  from: Pick<OpenState, 'sent' | 'entry' | 'picks'>,
  notice: ReviewNotice,
  focus: FocusRequest | null,
): Reviewing {
  return {
    kind: 'reviewing',
    sent: from.sent,
    entry: from.entry,
    picks: from.picks,
    notice,
    failure: null,
    work: 'idle',
    focus,
  };
}

function enter(
  sent: SentCode | null,
  entry: CodeEntry,
  reviewed: ReviewedPreview,
  note: CodeNote,
  picks: OwnershipPicks,
): Entering {
  return {
    kind: 'entering',
    sent,
    entry,
    picks,
    reviewed,
    note,
    work: 'idle',
    focus: { target: 'code' },
  };
}

function picked(state: Reviewing, event: AccountDeletionEvent): Reviewing {
  if (event.kind === 'workspace-picked') {
    const workspaces = new Map(state.picks.workspaces);
    workspaces.set(event.workspaceId, event.pick);
    return { ...state, picks: { ...state.picks, workspaces } };
  }
  if (event.kind === 'brain-picked') {
    const brains = new Map(state.picks.brains);
    if (event.newOwnerId === null) brains.delete(event.brainId);
    else brains.set(event.brainId, event.newOwnerId);
    return { ...state, picks: { ...state.picks, brains } };
  }
  return state;
}

function picksOf(reviewed: ReviewedPreview): OwnershipPicks {
  return {
    workspaces: new Map(
      reviewed.workspaces.map((choice) => [
        choice.workspaceId,
        choice.action === 'delete'
          ? { kind: 'delete' as const }
          : { kind: 'hand-over' as const, newOwnerId: choice.newOwnerId },
      ]),
    ),
    brains: new Map(reviewed.brains.map((choice) => [choice.brainId, choice.newOwnerId])),
  };
}

function withoutProblem(note: CodeNote): CodeNote {
  return note.kind === 'resent' ? note : NO_NOTE;
}

export function accountDeletionPending(state: AccountDeletionState): boolean {
  switch (state.kind) {
    case 'closed':
      return false;
    case 'reviewing':
    case 'entering':
      return state.work !== 'idle';
    case 'leaving':
      return true;
    default:
      return state satisfies never;
  }
}

type Idle = OpenState & { readonly work: 'idle' };
type IdleEntering = Entering & { readonly work: 'idle' };

type BusyWork<Kind extends OpenState['kind']> = Exclude<
  Extract<OpenState, { readonly kind: Kind }>['work'],
  'idle'
>;

export type AccountDeletionStateLabel =
  | 'closed'
  | 'reviewing'
  | `reviewing:${BusyWork<'reviewing'>}`
  | 'entering'
  | `entering:${BusyWork<'entering'>}`
  | 'leaving';

export function accountDeletionStateLabel(state: AccountDeletionState): AccountDeletionStateLabel {
  switch (state.kind) {
    case 'closed':
    case 'leaving':
      return state.kind;
    case 'reviewing':
      return state.work === 'idle' ? 'reviewing' : `reviewing:${state.work}`;
    case 'entering':
      return state.work === 'idle' ? 'entering' : `entering:${state.work}`;
    default:
      return state satisfies never;
  }
}

export function codeRequestable(state: AccountDeletionState): state is Idle {
  return (state.kind === 'reviewing' || state.kind === 'entering') && state.work === 'idle';
}

export function deletionRequestable(state: AccountDeletionState): state is IdleEntering {
  return (
    state.kind === 'entering' &&
    state.work === 'idle' &&
    state.entry.value.length === CLOUD_EMAIL_CODE_LENGTH
  );
}

function answerCode(
  state: OpenState,
  event: Extract<AccountDeletionEvent, { readonly kind: 'code-answered' }>,
): AccountDeletionState {
  const { outcome } = event;
  switch (outcome.kind) {
    case 'sent':
      return enter(
        { reviewed: event.reviewed, expiresAt: outcome.expiresAt },
        EMPTY_ENTRY,
        event.reviewed,
        state.kind === 'entering' ? { kind: 'resent', at: event.at } : NO_NOTE,
        state.picks,
      );
    case 'blocked':
      return review(state, 'blocked', { target: 'notice' });
    case 'too-many-codes':
    case 'not-sent':
      return state.kind === 'reviewing'
        ? { ...state, work: 'idle', failure: outcome }
        : { ...state, work: 'idle', note: { kind: 'failed', failure: outcome } };
    case 'account-answer-handled':
      return { ...state, work: 'idle' };
    default:
      return outcome satisfies never;
  }
}

function refuse(state: Entering, refusal: CodeRefusal, entry: CodeEntry): Entering {
  return {
    ...state,
    entry,
    work: 'idle',
    note: { kind: 'refused', refusal },
    focus: { target: refusal.kind === 'wrong-code' ? 'code-selected' : 'code' },
  };
}

function fail(state: Entering, failure: DeletionFailure): Entering {
  return { ...state, work: 'idle', note: { kind: 'failed', failure } };
}

function answerDeletion(state: Entering, outcome: AccountDeletionOutcome): AccountDeletionState {
  const dead = { value: '', rejected: true };
  switch (outcome.kind) {
    case 'deleted':
      return { kind: 'leaving', entry: state.entry, reviewed: state.reviewed };
    case 'wrong-code':
      return refuse(state, outcome, { ...state.entry, rejected: true });
    case 'too-many-attempts':
    case 'expired':
      return refuse({ ...state, sent: null }, outcome, dead);
    case 'too-many-tries':
      return { ...state, work: 'idle', note: { kind: 'refused', refusal: outcome } };
    case 'changed':
      return review(state, 'changed', { target: 'notice' });
    case 'blocked':
      return review(state, 'blocked', { target: 'notice' });
    case 'busy':
    case 'failed':
    case 'unconfirmed':
      return fail(state, outcome);
    case 'account-answer-handled':
      return { ...state, work: 'idle' };
    default:
      return outcome satisfies never;
  }
}

export function transitionAccountDeletion(
  state: AccountDeletionState,
  event: AccountDeletionEvent,
): AccountDeletionState {
  switch (event.kind) {
    case 'opened': {
      if (state.kind !== 'closed') return state;
      const sent = state.sent !== null && usable(state.sent, event.at) ? state.sent : null;
      return sent === null
        ? review({ sent, entry: EMPTY_ENTRY, picks: NO_PICKS }, 'none', null)
        : enter(sent, EMPTY_ENTRY, sent.reviewed, NO_NOTE, picksOf(sent.reviewed));
    }
    case 'dismissed':
      return codeRequestable(state) ? { kind: 'closed', sent: state.sent } : state;
    case 'code-typed':
      return codeRequestable(state)
        ? { ...state, entry: { value: codeEntryValue(event.value), rejected: false } }
        : state;
    case 'workspace-picked':
    case 'brain-picked':
      return state.kind === 'reviewing' && state.work === 'idle' ? picked(state, event) : state;
    case 'code-requested':
      if (!codeRequestable(state)) return state;
      return state.kind === 'reviewing'
        ? { ...state, work: 'sending-code', failure: null }
        : { ...state, work: 'sending-code', note: withoutProblem(state.note) };
    case 'code-answered':
      return (state.kind === 'reviewing' || state.kind === 'entering') &&
        state.work === 'sending-code'
        ? answerCode(state, event)
        : state;
    case 'continued':
      return state.kind === 'reviewing' && state.work === 'idle' && state.sent !== null
        ? enter(
            { reviewed: event.reviewed, expiresAt: state.sent.expiresAt },
            state.entry,
            event.reviewed,
            NO_NOTE,
            state.picks,
          )
        : state;
    case 'deletion-requested':
      return deletionRequestable(state)
        ? { ...state, work: 'deleting', note: withoutProblem(state.note) }
        : state;
    case 'deletion-answered':
      return state.kind === 'entering' && state.work === 'deleting'
        ? answerDeletion(state, event.outcome)
        : state;
    default:
      return event satisfies never;
  }
}
