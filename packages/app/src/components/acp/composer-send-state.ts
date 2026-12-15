import type {
  AttachmentPart,
  ThreadErrorCode,
  ThreadRefusalReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { PromptReceipt } from '@/lib/acp/thread-client';
import { type MachineStep, move, refuse, STAY, type ThreadMachine } from '@/lib/acp/thread-machine';

export type ComposerSendVia = 'send' | 'steer';

export interface ComposerDraftInFlight {
  readonly draftKey: string;
  readonly via: ComposerSendVia;
  readonly dispatch: number | null;
}

export type MessageNotSent = Exclude<PromptReceipt, { readonly kind: 'accepted' }>;

export type ComposerNotSent =
  | Exclude<MessageNotSent, { readonly kind: 'unconfirmed' }>
  | { readonly kind: 'unconfirmed'; readonly payloadKey: string };

export interface ComposerSendState {
  readonly inFlight: readonly ComposerDraftInFlight[];
  readonly dispatches: number;
  readonly notSent: ComposerNotSent | null;
  readonly heldUntilReady: boolean;
}

export type ComposerSendEvent =
  | { readonly kind: 'draft-submitted'; readonly draftKey: string; readonly via: ComposerSendVia }
  | { readonly kind: 'draft-dispatched'; readonly draftKey: string }
  | { readonly kind: 'draft-settled'; readonly draftKey: string }
  | { readonly kind: 'message-accepted' }
  | {
      readonly kind: 'message-not-sent';
      readonly notSent: MessageNotSent;
      readonly payloadKey: string;
    }
  | { readonly kind: 'send-held' }
  | { readonly kind: 'hold-released' };

export type ComposerSendRefusal = 'send-in-flight' | 'draft-in-flight' | 'draft-not-in-flight';

export type ComposerSendLabel =
  | 'idle'
  | 'sending'
  | 'held'
  | `refused:${ThreadErrorCode}`
  | `refused:not-ready:${ThreadRefusalReason}`
  | 'unconfirmed'
  | 'not-sent';

export const COMPOSER_SEND_IDLE: ComposerSendState = Object.freeze({
  inFlight: [],
  dispatches: 0,
  notSent: null,
  heldUntilReady: false,
});

export function sentPayloadKey(
  content: string,
  attachments: readonly AttachmentPart[] = [],
  shownAs?: string,
): string {
  return JSON.stringify([content.trim(), shownAs ?? null, attachments]);
}

export function composerSendBusy(state: ComposerSendState): boolean {
  return state.inFlight.length > 0;
}

export function isLatestDispatch(state: ComposerSendState, draftKey: string): boolean {
  return state.inFlight.find((entry) => entry.draftKey === draftKey)?.dispatch === state.dispatches;
}

export function stepComposerSend(
  state: ComposerSendState,
  event: ComposerSendEvent,
): MachineStep<ComposerSendState, ComposerSendRefusal> {
  switch (event.kind) {
    case 'draft-submitted':
      if (state.inFlight.some((entry) => entry.draftKey === event.draftKey))
        return refuse('draft-in-flight');
      if (event.via === 'send' && state.inFlight.some((entry) => entry.via === 'send'))
        return refuse('send-in-flight');
      return move({
        ...state,
        inFlight: [...state.inFlight, { draftKey: event.draftKey, via: event.via, dispatch: null }],
      });
    case 'draft-dispatched': {
      if (!state.inFlight.some((entry) => entry.draftKey === event.draftKey))
        return refuse('draft-not-in-flight');
      const dispatches = state.dispatches + 1;
      return move({
        ...state,
        dispatches,
        inFlight: state.inFlight.map((entry) =>
          entry.draftKey === event.draftKey ? { ...entry, dispatch: dispatches } : entry,
        ),
      });
    }
    case 'draft-settled':
      return state.inFlight.some((entry) => entry.draftKey === event.draftKey)
        ? move({
            ...state,
            inFlight: state.inFlight.filter((entry) => entry.draftKey !== event.draftKey),
          })
        : refuse('draft-not-in-flight');
    case 'message-accepted':
      return state.notSent === null ? STAY : move({ ...state, notSent: null });
    case 'message-not-sent':
      return move({
        ...state,
        notSent:
          event.notSent.kind === 'unconfirmed'
            ? { kind: 'unconfirmed', payloadKey: event.payloadKey }
            : event.notSent.kind === 'not-sent' &&
                state.notSent?.kind === 'unconfirmed' &&
                state.notSent.payloadKey === event.payloadKey
              ? state.notSent
              : event.notSent,
      });
    case 'send-held':
      return state.heldUntilReady ? STAY : move({ ...state, heldUntilReady: true });
    case 'hold-released':
      return state.heldUntilReady ? move({ ...state, heldUntilReady: false }) : STAY;
    default:
      return event satisfies never;
  }
}

export function composerSendLabel(state: ComposerSendState): ComposerSendLabel {
  if (composerSendBusy(state)) return 'sending';
  if (state.heldUntilReady) return 'held';
  if (state.notSent === null) return 'idle';
  if (state.notSent.kind === 'unconfirmed' || state.notSent.kind === 'not-sent')
    return state.notSent.kind;
  return state.notSent.reason === null
    ? `refused:${state.notSent.code}`
    : `refused:not-ready:${state.notSent.reason}`;
}

export const COMPOSER_SEND_MACHINE: ThreadMachine<
  ComposerSendState,
  ComposerSendEvent,
  ComposerSendRefusal,
  ComposerSendLabel
> = {
  name: 'composer_send',
  initial: COMPOSER_SEND_IDLE,
  step: stepComposerSend,
  label: composerSendLabel,
};
