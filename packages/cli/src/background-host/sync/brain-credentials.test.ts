import type { AccountToken } from '@inkeep/openknowledge-core/cloud-auth';
import type { CloudAuthState } from '@inkeep/openknowledge-core/desktop-bridge';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import { createHostBrainCredentials, type HostBrainCredentials } from './brain-credentials.ts';

const ORIGIN = 'https://cloud.example.com';
const BRAIN_ID = '11111111-2222-3333-4444-555555555555';
const BRAIN = `${ORIGIN}/projects/${BRAIN_ID}`;
const NOW = 1_700_000_000_000;

let credentials: HostBrainCredentials | undefined;

afterEach(() => {
  credentials?.close();
  credentials = undefined;
});

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.signature`;
}

function tokenFor(sub: string): string {
  return jwt({ sub });
}

const READY_EDITOR = { status: 'ready', role: 'editor' };

function brainReadFetch(
  requested: string[] = [],
  status = 200,
  fields: Record<string, unknown> = READY_EDITOR,
  bearer?: () => string,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    requested.push(url);
    if (url !== `${ORIGIN}/v1/brains/${BRAIN_ID}`) return new Response(null, { status: 404 });
    const sent = new Headers(init?.headers).get('authorization');
    if (bearer !== undefined && sent !== `Bearer ${bearer()}`)
      return new Response(null, { status: 401 });
    if (status !== 200) return new Response(null, { status });
    return Response.json({ kind: 'cloud', id: BRAIN_ID, name: 'notes', ...fields });
  }) as typeof fetch;
}

test('a brain token and its subject become the folder credential once the brain read answers, announced as authenticated', async () => {
  const states: CloudAuthState[] = [];
  const asked: string[] = [];
  const requested: string[] = [];
  const token = tokenFor('principal-a');
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async (origin) => {
        asked.push(origin);
        return {
          kind: 'token' as const,
          token: {
            accessToken: token,
            expiresAt: NOW + 3_600_000,
            clientId: 'c',
            issuer: 'i',
          },
        };
      },
    },
    fetch: brainReadFetch(requested),
    now: () => NOW,
  });
  credentials.onAuthState((state) => states.push(state));
  await credentials.ensure(BRAIN);
  expect(asked).toEqual([ORIGIN]);
  expect(requested).toEqual([`${ORIGIN}/v1/brains/${BRAIN_ID}`]);
  expect(credentials.currentCredential(BRAIN)).toEqual({
    mode: 'bearer',
    accessToken: token,
    expiresAt: NOW + 3_600_000,
  });
  expect(credentials.currentPrincipal(BRAIN)).toBe('principal-a');
  expect(states.at(-1)).toMatchObject({ projectUrl: BRAIN, phase: 'authenticated' });
});

test('a signed-out account leaves no credential and announces idle', async () => {
  const states: CloudAuthState[] = [];
  credentials = createHostBrainCredentials({
    frontDoor: { apiToken: async () => ({ kind: 'signed-out' as const }) },
    fetch: brainReadFetch(),
    now: () => NOW,
  });
  credentials.onAuthState((state) => states.push(state));
  await credentials.ensure(BRAIN);
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(states.at(-1)).toMatchObject({ projectUrl: BRAIN, phase: 'idle' });
});

test('an expired cached token is not handed out', async () => {
  let clock = NOW;
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => ({
        kind: 'token' as const,
        token: {
          accessToken: tokenFor('principal-a'),
          expiresAt: NOW + 1_000,
          clientId: 'c',
          issuer: 'i',
        },
      }),
    },
    fetch: brainReadFetch(),
    now: () => clock,
  });
  await credentials.ensure(BRAIN);
  expect(credentials.currentCredential(BRAIN)).not.toBeNull();
  clock = NOW + 2_000;
  expect(credentials.currentCredential(BRAIN)).toBeNull();
});

test('a token with no readable subject is not treated as signed in', async () => {
  const states: CloudAuthState[] = [];
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => ({
        kind: 'token' as const,
        token: {
          accessToken: jwt({ iss: 'i' }),
          expiresAt: NOW + 3_600_000,
          clientId: 'c',
          issuer: 'i',
        },
      }),
    },
    fetch: brainReadFetch(),
    now: () => NOW,
  });
  credentials.onAuthState((state) => states.push(state));
  await credentials.ensure(BRAIN);
  expect(credentials.currentPrincipal(BRAIN)).toBeNull();
  expect(states.at(-1)).toMatchObject({ phase: 'idle' });
});

test('a brain that refuses the token leaves no credential and reports the refresh failed', async () => {
  const states: CloudAuthState[] = [];
  const logged: string[] = [];
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => ({
        kind: 'token' as const,
        token: {
          accessToken: tokenFor('principal-a'),
          expiresAt: NOW + 3_600_000,
          clientId: 'c',
          issuer: 'i',
        },
      }),
    },
    fetch: brainReadFetch([], 403),
    now: () => NOW,
    log: (line) => logged.push(line),
  });
  credentials.onAuthState((state) => states.push(state));
  await credentials.ensure(BRAIN);
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(credentials.currentPrincipal(BRAIN)).toBeNull();
  expect(credentials.refreshFailed(BRAIN)).toBe(true);
  expect(logged).toHaveLength(1);
  expect(states.some((state) => state.phase === 'authenticated')).toBe(false);
});

function tokenOnlyFrontDoor() {
  return {
    apiToken: async () => ({
      kind: 'token' as const,
      token: {
        accessToken: tokenFor('principal-a'),
        expiresAt: NOW + 3_600_000,
        clientId: 'c',
        issuer: 'i',
      },
    }),
  };
}

function withAndWithoutRole<T extends { readonly role: string | null }>(cases: readonly T[]) {
  return cases.flatMap(({ role, ...read }) => [
    { ...read, sent: 'with', fields: { ...read.fields, role } },
    { ...read, sent: 'without', fields: read.fields },
  ]);
}

test.each(
  withAndWithoutRole([
    { name: 'an Editor', fields: { status: 'ready' }, role: 'editor' },
    { name: 'a Viewer', fields: { status: 'ready' }, role: 'viewer' },
    {
      name: 'an Owner in a read-only workspace',
      fields: {
        status: 'ready',
        ...brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: true }),
      },
      role: 'owner',
    },
  ]),
)(
  'a ready brain read as $name $sent your role becomes the folder credential',
  async ({ fields }) => {
    const states: CloudAuthState[] = [];
    credentials = createHostBrainCredentials({
      frontDoor: tokenOnlyFrontDoor(),
      fetch: brainReadFetch([], 200, fields),
      now: () => NOW,
      log: () => undefined,
    });
    credentials.onAuthState((state) => states.push(state));
    await credentials.ensure(BRAIN);
    expect(credentials.currentPrincipal(BRAIN)).toBe('principal-a');
    expect(credentials.refreshFailed(BRAIN)).toBe(false);
    expect(states.at(-1)).toMatchObject({ phase: 'authenticated' });
  },
);

test.each(
  withAndWithoutRole([
    { name: 'still being set up', fields: { status: 'pending' }, role: null },
    { name: 'reopening', fields: { status: 'reopening' }, role: null },
    { name: 'whose creation failed', fields: { status: 'failed' }, role: null },
    { name: 'suspended', fields: { status: 'suspended' }, role: null },
    { name: 'with no status', fields: {}, role: null },
  ]),
)('a brain $name, read $sent its null role, leaves no credential', async ({ fields }) => {
  const states: CloudAuthState[] = [];
  credentials = createHostBrainCredentials({
    frontDoor: tokenOnlyFrontDoor(),
    fetch: brainReadFetch([], 200, fields),
    now: () => NOW,
    log: () => undefined,
  });
  credentials.onAuthState((state) => states.push(state));
  await credentials.ensure(BRAIN);
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(credentials.currentPrincipal(BRAIN)).toBeNull();
  expect(credentials.refreshFailed(BRAIN)).toBe(true);
  expect(states.some((state) => state.phase === 'authenticated')).toBe(false);
});

test('signing out drops the cached token at once, and signing in as another account re-derives the principal', async () => {
  const states: CloudAuthState[] = [];
  let account: { token: string } | null = { token: tokenFor('a') };
  let notify: ((origin: string, signedIn: boolean) => void) | undefined;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () =>
        account
          ? {
              kind: 'token' as const,
              token: {
                accessToken: account.token,
                expiresAt: NOW + 3_600_000,
                clientId: 'c',
                issuer: 'i',
              },
            }
          : { kind: 'signed-out' as const },
      onAccountChange: (listener) => {
        notify = listener;
        return () => undefined;
      },
    },
    fetch: brainReadFetch([], 200, READY_EDITOR, () => account?.token ?? ''),
    now: () => NOW,
  });
  credentials.onAuthState((state) => states.push(state));
  await credentials.ensure(BRAIN);
  expect(credentials.currentPrincipal(BRAIN)).toBe('a');

  account = null;
  notify?.(ORIGIN, false);
  await settle();
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(credentials.currentPrincipal(BRAIN)).toBeNull();
  expect(states.at(-1)).toMatchObject({ projectUrl: BRAIN, phase: 'idle' });

  account = { token: tokenFor('b') };
  notify?.(ORIGIN, true);
  await settle();
  expect(credentials.currentCredential(BRAIN)?.accessToken).toBe(tokenFor('b'));
  expect(credentials.currentPrincipal(BRAIN)).toBe('b');
  const revisions = states.map((state) => state.collaboration.revision);
  expect(revisions).toEqual([...revisions].sort((x, y) => x - y));
  expect(states.at(-1)).toMatchObject({
    phase: 'authenticated',
    collaboration: { principalId: 'b' },
  });
});

test('a token that arrives after the account changed is discarded, never announced as the new account', async () => {
  const states: CloudAuthState[] = [];
  const logged: string[] = [];
  let notify: ((origin: string, signedIn: boolean) => void) | undefined;
  let answer:
    | ((token: {
        accessToken: string;
        expiresAt: number;
        clientId: string;
        issuer: string;
      }) => void)
    | undefined;
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => {
        const { promise, resolve } = Promise.withResolvers<AccountToken>();
        answer = resolve;
        return { kind: 'token' as const, token: await promise };
      },
      onAccountChange: (listener) => {
        notify = listener;
        return () => undefined;
      },
    },
    fetch: brainReadFetch(),
    now: () => NOW,
    log: (line) => logged.push(line),
  });
  credentials.onAuthState((state) => states.push(state));
  const stale = credentials.ensure(BRAIN);
  const staleAnswer = answer;
  notify?.(ORIGIN, false);
  staleAnswer?.({
    accessToken: tokenFor('old-account'),
    expiresAt: NOW + 3_600_000,
    clientId: 'c',
    issuer: 'i',
  });
  await stale;
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(states.some((state) => state.phase === 'authenticated')).toBe(false);
  expect(logged).toEqual([]);
});

test('a brain read that finishes after the account changed is discarded', async () => {
  const states: CloudAuthState[] = [];
  let notify: ((origin: string, signedIn: boolean) => void) | undefined;
  const { promise: asked, resolve: brainAsked } = Promise.withResolvers<void>();
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => ({
        kind: 'token' as const,
        token: {
          accessToken: tokenFor('old-account'),
          expiresAt: NOW + 3_600_000,
          clientId: 'c',
          issuer: 'i',
        },
      }),
      onAccountChange: (listener) => {
        notify = listener;
        return () => undefined;
      },
    },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      brainAsked();
      await released;
      return brainReadFetch()(input, init);
    }) as typeof fetch,
    now: () => NOW,
  });
  credentials.onAuthState((state) => states.push(state));
  const stale = credentials.ensure(BRAIN);
  await asked;
  notify?.(ORIGIN, false);
  release();
  await stale;
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(credentials.currentPrincipal(BRAIN)).toBeNull();
  expect(states.some((state) => state.phase === 'authenticated')).toBe(false);
});

test('a refresh that fails after the account changed is not logged or retried for the old entry', async () => {
  const logged: string[] = [];
  let notify: ((origin: string, signedIn: boolean) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => {
        const { promise, reject } = Promise.withResolvers<AccountToken>();
        fail = reject;
        return { kind: 'token' as const, token: await promise };
      },
      onAccountChange: (listener) => {
        notify = listener;
        return () => undefined;
      },
    },
    fetch: brainReadFetch(),
    now: () => NOW,
    log: (line) => logged.push(line),
  });
  const stale = credentials.ensure(BRAIN);
  notify?.(ORIGIN, false);
  fail?.(new Error('keychain locked'));
  await stale;
  expect(logged).toEqual([]);
});

test('a refresh that fails reports the brain unreachable, and one the account declines does not', async () => {
  let answer: () => Promise<{ kind: 'signed-out' }> = async () => {
    throw new Error('offline');
  };
  credentials = createHostBrainCredentials({
    frontDoor: { apiToken: () => answer() },
    fetch: brainReadFetch(),
    now: () => NOW,
  });
  await credentials.ensure(BRAIN);
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(credentials.refreshFailed(BRAIN)).toBe(true);
  answer = async () => ({ kind: 'signed-out' });
  await credentials.ensure(BRAIN);
  expect(credentials.refreshFailed(BRAIN)).toBe(false);
});

test('a rejected credential is dropped at once and a new one is fetched', async () => {
  const states: CloudAuthState['phase'][] = [];
  let minted = 0;
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => {
        minted += 1;
        return {
          kind: 'token' as const,
          token: {
            accessToken: tokenFor(`principal-${minted}`),
            expiresAt: NOW + 3_600_000,
            clientId: 'c',
            issuer: 'i',
          },
        };
      },
    },
    fetch: brainReadFetch(),
    now: () => NOW,
  });
  await credentials.ensure(BRAIN);
  credentials.onAuthState((state) => states.push(state.phase));
  credentials.rejected(BRAIN);
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  await credentials.ensure(BRAIN);
  expect(credentials.currentCredential(BRAIN)?.accessToken).toBe(tokenFor('principal-2'));
  expect(states).toEqual(['refreshing', 'authenticated']);
});

test('management API uses the brain origin when its token issuer differs, until the credential expires', async () => {
  let clock = NOW;
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => ({
        kind: 'token' as const,
        token: {
          accessToken: tokenFor('principal-a'),
          expiresAt: NOW + 60_000,
          clientId: 'c',
          issuer: 'https://accounts.example.com/auth',
        },
      }),
    },
    fetch: brainReadFetch(),
    now: () => clock,
  });
  expect(credentials.apiOrigin(BRAIN)).toBeNull();
  await credentials.ensure(BRAIN);
  expect(credentials.apiOrigin(BRAIN)).toBe(ORIGIN);
  clock = NOW + 60_001;
  expect(credentials.apiOrigin(BRAIN)).toBeNull();
});

test('a required sign-in preserves the cached credential and stops background retries', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let refused = false;
  let asked = 0;
  try {
    credentials = createHostBrainCredentials({
      frontDoor: {
        apiToken: async () => {
          asked++;
          if (refused) return { kind: 'sign-in-required' };
          return {
            kind: 'token',
            token: {
              accessToken: tokenFor('principal-a'),
              expiresAt: NOW + 120_000,
              clientId: 'c',
              issuer: 'i',
            },
          };
        },
      },
      fetch: brainReadFetch(),
      now: () => NOW,
    });
    await credentials.ensure(BRAIN);
    const saved = credentials.currentCredential(BRAIN);
    expect(saved).not.toBeNull();
    refused = true;
    await credentials.ensure(BRAIN);
    expect(credentials.refreshFailed(BRAIN)).toBe(false);
    expect(credentials.currentCredential(BRAIN) === saved).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(asked).toBe(2);
  } finally {
    credentials?.close();
    vi.useRealTimers();
  }
});
