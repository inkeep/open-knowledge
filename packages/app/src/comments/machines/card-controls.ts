import { useEffect, useState } from 'react';
import type { CardActionKind, CardActionState } from './card-action-machine';
import type { PrincipalStateKind } from './principal-machine';
import { trackCommentsTransitions } from './transition-telemetry';

export type CardPrincipal =
  | { readonly kind: 'known'; readonly id: string }
  | { readonly kind: 'resolving' | 'retrying' | 'failed' };

export function cardPrincipal(
  principalId: string | null,
  readiness: PrincipalStateKind = 'resolving',
): CardPrincipal {
  if (principalId !== null) return { kind: 'known', id: principalId };
  return { kind: readiness === 'known' ? 'resolving' : readiness };
}

export type ThreadCardWait = 'principal' | 'list' | 'selection' | 'action';

export type ThreadCardControlsState =
  | { readonly kind: 'ready' }
  | { readonly kind: 'held' }
  | { readonly kind: 'waiting'; readonly on: ThreadCardWait }
  | { readonly kind: 'failed'; readonly on: 'principal' };

export type CardControlHiddenWhy =
  | 'other-document'
  | 'principal-unknown'
  | 'principal-failed'
  | 'not-author'
  | 'not-selected'
  | 'resolved';

export type CardControl =
  | { readonly kind: 'enabled' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'blocked'; readonly on: 'action' | 'list' }
  | { readonly kind: 'hidden'; readonly why: CardControlHiddenWhy };

export interface ThreadCardControlsInputs {
  readonly principal: CardPrincipal;
  readonly selected: boolean;
  readonly allowUnopenedEdit: boolean;
  readonly held: boolean;
  readonly action: CardActionState;
  readonly replying: boolean;
  readonly deletable: boolean;
  readonly thread: {
    readonly status: 'open' | 'resolved';
    readonly authoredBy: (principalId: string) => boolean;
    readonly messageCount: number;
  };
}

export interface MessageControls {
  readonly edit: CardControl;
  readonly delete: CardControl;
}

export interface ThreadCardControls {
  readonly state: ThreadCardControlsState;
  readonly resolve: CardControl;
  readonly deleteThread: CardControl;
  readonly reply: CardControl;
  readonly reattach: CardControl;
  readonly retryAgent: CardControl;
}

const ENABLED: CardControl = Object.freeze({ kind: 'enabled' });
const BUSY: CardControl = Object.freeze({ kind: 'busy' });
const hidden = (why: CardControlHiddenWhy): CardControl => ({ kind: 'hidden', why });

function deriveState({
  principal,
  selected,
  held,
  action,
  replying,
}: ThreadCardControlsInputs): ThreadCardControlsState {
  if (action.kind === 'applying' || replying) return { kind: 'waiting', on: 'action' };
  if (action.kind === 'confirming') return { kind: 'waiting', on: 'list' };
  if (held) return { kind: 'held' };
  switch (principal.kind) {
    case 'resolving':
    case 'retrying':
      return { kind: 'waiting', on: 'principal' };
    case 'failed':
      return { kind: 'failed', on: 'principal' };
    case 'known':
      break;
  }
  return selected ? { kind: 'ready' } : { kind: 'waiting', on: 'selection' };
}

function operable(
  inputs: ThreadCardControlsInputs,
  own: readonly CardActionKind[],
  replies = false,
): CardControl {
  const { action, replying } = inputs;
  if (action.kind === 'applying') {
    return own.includes(action.action) ? BUSY : { kind: 'blocked', on: 'action' };
  }
  if (action.kind === 'confirming') return { kind: 'blocked', on: 'list' };
  if (replying) return replies ? BUSY : { kind: 'blocked', on: 'action' };
  return ENABLED;
}

function authored(
  inputs: ThreadCardControlsInputs,
  authoredBy: (principalId: string) => boolean,
): CardControlHiddenWhy | null {
  switch (inputs.principal.kind) {
    case 'resolving':
    case 'retrying':
      return 'principal-unknown';
    case 'failed':
      return 'principal-failed';
    case 'known':
      return authoredBy(inputs.principal.id) ? null : 'not-author';
  }
}

function threadDelete(inputs: ThreadCardControlsInputs): CardControl {
  const why = !inputs.deletable
    ? 'other-document'
    : (authored(inputs, inputs.thread.authoredBy) ?? (inputs.selected ? null : 'not-selected'));
  return why === null ? operable(inputs, ['delete-thread']) : hidden(why);
}

export function deriveMessageControls(
  inputs: ThreadCardControlsInputs,
  authoredBy: (principalId: string) => boolean,
): MessageControls {
  const editWhy =
    authored(inputs, authoredBy) ??
    (inputs.selected || inputs.allowUnopenedEdit ? null : 'not-selected');
  return {
    edit: editWhy === null ? operable(inputs, []) : hidden(editWhy),
    delete:
      inputs.thread.messageCount === 1
        ? threadDelete(inputs)
        : operable(inputs, ['delete-message']),
  };
}

export function deriveThreadCardControls(inputs: ThreadCardControlsInputs): ThreadCardControls {
  const { thread, selected } = inputs;
  return {
    state: deriveState(inputs),
    resolve: operable(inputs, ['resolve', 'reopen']),
    deleteThread: threadDelete(inputs),
    reply:
      thread.status !== 'open'
        ? hidden('resolved')
        : selected
          ? operable(inputs, [], true)
          : hidden('not-selected'),
    reattach: operable(inputs, ['reattach']),
    retryAgent: operable(inputs, ['retry-agent']),
  };
}

export function cardControlShown(control: CardControl): boolean {
  return control.kind !== 'hidden';
}

export function cardControlDisabled(control: CardControl): boolean {
  return control.kind === 'busy' || control.kind === 'blocked';
}

export type ThreadCardControlsLabel =
  | 'ready'
  | 'held'
  | `waiting:${ThreadCardWait}`
  | 'failed:principal';

export function threadCardControlsLabel(state: ThreadCardControlsState): ThreadCardControlsLabel {
  switch (state.kind) {
    case 'ready':
    case 'held':
      return state.kind;
    case 'waiting':
      return `waiting:${state.on}`;
    case 'failed':
      return `failed:${state.on}`;
  }
}

export function useReportedThreadCardControls(
  state: ThreadCardControlsState,
): ThreadCardControlsLabel {
  const label = threadCardControlsLabel(state);
  const [tracker] = useState(() =>
    trackCommentsTransitions<ThreadCardControlsLabel, 'derived'>('card_controls', label),
  );
  useEffect(() => {
    tracker.enter(label, 'derived');
  }, [tracker, label]);
  return label;
}
