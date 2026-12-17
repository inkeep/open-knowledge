import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  createSetupWorkspace,
  type InviteOutcome,
  inviteNeedsRetry,
  sendWorkspaceInvitations,
  subscribeBeforeLeavingSetup,
  suggestPersonName,
  workspaceAliasPreview,
} from './setup-workspace';

const RETRY_AT = '2026-12-01T18:30:00.000Z';

type Answer = (email: string) => Response;

function limit(kind: 'workspace' | 'email' | 'inviter'): Answer {
  return () =>
    publicApiError(409, 'INVITATION_LIMIT', 'INVITATION_LIMIT', {
      limit: kind,
      maximum: 10,
      retryAt: RETRY_AT,
    });
}

const ANSWERS = {
  futureKind: () => Response.json({ kind: 'group' }, { status: 201 }),
  futureOff: () => Response.json({ kind: 'group', emailDelivery: 'off' }, { status: 201 }),
  futureFailed: () =>
    Response.json(
      {
        kind: 'group',
        emailDelivery: 'failed',
        invitationUrl: 'https://cloud.example.test/invitations/i-1',
      },
      { status: 201 },
    ),
  sent: (email) =>
    Response.json(
      {
        kind: 'workspace',
        id: 'i-1',
        workspaceId: 'w-1',
        email,
        role: 'member',
        status: 'pending',
        createdAt: '2026-12-01T00:00:00.000Z',
        expiresAt: '2026-12-15T00:00:00.000Z',
        invitedBy: { id: 'user-inviter', name: 'Ada', email: 'ada@example.test', image: null },
        brains: [],
        invitationUrl: 'https://cloud.example.test/invitations/i-1',
        emailDelivery: 'sent',
      },
      { status: 201 },
    ),
  workspaceLimit: limit('workspace'),
  inviterLimit: limit('inviter'),
  emailLimit: limit('email'),
  alreadyInvited: () => publicApiError(409, 'ALREADY_INVITED', 'ALREADY_INVITED'),
  alreadyMember: () => publicApiError(409, 'RECIPIENT_IS_MEMBER', 'RECIPIENT_IS_MEMBER'),
  forbidden: () => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN'),
  gone: () => publicApiError(404, 'NOT_FOUND', 'Workspace not found', { resource: 'workspace' }),
  personalWorkspace: () =>
    publicApiError(409, 'TEAM_WORKSPACE_REQUIRED', 'TEAM_WORKSPACE_REQUIRED', {
      reasons: ['team_workspace_required'],
    }),
  companyDomainRequired: () =>
    publicApiError(409, 'COMPANY_DOMAIN_REQUIRED', 'COMPANY_DOMAIN_REQUIRED', {
      reasons: ['company_domain_required'],
    }),
  laterWorkspaceRule: () =>
    publicApiError(409, 'INVITATIONS_PAUSED', 'INVITATIONS_PAUSED', {
      reasons: ['invitations_paused'],
    }),
  laterConflict: () =>
    publicApiError(409, 'CONFLICT', 'CONFLICT', { reason: 'invitations_paused', retryable: false }),
  outsideDomains: () => publicApiError(403, 'OUTSIDE_COMPANY_DOMAINS', 'OUTSIDE_COMPANY_DOMAINS'),
  signedOut: () => publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED'),
  unavailable: () => publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
  laterOutage: () =>
    publicApiError(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'),
  dropped: () => {
    throw new TypeError('Failed to fetch');
  },
} satisfies Record<string, Answer>;

type AnswerName = keyof typeof ANSWERS;

async function requestEmail(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  const body: unknown =
    input instanceof Request ? await input.clone().json() : JSON.parse(String(init?.body));
  if (typeof body === 'object' && body !== null && 'email' in body) return String(body.email);
  throw new Error('the invitation request carries no email');
}

async function send(answers: readonly AnswerName[]) {
  const emails = answers.map((_, index) => `p${index}@example.com`);
  const asked: string[] = [];
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async (input, init) => {
      const email = await requestEmail(input, init);
      asked.push(email);
      return ANSWERS[answers[emails.indexOf(email)] ?? 'sent'](email);
    },
  });
  const batch = await sendWorkspaceInvitations(api, 'w-1', emails);
  return {
    asked,
    outcomes: batch.results.map(({ outcome }) => outcome),
    offline: batch.offline,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sending a batch of invitations', () => {
  test.each<[AnswerName, InviteOutcome]>([
    ['sent', { status: 'sent' }],
    ['futureKind', { status: 'email-unconfirmed', invitationUrl: null }],
    ['futureOff', { status: 'not-emailed', invitationUrl: null }],
    [
      'futureFailed',
      { status: 'not-emailed', invitationUrl: 'https://cloud.example.test/invitations/i-1' },
    ],
    ['emailLimit', { status: 'limit', limit: 'email', maximum: 10, retryAt: RETRY_AT }],
    ['alreadyInvited', { status: 'already-invited' }],
    ['alreadyMember', { status: 'already-member' }],
    ['outsideDomains', { status: 'refused', reason: 'outside_company_domains' }],
    ['unavailable', { status: 'failed', reason: 'unavailable' }],
    ['laterOutage', { status: 'unconfirmed' }],
    ['laterConflict', { status: 'busy' }],
  ])('keeps going after %s', async (answer, outcome) => {
    const { asked, outcomes } = await send([answer, 'sent']);
    expect(asked).toHaveLength(2);
    expect(outcomes).toEqual([outcome, { status: 'sent' }]);
  });

  test.each<[AnswerName, InviteOutcome]>([
    ['workspaceLimit', { status: 'limit', limit: 'workspace', maximum: 10, retryAt: RETRY_AT }],
    ['inviterLimit', { status: 'limit', limit: 'inviter', maximum: 10, retryAt: RETRY_AT }],
    ['forbidden', { status: 'forbidden' }],
    ['gone', { status: 'gone' }],
    ['personalWorkspace', { status: 'forbidden' }],
    ['companyDomainRequired', { status: 'forbidden' }],
    ['laterWorkspaceRule', { status: 'forbidden' }],
    ['signedOut', { status: 'failed', reason: 'signed-out' }],
  ])(
    'stops after %s and gives the rest the same answer without asking',
    async (answer, outcome) => {
      const { asked, outcomes } = await send(['sent', answer, 'sent', 'sent']);
      expect(asked).toHaveLength(2);
      expect(outcomes).toEqual([{ status: 'sent' }, outcome, outcome, outcome]);
    },
  );

  test('a dropped connection while online is a failure that may have been sent', async () => {
    const { outcomes, offline } = await send(['dropped', 'sent']);
    expect(outcomes).toEqual([{ status: 'unconfirmed' }, { status: 'sent' }]);
    expect(offline).toEqual([]);
  });

  test('a dropped connection while offline keeps that address and every later one unsent', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const { asked, outcomes, offline } = await send(['sent', 'dropped', 'sent']);
    expect(asked).toEqual(['p0@example.com', 'p1@example.com']);
    expect(outcomes).toEqual([{ status: 'sent' }]);
    expect(offline).toEqual(['p1@example.com', 'p2@example.com']);
  });
});

describe('which answers leave an address to send again', () => {
  test.each<[InviteOutcome, boolean]>([
    [{ status: 'sent' }, false],
    [{ status: 'already-invited' }, false],
    [{ status: 'already-member' }, false],
    [{ status: 'unconfirmed' }, false],
    [{ status: 'limit', limit: 'email', maximum: 10, retryAt: RETRY_AT }, true],
    [{ status: 'busy' }, true],
    [{ status: 'forbidden' }, true],
    [{ status: 'refused', reason: 'outside_company_domains' }, true],
    [{ status: 'failed', reason: 'unavailable' }, true],
  ])('%o: %s', (outcome, retry) => {
    expect(inviteNeedsRetry(outcome)).toBe(retry);
  });
});

describe('workspaceAliasPreview', () => {
  test.each([
    ['Acme Corp', 'acme-corp'],
    ['Health', 'health-2'],
    ['Support', 'support-2'],
    ['OK', 'ok-2'],
    ['V10', 'v10-2'],
    ['Token', 'token-2'],
    [`V${'1'.repeat(62)}`, `v${'1'.repeat(60)}-2`],
    ['日本', 'workspace'],
  ])('shows %s the address it will get', (teamName, alias) => {
    expect(workspaceAliasPreview(teamName)).toBe(alias);
  });
});

describe('the name suggested for a person', () => {
  test.each([
    ['Ada Park', 'ada@example.test', 'Ada Park'],
    ['', 'ada.park@example.test', 'Ada Park'],
    ['ada_park+work@example.test', 'ada_park+work@example.test', 'Ada Park Work'],
    ['  ', 'ada@example.test', 'Ada'],
  ])('%j at %s is suggested as %s', (name, email, suggested) => {
    expect(suggestPersonName({ name, email })).toBe(suggested);
  });
});

describe('creating a workspace answered 503 under a code this build does not know', () => {
  const laterOutage = () =>
    publicApiError(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', 'A_CODE_THIS_BUILD_DOES_NOT_KNOW');

  function setupApi(answer: (path: string) => Response) {
    return createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'except-outputs',
      fetch: async (input) =>
        answer(new URL(input instanceof Request ? input.url : String(input)).pathname),
    });
  }

  test('leaves the creation unconfirmed', async () => {
    expect(
      await createSetupWorkspace(setupApi(laterOutage), {
        kind: 'team',
        teamName: 'Acme',
        companyAccessDomain: null,
      }),
    ).toEqual({ ok: false, reason: 'unconfirmed' });
  });

  test('leaves the company access approval unconfirmed', async () => {
    const api = setupApi((path) =>
      path.includes('/company-domains')
        ? laterOutage()
        : Response.json(
            {
              workspace: { id: 'w-1', kind: 'team', name: 'Acme', alias: 'acme' },
              membershipState: 'applied',
            },
            { status: 201 },
          ),
    );
    const created = await createSetupWorkspace(api, {
      kind: 'team',
      teamName: 'Acme',
      companyAccessDomain: 'acme.test',
    });
    expect(created).toMatchObject({
      ok: true,
      workspace: { companyAccess: { kind: 'unconfirmed', domain: 'acme.test' } },
    });
  });
});

test('a newsletter sign-up that never answers holds setup for five seconds, then lets it go on', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
  onTestFinished(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const left = vi.fn();
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'full',
  });
  void subscribeBeforeLeavingSetup(api, 'ada@example.test').then(left);

  await vi.advanceTimersByTimeAsync(4_999);
  expect(left).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(left).toHaveBeenCalledOnce();
});

test('a newsletter sign-up confirmed just in time is recorded before setup goes on', async () => {
  vi.useFakeTimers();
  const signUp = Promise.withResolvers<Response>();
  const record = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', (input: RequestInfo | URL) =>
    String(input instanceof Request ? input.url : input).includes('/v1/me/settings')
      ? record.promise
      : signUp.promise,
  );
  onTestFinished(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const left = vi.fn();
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'full',
  });
  void subscribeBeforeLeavingSetup(api, 'ada@example.test').then(left);

  await vi.advanceTimersByTimeAsync(4_999);
  signUp.resolve(Response.json({ ok: true }));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(left).not.toHaveBeenCalled();

  record.resolve(Response.json({ settings: {}, savedThemesInUse: [] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(left).toHaveBeenCalledOnce();
});
