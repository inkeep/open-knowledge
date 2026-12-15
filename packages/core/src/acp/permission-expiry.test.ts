import { describe, expect, test } from 'vitest';
import { permissionRequestExpired } from './permission-expiry.ts';
import type { PermissionResolutionReason } from './thread-protocol.ts';

const MINUTE = 60 * 1000;
const REQUESTED_AT = 1_760_000_000_000;

function resolvedAfter(
  waitedMs: number,
  resolution: { optionId?: string | null; auto?: boolean; reason?: PermissionResolutionReason },
) {
  return {
    optionId: resolution.optionId ?? null,
    auto: resolution.auto ?? true,
    ...(resolution.reason !== undefined ? { reason: resolution.reason } : {}),
    ts: REQUESTED_AT + waitedMs,
  };
}

describe('permissionRequestExpired', () => {
  test('a request the timeout resolved is expired', () => {
    expect(
      permissionRequestExpired({ ts: REQUESTED_AT }, resolvedAfter(50, { reason: 'timeout' })),
    ).toBe(true);
  });

  test.each<PermissionResolutionReason>(['cancelled', 'steered', 'closed', 'exited'])(
    'a request resolved because the turn was %s is not expired, even after the full wait',
    (reason) => {
      expect(
        permissionRequestExpired({ ts: REQUESTED_AT }, resolvedAfter(10 * MINUTE, { reason })),
      ).toBe(false);
    },
  );

  test('an older resolution without a reason is expired once the request waited the full 10 minutes', () => {
    expect(permissionRequestExpired({ ts: REQUESTED_AT }, resolvedAfter(10 * MINUTE, {}))).toBe(
      true,
    );
  });

  test('an older resolution without a reason still counts as expired when the timer fired a few milliseconds before the request time plus 10 minutes', () => {
    expect(permissionRequestExpired({ ts: REQUESTED_AT }, resolvedAfter(10 * MINUTE - 5, {}))).toBe(
      true,
    );
  });

  test('an older resolution without a reason is not expired when the request waited less than the timeout', () => {
    expect(permissionRequestExpired({ ts: REQUESTED_AT }, resolvedAfter(9 * MINUTE, {}))).toBe(
      false,
    );
    expect(
      permissionRequestExpired({ ts: REQUESTED_AT }, resolvedAfter(10 * MINUTE - 2_000, {})),
    ).toBe(false);
  });

  test('an older answered, auto-approved or person-cancelled resolution is never expired', () => {
    const answered = resolvedAfter(10 * MINUTE, { optionId: 'allow', auto: false });
    const autoApproved = resolvedAfter(10 * MINUTE, { optionId: 'allow', auto: true });
    const personCancelled = resolvedAfter(10 * MINUTE, { optionId: null, auto: false });
    expect(permissionRequestExpired({ ts: REQUESTED_AT }, answered)).toBe(false);
    expect(permissionRequestExpired({ ts: REQUESTED_AT }, autoApproved)).toBe(false);
    expect(permissionRequestExpired({ ts: REQUESTED_AT }, personCancelled)).toBe(false);
  });
});
