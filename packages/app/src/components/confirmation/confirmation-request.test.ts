import { describe, expect, test } from 'vitest';
import {
  type ConfirmationRequest,
  confirmationReturnFocus,
  nextConfirmationRequest,
} from './confirmation-request';

const element = (connected: boolean) => ({ isConnected: connected }) as HTMLElement;

describe('nextConfirmationRequest', () => {
  test('asking opens the request for its target and counts the attempt from one', () => {
    const button = element(true);
    expect(nextConfirmationRequest(null, { type: 'ask', target: 'kai', trigger: button })).toEqual({
      target: 'kai',
      trigger: button,
      open: true,
      settled: false,
      attempt: 1,
    });
  });

  test('closing keeps the target and attempt so the dialog can animate out, and asking again starts a new attempt', () => {
    const opened = nextConfirmationRequest<string>(null, {
      type: 'ask',
      target: 'kai',
      trigger: null,
    });
    const closed = nextConfirmationRequest(opened, { type: 'close' });
    expect(closed).toEqual({
      target: 'kai',
      trigger: null,
      open: false,
      settled: false,
      attempt: 1,
    });
    expect(nextConfirmationRequest(closed, { type: 'close' })).toBe(closed);
    expect(nextConfirmationRequest(closed, { type: 'ask', target: 'lee', trigger: null })).toEqual({
      target: 'lee',
      trigger: null,
      open: true,
      settled: false,
      attempt: 2,
    });
  });

  test('settling closes the request and records that its row is gone, until the next ask', () => {
    const opened = nextConfirmationRequest<string>(null, {
      type: 'ask',
      target: 'kai',
      trigger: null,
    });
    const settled = nextConfirmationRequest(opened, { type: 'settle' });
    expect(settled).toEqual({
      target: 'kai',
      trigger: null,
      open: false,
      settled: true,
      attempt: 1,
    });
    expect(nextConfirmationRequest(settled, { type: 'settle' })).toBe(settled);
    expect(
      nextConfirmationRequest(settled, { type: 'ask', target: 'kai', trigger: null }),
    ).toMatchObject({
      open: true,
      settled: false,
      attempt: 2,
    });
  });

  test('closing or settling with nothing asked stays empty', () => {
    expect(nextConfirmationRequest<string>(null, { type: 'close' })).toBeNull();
    expect(nextConfirmationRequest<string>(null, { type: 'settle' })).toBeNull();
  });
});

describe('confirmationReturnFocus', () => {
  const fallback = element(true);

  test.each([
    { case: 'the trigger is still on the page', trigger: true, settled: false, back: 'trigger' },
    { case: 'the trigger left the page', trigger: false, settled: false, back: 'fallback' },
    { case: 'there was no trigger', trigger: null, settled: false, back: 'fallback' },
    {
      case: 'the confirmed change took the row away',
      trigger: true,
      settled: true,
      back: 'fallback',
    },
  ] as const)('focus returns to the $back when $case', ({ trigger, settled, back }) => {
    const request: Pick<ConfirmationRequest<unknown>, 'trigger' | 'settled'> = {
      trigger: trigger === null ? null : element(trigger),
      settled,
    };
    expect(confirmationReturnFocus(request, fallback)).toBe(
      back === 'trigger' ? request.trigger : fallback,
    );
  });

  test('a dialog may fall back to its default focus', () => {
    expect(confirmationReturnFocus({ trigger: element(false), settled: false }, true)).toBe(true);
  });
});
