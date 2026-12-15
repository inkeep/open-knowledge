import type { CommentOutboxRecord } from '../comment-draft-repository';
import {
  classifyOutboxRecord,
  type OutboxCheck,
  type OutboxStopReason,
} from './outbox-record-machine';

export type OutboxCardView =
  | { readonly kind: 'posting' }
  | { readonly kind: 'queued-offline'; readonly cancellable: boolean }
  | { readonly kind: 'paused-sign-in'; readonly mayExist: boolean }
  | { readonly kind: 'retrying'; readonly mayExist: boolean; readonly resend: boolean }
  | {
      readonly kind: 'stopped';
      readonly why: OutboxStopReason;
      readonly check: OutboxCheck | null;
    }
  | { readonly kind: 'failed'; readonly mayExist: boolean; readonly notAuthor: boolean }
  | { readonly kind: 'posted' }
  | { readonly kind: 'posted-refresh-stopped'; readonly signedOut: boolean };

export function deriveOutboxCardView(record: CommentOutboxRecord, online: boolean): OutboxCardView {
  const state = classifyOutboxRecord(record);
  switch (state.kind) {
    case 'queued':
      return online
        ? { kind: 'posting' }
        : { kind: 'queued-offline', cancellable: record.attempts === 0 };
    case 'sending':
      return { kind: 'posting' };
    case 'signed-out':
      return { kind: 'paused-sign-in', mayExist: state.check !== null };
    case 'waiting':
      return { kind: 'retrying', mayExist: state.check !== null, resend: state.check === 'resend' };
    case 'stopped':
      return { kind: 'stopped', why: state.why, check: state.check };
    case 'failed':
      return {
        kind: 'failed',
        mayExist: record.unconfirmed !== undefined,
        notAuthor: record.lastRefusal === 'not-author',
      };
    case 'posted':
      return state.stopped
        ? { kind: 'posted-refresh-stopped', signedOut: state.signedOut }
        : { kind: 'posted' };
  }
}

export function outboxCardMayExist(view: OutboxCardView): boolean {
  switch (view.kind) {
    case 'posted':
    case 'posted-refresh-stopped':
      return true;
    case 'paused-sign-in':
    case 'retrying':
    case 'failed':
      return view.mayExist;
    case 'stopped':
      return view.check !== null;
    case 'posting':
    case 'queued-offline':
      return false;
  }
}

export function outboxCardShowsRecovery(view: OutboxCardView): boolean {
  return view.kind !== 'posting' && view.kind !== 'posted';
}

export function outboxCardRetries(view: OutboxCardView): boolean {
  return (
    view.kind === 'posted-refresh-stopped' ||
    view.kind === 'paused-sign-in' ||
    view.kind === 'retrying' ||
    view.kind === 'stopped'
  );
}

export function outboxCardDiscardable(view: OutboxCardView): boolean {
  if (view.kind === 'queued-offline') return view.cancellable;
  return outboxCardShowsRecovery(view);
}

export function outboxCardBusy(view: OutboxCardView): boolean {
  return view.kind === 'posting';
}
