import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { acceptInvitation, pageFailure } from '@/components/invitation/invitation-data';
import { joinSetupWorkspace } from '@/components/setup/setup-workspace';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { joinInvitedWorkspace } from '@/lib/invitations-for-you-actions';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';

const { endAccountSession } = vi.hoisted(() => ({ endAccountSession: vi.fn() }));

vi.mock('@/lib/data/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/resource')>()),
  endAccountSession,
}));

beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: 'https://cloud.example.test' as CloudServer,
      onSignedIn: () => {},
    }),
  );
});

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://cloud.example.test' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const refusal = (status: number, code: string, data?: Record<string, unknown>) => () =>
  publicApiError(status, code, code, data);

const ANSWERS = {
  'signed out': refusal(401, 'UNAUTHORIZED'),
  'forbidden without a reason': refusal(403, 'FORBIDDEN'),
  'refused while read-only': refusal(409, 'WORKSPACE_READ_ONLY', {
    reasons: ['workspace_read_only'],
  }),
  'refused for the role while also read-only': refusal(403, 'INSUFFICIENT_ROLE', {
    reasons: ['insufficient_role', 'workspace_read_only'],
  }),
  'forbidden as unusable': refusal(403, 'FORBIDDEN', {
    reason: 'invitation_unusable',
    retryable: false,
  }),
  'not found': refusal(404, 'NOT_FOUND'),
  'conflict without a reason': refusal(409, 'CONFLICT'),
  'conflict with a later cause': refusal(409, 'A_LATER_CAUSE'),
  'conflict as unusable': refusal(409, 'INVITATION_UNUSABLE'),
  'conflict as answered': refusal(409, 'INVITATION_ANSWERED'),
  'conflict while busy': refusal(409, 'CONCURRENT_OPERATION'),
  'conflict needing an administrator': refusal(409, 'ADMINISTRATOR_REQUIRED'),
  'conflict on a blocked brain': refusal(409, 'BRAIN_ACCESS_BLOCKED', {}),
  'conflict on a brain setting up': refusal(409, 'BRAIN_SETTING_UP'),
  'conflict at the membership limit': refusal(409, 'WORKSPACE_MEMBERSHIP_LIMIT'),
  'conflict on a failed seat payment': refusal(409, 'SEAT_BILLING_REFUSED', {
    seatRefusal: 'payment_failed',
  }),
  'conflict on blocked seat billing': refusal(409, 'SEAT_BILLING_REFUSED', {
    seatRefusal: 'billing_blocked',
  }),
  'seat billing unavailable': refusal(503, 'BILLING_UNAVAILABLE', { seat: true }),
  unavailable: refusal(503, 'SERVICE_UNAVAILABLE'),
  'a 503 under a code this build does not know': refusal(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'),
  'rate limited': refusal(429, 'TOO_MANY_REQUESTS'),
  'server error': refusal(500, 'INTERNAL_SERVER_ERROR'),
  'invalid request': refusal(400, 'BAD_REQUEST'),
  'a dropped connection': () => {
    throw new TypeError('Failed to fetch');
  },
} satisfies Record<string, () => Response>;

type Answer = keyof typeof ANSWERS;

function api(answer: Answer) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => ANSWERS[answer](),
  });
}

const CALLERS = {
  'invitation page accept': async (answer: Answer) => {
    const result = await acceptInvitation(api(answer), 'inv-1');
    return result.ok ? 'ok' : result.reason;
  },
  'inbox join': async (answer: Answer) => {
    const result = await joinInvitedWorkspace(api(answer), 'u1', {
      id: 'inv-1',
      workspaceId: 'w1',
      workspaceName: 'Acme',
    });
    return result.ok ? 'ok' : result.reason;
  },
  'setup company join': async (answer: Answer) => {
    const result = await joinSetupWorkspace(api(answer), 'w1');
    return result.ok ? 'ok' : result.reason;
  },
} as const;

type Caller = keyof typeof CALLERS;

const EXPECTED: Record<Answer, Record<Caller, string>> = {
  'signed out': {
    'invitation page accept': 'signed-out',
    'inbox join': 'signed-out',
    'setup company join': 'signed-out',
  },
  'forbidden without a reason': {
    'invitation page accept': 'refused',
    'inbox join': 'unusable',
    'setup company join': 'invitation-blocked',
  },
  'refused while read-only': {
    'invitation page accept': 'workspace-read-only',
    'inbox join': 'workspace-read-only',
    'setup company join': 'failed',
  },
  'refused for the role while also read-only': {
    'invitation page accept': 'refused',
    'inbox join': 'unusable',
    'setup company join': 'invitation-blocked',
  },
  'forbidden as unusable': {
    'invitation page accept': 'refused',
    'inbox join': 'unusable',
    'setup company join': 'invitation-blocked',
  },
  'not found': {
    'invitation page accept': 'refused',
    'inbox join': 'unusable',
    'setup company join': 'not-eligible',
  },
  'conflict without a reason': {
    'invitation page accept': 'refused',
    'inbox join': 'failed',
    'setup company join': 'failed',
  },
  'conflict with a later cause': {
    'invitation page accept': 'refused',
    'inbox join': 'failed',
    'setup company join': 'failed',
  },
  'conflict as unusable': {
    'invitation page accept': 'refused',
    'inbox join': 'unusable',
    'setup company join': 'failed',
  },
  'conflict as answered': {
    'invitation page accept': 'refused',
    'inbox join': 'failed',
    'setup company join': 'failed',
  },
  'conflict while busy': {
    'invitation page accept': 'busy',
    'inbox join': 'busy',
    'setup company join': 'failed',
  },
  'conflict needing an administrator': {
    'invitation page accept': 'administrator-required',
    'inbox join': 'administrator-required',
    'setup company join': 'failed',
  },
  'conflict on a blocked brain': {
    'invitation page accept': 'brain-access-blocked',
    'inbox join': 'brain-access-blocked',
    'setup company join': 'brain-access-blocked',
  },
  'conflict on a brain setting up': {
    'invitation page accept': 'brain-setting-up',
    'inbox join': 'brain-setting-up',
    'setup company join': 'brain-setting-up',
  },
  'conflict at the membership limit': {
    'invitation page accept': 'membership-limit',
    'inbox join': 'membership-limit',
    'setup company join': 'membership-limit',
  },
  'conflict on a failed seat payment': {
    'invitation page accept': 'seat-payment-failed',
    'inbox join': 'seat-payment-failed',
    'setup company join': 'seat-payment-failed',
  },
  'conflict on blocked seat billing': {
    'invitation page accept': 'seat-billing-blocked',
    'inbox join': 'seat-billing-blocked',
    'setup company join': 'seat-billing-blocked',
  },
  'seat billing unavailable': {
    'invitation page accept': 'seat-billing-unavailable',
    'inbox join': 'seat-billing-unavailable',
    'setup company join': 'seat-billing-unavailable',
  },
  unavailable: {
    'invitation page accept': 'unavailable',
    'inbox join': 'unavailable',
    'setup company join': 'unavailable',
  },
  'a 503 under a code this build does not know': {
    'invitation page accept': 'unknown',
    'inbox join': 'unconfirmed',
    'setup company join': 'unconfirmed',
  },
  'rate limited': {
    'invitation page accept': 'unavailable',
    'inbox join': 'unavailable',
    'setup company join': 'unavailable',
  },
  'server error': {
    'invitation page accept': 'unknown',
    'inbox join': 'unconfirmed',
    'setup company join': 'unconfirmed',
  },
  'invalid request': {
    'invitation page accept': 'unavailable',
    'inbox join': 'failed',
    'setup company join': 'failed',
  },
  'a dropped connection': {
    'invitation page accept': 'unknown',
    'inbox join': 'unconfirmed',
    'setup company join': 'unconfirmed',
  },
};

const CASES = (Object.keys(EXPECTED) as Answer[]).flatMap((answer) =>
  (Object.keys(CALLERS) as Caller[]).map((caller) => [answer, caller] as const),
);

describe('each surface that answers an invitation reads a refusal its own way', () => {
  test.each(CASES)('%s, through the %s', async (answer, caller) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await CALLERS[caller](answer)).toBe(EXPECTED[answer][caller]);
  });

  test.each([
    ['inbox join', 'offline'],
    ['setup company join', 'offline'],
    ['invitation page accept', 'unknown'],
  ] as const)(
    'a connection dropped while the browser reports offline, through the %s',
    async (caller, expected) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubGlobal('navigator', { onLine: false });
      expect(await CALLERS[caller]('a dropped connection')).toBe(expected);
    },
  );
});

describe('the invitation page after a refusal', () => {
  test.each([
    ['forbidden without a reason', 'new-invitation'],
    ['forbidden as unusable', 'new-invitation'],
    ['not found', 'new-invitation'],
    ['conflict as unusable', 'new-invitation'],
    ['conflict with a later cause', 'new-invitation'],
    ['conflict without a reason', 'contact-support'],
  ] as const)('advises on %s: %s', async (answer, advice) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await acceptInvitation(api(answer), 'inv-1')).toEqual({
      ok: false,
      reason: 'refused',
      advice,
    });
  });
});

describe('the shell join carries what the invitation page advises from', () => {
  test.each([
    'forbidden without a reason',
    'not found',
    'conflict as unusable',
    'conflict as answered',
    'conflict with a later cause',
    'conflict without a reason',
    'invalid request',
  ] as const)('on %s', async (answer) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = await acceptInvitation(api(answer), 'inv-1');
    const shell = await joinInvitedWorkspace(api(answer), 'u1', {
      id: 'inv-1',
      workspaceId: 'w1',
      workspaceName: 'Acme',
    });
    if (shell.ok || shell.classified === undefined)
      throw new Error('Expected a classified failure');
    expect({ ok: false, ...pageFailure(shell.classified) }).toEqual(page);
  });
});

describe('a refusal that says the session ended', () => {
  test.each([
    ['signed out', 1],
    ['forbidden without a reason', 0],
    ['unavailable', 0],
  ] as const)(
    'ends the account session on %s through the invitation page: %i call',
    async (answer, calls) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      endAccountSession.mockClear();
      await acceptInvitation(api(answer), 'inv-1');
      expect(endAccountSession).toHaveBeenCalledTimes(calls);
    },
  );
});
