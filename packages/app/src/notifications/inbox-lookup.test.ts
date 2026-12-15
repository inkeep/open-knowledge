import { afterEach, describe, expect, test, vi } from 'vitest';
import type { PublicApiConnectOutcome } from '@/lib/public-api-client';

const connectOutcome = vi.hoisted(() => vi.fn<() => Promise<PublicApiConnectOutcome>>());

vi.mock('@/lib/public-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/public-api-client')>()),
  connectPublicApiOutcome: connectOutcome,
}));

const { connectForLookup, lookupRecoveryInterval, lookupRetry } = await import('./inbox-lookup');

afterEach(() => {
  connectOutcome.mockReset();
});

async function lookupError(outcome: () => Promise<PublicApiConnectOutcome>): Promise<Error> {
  connectOutcome.mockImplementation(outcome);
  return connectForLookup().then(
    () => {
      throw new Error('the lookup connected');
    },
    (error: unknown) => error as Error,
  );
}

describe('a lookup that cannot connect', () => {
  test('retries after a credential that is not known yet, up to three times', async () => {
    const error = await lookupError(async () => ({ missing: 'credential' }));
    expect([0, 1, 2, 3].map((failures) => lookupRetry(failures, error))).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  test('does not retry in a window that can never reach the Cloud API', async () => {
    const error = await lookupError(async () => ({ missing: 'origin' }));
    expect(lookupRetry(0, error)).toBe(false);
  });
});

describe('a lookup whose request fails', () => {
  test('retries a timeout once, like the other account reads', () => {
    const timeout = new DOMException('The operation timed out.', 'TimeoutError');
    expect([lookupRetry(0, timeout), lookupRetry(1, timeout)]).toEqual([true, false]);
  });

  test('does not retry an error the shared policy treats as final', () => {
    expect(lookupRetry(0, new Error('refused'))).toBe(false);
  });
});

describe('a lookup that keeps failing', () => {
  test('tries again every 30 seconds while the failure can recover, and stops once it cannot', async () => {
    const late = await lookupError(async () => ({ missing: 'credential' }));
    const never = await lookupError(async () => ({ missing: 'origin' }));
    const state = (status: string, error: Error | null) => ({ state: { status, error } });
    expect(lookupRecoveryInterval(state('error', late))).toBe(30_000);
    expect(
      lookupRecoveryInterval(
        state('error', new DOMException('The operation timed out.', 'TimeoutError')),
      ),
    ).toBe(30_000);
    expect(lookupRecoveryInterval(state('error', never))).toBe(false);
    expect(lookupRecoveryInterval(state('error', new Error('refused')))).toBe(false);
    expect(lookupRecoveryInterval(state('success', null))).toBe(false);
  });
});
