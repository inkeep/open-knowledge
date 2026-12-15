import { describe, expect, test } from 'vitest';
import {
  COMPOSER_SEND_IDLE,
  type ComposerSendEvent,
  type ComposerSendState,
  composerSendBusy,
  composerSendLabel,
  isLatestDispatch,
  sentPayloadKey,
  stepComposerSend,
} from './composer-send-state';

const SENDING: ComposerSendState = {
  inFlight: [{ draftKey: 'draft-a', via: 'send', dispatch: null }],
  dispatches: 2,
  notSent: null,
  heldUntilReady: false,
};

const STEERING: ComposerSendState = {
  inFlight: [{ draftKey: 'draft-a', via: 'steer', dispatch: 2 }],
  dispatches: 2,
  notSent: null,
  heldUntilReady: false,
};

const REFUSED: ComposerSendState = {
  inFlight: [],
  dispatches: 2,
  notSent: { kind: 'refused', code: 'not-ready', reason: null, message: 'Echo is busy' },
  heldUntilReady: false,
};

function run(state: ComposerSendState, events: readonly ComposerSendEvent[]) {
  let current = state;
  const refusals: string[] = [];
  for (const event of events) {
    const step = stepComposerSend(current, event);
    if (step.kind === 'refuse') refusals.push(step.refusal);
    else if (step.kind === 'move') current = step.next;
  }
  return { state: current, refusals };
}

describe('sent payload key', () => {
  test('changes with the wording and with the files the person chose', () => {
    const file = { kind: 'project-file', path: 'notes/spec.md', name: 'spec.md' } as const;
    expect(sentPayloadKey('Review it', [{ ...file }])).toBe(sentPayloadKey('Review it', [file]));
    expect(sentPayloadKey('Review it', [file])).not.toBe(sentPayloadKey('Review it'));
    expect(sentPayloadKey('Review it')).not.toBe(sentPayloadKey('Review it again'));
  });
});

describe('agent chat composer send machine', () => {
  test('a submitted draft is in flight until it settles', () => {
    const { state, refusals } = run(COMPOSER_SEND_IDLE, [
      { kind: 'draft-submitted', draftKey: 'draft-a', via: 'send' },
    ]);
    expect(refusals).toEqual([]);
    expect(composerSendBusy(state)).toBe(true);
    expect(run(state, [{ kind: 'draft-settled', draftKey: 'draft-a' }]).state).toEqual(
      COMPOSER_SEND_IDLE,
    );
  });

  test('only one send runs at a time, while a steer of another draft may run beside it', () => {
    expect(
      run(SENDING, [{ kind: 'draft-submitted', draftKey: 'draft-b', via: 'send' }]).refusals,
    ).toEqual(['send-in-flight']);
    const steered = run(SENDING, [{ kind: 'draft-submitted', draftKey: 'draft-b', via: 'steer' }]);
    expect(steered.refusals).toEqual([]);
    expect(steered.state.inFlight.map((entry) => entry.draftKey)).toEqual(['draft-a', 'draft-b']);
    expect(
      run(STEERING, [{ kind: 'draft-submitted', draftKey: 'draft-b', via: 'send' }]).refusals,
    ).toEqual([]);
  });

  test('the same draft is never in flight twice, by either route', () => {
    for (const via of ['send', 'steer'] as const) {
      expect(
        run(STEERING, [{ kind: 'draft-submitted', draftKey: 'draft-a', via }]).refusals,
      ).toEqual(['draft-in-flight']);
    }
  });

  test('a dispatch is the latest until another draft is dispatched after it', () => {
    const first = run(COMPOSER_SEND_IDLE, [
      { kind: 'draft-submitted', draftKey: 'draft-a', via: 'send' },
      { kind: 'draft-submitted', draftKey: 'draft-b', via: 'steer' },
    ]).state;
    expect(isLatestDispatch(first, 'draft-a')).toBe(false);
    const dispatchedA = run(first, [{ kind: 'draft-dispatched', draftKey: 'draft-a' }]).state;
    expect(isLatestDispatch(dispatchedA, 'draft-a')).toBe(true);
    const dispatchedB = run(dispatchedA, [{ kind: 'draft-dispatched', draftKey: 'draft-b' }]).state;
    expect(isLatestDispatch(dispatchedB, 'draft-a')).toBe(false);
    expect(isLatestDispatch(dispatchedB, 'draft-b')).toBe(true);
  });

  test('events about a draft that is not in flight are refused and change nothing', () => {
    const { state, refusals } = run(SENDING, [
      { kind: 'draft-dispatched', draftKey: 'draft-z' },
      { kind: 'draft-settled', draftKey: 'draft-z' },
    ]);
    expect(refusals).toEqual(['draft-not-in-flight', 'draft-not-in-flight']);
    expect(state).toBe(SENDING);
  });

  test('a message not sent is kept until a later message is accepted', () => {
    const refused = run(SENDING, [
      {
        kind: 'message-not-sent',
        notSent: { kind: 'refused', code: 'not-ready', reason: null, message: 'Echo is busy' },
        payloadKey: 'payload-a',
      },
      { kind: 'draft-settled', draftKey: 'draft-a' },
    ]).state;
    expect(refused).toEqual(REFUSED);
    expect(run(refused, [{ kind: 'message-accepted' }]).state.notSent).toBeNull();
    expect(stepComposerSend(COMPOSER_SEND_IDLE, { kind: 'message-accepted' })).toEqual({
      kind: 'stay',
    });
  });

  test('a retry of the same message that never left, after its answer was lost, keeps the earlier warning', () => {
    const { state } = run(COMPOSER_SEND_IDLE, [
      { kind: 'message-not-sent', notSent: { kind: 'unconfirmed' }, payloadKey: 'payload-a' },
      { kind: 'message-not-sent', notSent: { kind: 'not-sent' }, payloadKey: 'payload-a' },
    ]);
    expect(composerSendLabel(state)).toBe('unconfirmed');
    expect(
      composerSendLabel(
        run(COMPOSER_SEND_IDLE, [
          { kind: 'message-not-sent', notSent: { kind: 'not-sent' }, payloadKey: 'payload-a' },
        ]).state,
      ),
    ).toBe('not-sent');
  });

  test('a send of another message that never left says it was not sent, after an earlier answer was lost', () => {
    const { state } = run(COMPOSER_SEND_IDLE, [
      { kind: 'message-not-sent', notSent: { kind: 'unconfirmed' }, payloadKey: 'payload-a' },
      { kind: 'message-not-sent', notSent: { kind: 'not-sent' }, payloadKey: 'payload-b' },
    ]);
    expect(composerSendLabel(state)).toBe('not-sent');
  });

  test('a send held for a starting agent is held once and released once', () => {
    const held = run(COMPOSER_SEND_IDLE, [{ kind: 'send-held' }]).state;
    expect(held.heldUntilReady).toBe(true);
    expect(stepComposerSend(held, { kind: 'send-held' })).toEqual({ kind: 'stay' });
    expect(run(held, [{ kind: 'hold-released' }]).state).toEqual(COMPOSER_SEND_IDLE);
    expect(stepComposerSend(COMPOSER_SEND_IDLE, { kind: 'hold-released' })).toEqual({
      kind: 'stay',
    });
  });

  test('labels name what the composer is doing and why a message did not go', () => {
    expect(
      [
        COMPOSER_SEND_IDLE,
        SENDING,
        REFUSED,
        {
          ...REFUSED,
          notSent: { kind: 'unconfirmed', payloadKey: 'payload-a' },
        } satisfies ComposerSendState,
        { ...REFUSED, notSent: { kind: 'not-sent' } } satisfies ComposerSendState,
        { ...SENDING, notSent: REFUSED.notSent } satisfies ComposerSendState,
        { ...REFUSED, heldUntilReady: true } satisfies ComposerSendState,
        { ...SENDING, heldUntilReady: true } satisfies ComposerSendState,
        {
          ...REFUSED,
          notSent: { kind: 'refused', code: 'not-ready', reason: 'retrying', message: 'x' },
        } satisfies ComposerSendState,
        {
          ...REFUSED,
          notSent: { kind: 'refused', code: 'agent-exited', reason: null, message: 'x' },
        } satisfies ComposerSendState,
      ].map(composerSendLabel),
    ).toEqual([
      'idle',
      'sending',
      'refused:not-ready',
      'unconfirmed',
      'not-sent',
      'sending',
      'held',
      'sending',
      'refused:not-ready:retrying',
      'refused:agent-exited',
    ]);
  });
});
