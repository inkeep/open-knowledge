import { createContext, use, useEffect } from 'react';
import type { CommentsServed } from '../provider';
import type { CommentsFailure } from '../v1-client';
import type { CommentsLoadStatus } from '../v1-store';
import type { PrincipalStateKind } from './principal-machine';
import { type CommentsTransitionTracker, trackCommentsTransitions } from './transition-telemetry';

export type CommentsPanelWait =
  | 'identity'
  | 'setup'
  | 'permission'
  | 'document'
  | 'panel-code'
  | 'threads';

export type CommentsPanelReadiness =
  | { readonly kind: 'hidden'; readonly why: 'not-served' | 'availability-unknown' }
  | { readonly kind: 'waiting'; readonly on: CommentsPanelWait }
  | { readonly kind: 'refused'; readonly why: 'no-access' | 'workspace-read-only' | 'forbidden' }
  | {
      readonly kind: 'failed';
      readonly on: 'identity' | 'document' | 'panel-code' | 'threads';
    }
  | { readonly kind: 'cached'; readonly on: 'threads' }
  | { readonly kind: 'ready' };

export type CommentsAccess =
  | 'setting-up'
  | 'pending'
  | 'no-access'
  | 'workspace-read-only'
  | 'granted'
  | 'unconfirmed';

export type CommentsDocument =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'synced-without-id' }
  | { readonly kind: 'identified'; readonly docId: string };

export interface CommentsTabInputs {
  readonly served: CommentsServed;
  readonly cloud: boolean;
  readonly identity: PrincipalStateKind;
  readonly access: CommentsAccess;
  readonly document: CommentsDocument;
}

export type CommentsTabReadiness =
  | Extract<CommentsPanelReadiness, { kind: 'hidden' }>
  | { readonly kind: 'waiting'; readonly on: 'identity' | 'setup' | 'permission' | 'document' }
  | { readonly kind: 'refused'; readonly why: 'no-access' | 'workspace-read-only' }
  | { readonly kind: 'failed'; readonly on: 'identity' | 'document' }
  | { readonly kind: 'open'; readonly docId: string };

function cloudGate({
  identity,
  access,
}: CommentsTabInputs): Exclude<CommentsTabReadiness, { kind: 'open' }> | null {
  switch (identity) {
    case 'resolving':
      return { kind: 'waiting', on: 'identity' };
    case 'failed':
    case 'retrying':
      return { kind: 'failed', on: 'identity' };
    case 'known':
      break;
  }
  switch (access) {
    case 'setting-up':
      return { kind: 'waiting', on: 'setup' };
    case 'pending':
      return { kind: 'waiting', on: 'permission' };
    case 'no-access':
    case 'workspace-read-only':
      return { kind: 'refused', why: access };
    case 'granted':
    case 'unconfirmed':
      return null;
  }
}

export function deriveCommentsTabReadiness(inputs: CommentsTabInputs): CommentsTabReadiness {
  switch (inputs.served) {
    case 'unknown':
      return { kind: 'hidden', why: 'availability-unknown' };
    case 'not-served':
      return { kind: 'hidden', why: 'not-served' };
    case 'served':
      break;
  }
  const refusedOrWaiting = inputs.cloud ? cloudGate(inputs) : null;
  if (refusedOrWaiting !== null) return refusedOrWaiting;
  switch (inputs.document.kind) {
    case 'connecting':
      return { kind: 'waiting', on: 'document' };
    case 'synced-without-id':
      return { kind: 'failed', on: 'document' };
    case 'identified':
      return { kind: 'open', docId: inputs.document.docId };
  }
}

export interface CommentsListInputs {
  readonly cloud: boolean;
  readonly status: CommentsLoadStatus;
  readonly failure: CommentsFailure['reason'] | null;
}

export type CommentsListReadiness =
  | { readonly kind: 'refused'; readonly why: 'forbidden' }
  | { readonly kind: 'waiting'; readonly on: 'threads' }
  | { readonly kind: 'failed'; readonly on: 'threads' }
  | { readonly kind: 'cached'; readonly on: 'threads' }
  | { readonly kind: 'ready' };

export function deriveCommentsListReadiness({
  cloud,
  status,
  failure,
}: CommentsListInputs): CommentsListReadiness {
  if (cloud && failure === 'forbidden') return { kind: 'refused', why: 'forbidden' };
  switch (status) {
    case 'idle':
    case 'loading':
      return { kind: 'waiting', on: 'threads' };
    case 'error':
      return { kind: 'failed', on: 'threads' };
    case 'cached':
      return { kind: 'cached', on: 'threads' };
    case 'ready':
      return { kind: 'ready' };
  }
}

export type CommentsPanelStateLabel =
  | `hidden:${Extract<CommentsPanelReadiness, { kind: 'hidden' }>['why']}`
  | `waiting:${CommentsPanelWait}`
  | `refused:${Extract<CommentsPanelReadiness, { kind: 'refused' }>['why']}`
  | `failed:${Extract<CommentsPanelReadiness, { kind: 'failed' }>['on']}`
  | 'cached:threads'
  | 'ready';

export function commentsPanelStateLabel(
  readiness: CommentsPanelReadiness,
): CommentsPanelStateLabel {
  switch (readiness.kind) {
    case 'hidden':
      return `hidden:${readiness.why}`;
    case 'waiting':
      return `waiting:${readiness.on}`;
    case 'refused':
      return `refused:${readiness.why}`;
    case 'failed':
      return `failed:${readiness.on}`;
    case 'cached':
      return `cached:${readiness.on}`;
    case 'ready':
      return 'ready';
  }
}

export type CommentsPanelEvent = 'derived' | 'unmounted';

export type CommentsPanelTracker = CommentsTransitionTracker<
  CommentsPanelStateLabel,
  CommentsPanelEvent
>;

export function trackCommentsPanel(): CommentsPanelTracker {
  return trackCommentsTransitions<CommentsPanelStateLabel, CommentsPanelEvent>('panel_readiness');
}

export const CommentsPanelTrackerContext = createContext<CommentsPanelTracker>(
  trackCommentsPanel(),
);

export function useCommentsPanelState(readiness: CommentsPanelReadiness): CommentsPanelStateLabel {
  const tracker = use(CommentsPanelTrackerContext);
  const label = commentsPanelStateLabel(readiness);
  useEffect(() => {
    tracker.enter(label, 'derived');
  }, [tracker, label]);
  return label;
}
