import type { AccountToken } from '@inkeep/openknowledge-core/cloud-auth';
import type { CloudAuthState } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  brainCapabilities,
  PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE,
  PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE,
} from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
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
  vi.useRealTimers();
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

function missingBrain() {
  return Response.json({ code: 'NOT_FOUND', message: 'Brain not found' }, { status: 404 });
}

test('automatic brain reads back off to ten minutes, recover, and restart at thirty seconds', async () => {
  vi.useFakeTimers({ now: NOW });
  const reads: number[] = [];
  let accessible = false;
  credentials = createHostBrainCredentials({
    frontDoor: tokenOnlyFrontDoor(),
    fetch: async (input) => {
      reads.push(Date.now() - NOW);
      return accessible ? brainReadFetch()(input) : missingBrain();
    },
  });
  await credentials.ensure(BRAIN);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reads).toEqual([0, 30_000]);
  await vi.advanceTimersByTimeAsync(59_999);
  expect(reads).toEqual([0, 30_000]);
  await credentials.ensure(BRAIN);
  expect(reads).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads).toEqual([0, 30_000, 90_000]);
  for (const seconds of [120, 240, 480, 600]) {
    const before = reads.length;
    await vi.advanceTimersByTimeAsync(seconds * 1_000 - 1);
    expect(reads).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toHaveLength(before + 1);
  }
  accessible = true;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(reads).toHaveLength(8);
  expect(credentials.currentPrincipal(BRAIN)).toBe('principal-a');
  expect(credentials.refreshFailed(BRAIN)).toBe(false);
  accessible = false;
  await vi.advanceTimersByTimeAsync(NOW + 3_570_000 - Date.now());
  expect(reads.slice(-2)).toEqual([3_540_000, 3_570_000]);
});

test('a missing brain does not block another brain or extend a credential past expiry', async () => {
  vi.useFakeTimers({ now: NOW });
  const otherId = '22222222-2222-3333-4444-555555555555';
  const other = `${ORIGIN}/projects/${otherId}`;
  const reads: string[] = [];
  credentials = createHostBrainCredentials({
    frontDoor: tokenOnlyFrontDoor(),
    fetch: async (input) => {
      const id = String(input).split('/').at(-1);
      reads.push(String(input));
      if (id === BRAIN_ID && reads.length > 1) return missingBrain();
      return Response.json({ kind: 'cloud', id, name: 'notes', ...READY_EDITOR });
    },
  });
  await credentials.ensure(BRAIN);
  await vi.advanceTimersByTimeAsync(3_599_999);
  expect(credentials.refreshFailed(BRAIN)).toBe(true);
  expect(credentials.currentCredential(BRAIN)).not.toBeNull();
  await credentials.ensure(other);
  expect(credentials.currentPrincipal(other)).toBe('principal-a');
  await vi.advanceTimersByTimeAsync(1);
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(credentials.currentPrincipal(BRAIN)).toBeNull();
  expect(reads).toHaveLength(4);
});

test('changing accounts retries a missing brain immediately and cancels its old retry', async () => {
  vi.useFakeTimers({ now: NOW });
  let notify: ((origin: string, signedIn: boolean) => void) | undefined;
  let reads = 0;
  credentials = createHostBrainCredentials({
    frontDoor: {
      ...tokenOnlyFrontDoor(),
      onAccountChange: (listener) => {
        notify = listener;
        return () => undefined;
      },
    },
    fetch: async (input) => {
      reads++;
      return reads === 1 ? missingBrain() : brainReadFetch()(input);
    },
  });
  await credentials.ensure(BRAIN);
  notify?.(ORIGIN, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(credentials.currentPrincipal(BRAIN)).toBe('principal-a');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reads).toBe(2);
});

test('a gateway 404 keeps the ordinary retry interval', async () => {
  vi.useFakeTimers({ now: NOW });
  const reads: string[] = [];
  credentials = createHostBrainCredentials({
    frontDoor: tokenOnlyFrontDoor(),
    fetch: brainReadFetch(reads, 404),
  });
  await credentials.ensure(BRAIN);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reads).toHaveLength(3);
});

test('a route-level 404 keeps the ordinary retry interval', async () => {
  vi.useFakeTimers({ now: NOW });
  let reads = 0;
  credentials = createHostBrainCredentials({
    frontDoor: tokenOnlyFrontDoor(),
    fetch: async () => {
      reads++;
      const envelope = publicApiErrorEnvelope('NOT_FOUND', PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE);
      return new Response(envelope.body, envelope);
    },
  });
  await credentials.ensure(BRAIN);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reads).toBe(3);
});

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

function accountEvents() {
  let notify: ((origin: string, signedIn: boolean) => void) | undefined;
  return {
    onAccountChange: (listener: (origin: string, signedIn: boolean) => void) => {
      notify = listener;
      return () => undefined;
    },
    signIn: () => notify?.(ORIGIN, true),
    signOut: () => notify?.(ORIGIN, false),
  };
}

function tokenUntil(expiresAt: number, principal = 'principal-a') {
  return {
    kind: 'token' as const,
    token: { accessToken: tokenFor(principal), expiresAt, clientId: 'c', issuer: 'i' },
  };
}

function firstReadHeld(requested: string[] = []) {
  const holds: (() => void)[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (holds.length === 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      holds.push(resolve);
      await promise;
    }
    return brainReadFetch(requested)(input, init);
  }) as typeof fetch;
  return { fetch, holds };
}

function everyReadHeld(requested: string[] = []) {
  const holds: (() => void)[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    holds.push(resolve);
    await promise;
    return brainReadFetch(requested)(input, init);
  }) as typeof fetch;
  return { fetch, holds };
}

test('signing in reads again a brain whose renewal was waiting for that sign-in', async () => {
  let refused = false;
  const requested: string[] = [];
  const events = accountEvents();
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () =>
        refused ? { kind: 'sign-in-required' as const } : tokenUntil(NOW + 120_000),
      onAccountChange: events.onAccountChange,
    },
    fetch: brainReadFetch(requested),
    now: () => NOW,
  });
  await credentials.ensure(BRAIN);
  refused = true;
  await credentials.ensure(BRAIN);
  expect(requested).toHaveLength(1);
  refused = false;
  events.signIn();
  await vi.waitFor(() => expect(requested).toHaveLength(2));
  expect(credentials.currentPrincipal(BRAIN)).toBe('principal-a');
});

test('signing in keeps an unexpired credential whose renewal failed while the brain is read again', async () => {
  const phases: string[] = [];
  let offline = false;
  let reads = 0;
  const events = accountEvents();
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => {
        if (offline) throw new Error('offline');
        return tokenUntil(NOW + 3_600_000);
      },
      onAccountChange: events.onAccountChange,
    },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      reads++;
      return brainReadFetch()(input, init);
    }) as typeof fetch,
    now: () => NOW,
  });
  await credentials.ensure(BRAIN);
  offline = true;
  await credentials.ensure(BRAIN);
  expect(credentials.refreshFailed(BRAIN)).toBe(true);
  credentials.onAuthState((state) => phases.push(state.phase));
  offline = false;
  events.signIn();
  expect(credentials.currentPrincipal(BRAIN)).toBe('principal-a');
  await vi.waitFor(() => expect(credentials?.refreshFailed(BRAIN)).toBe(false));
  expect(reads).toBe(2);
  expect(phases).toEqual(['authenticated']);
});

test('a folder action reading when the same account signs in again ends with that account signed in', async () => {
  const events = accountEvents();
  const { fetch, holds } = firstReadHeld();
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => tokenUntil(NOW + 3_600_000),
      onAccountChange: events.onAccountChange,
    },
    fetch,
    now: () => NOW,
  });
  const action = credentials.ensure(BRAIN, 'manual');
  await vi.waitFor(() => expect(holds).toHaveLength(1));
  events.signIn();
  holds[0]?.();
  await action;
  expect(credentials.currentPrincipal(BRAIN)).toBe('principal-a');
});

test('a sign-in during a brain read makes every caller wait for a read as the new account, and the earlier read is never announced', async () => {
  const events = accountEvents();
  const { fetch, holds } = everyReadHeld();
  const announced: string[] = [];
  let account = 'principal-a';
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => tokenUntil(NOW + 3_600_000, account),
      onAccountChange: events.onAccountChange,
    },
    fetch,
    now: () => NOW,
  });
  credentials.onAuthState((state) =>
    announced.push(`${state.phase} ${state.collaboration.principalId}`),
  );
  const settled: string[] = [];
  const reading = credentials.ensure(BRAIN, 'manual').then(() => {
    settled.push(`reading ${credentials?.currentPrincipal(BRAIN)}`);
  });
  await vi.waitFor(() => expect(holds).toHaveLength(1));
  account = 'principal-b';
  events.signIn();
  const action = credentials.ensure(BRAIN, 'manual').then(() => {
    settled.push(`action ${credentials?.currentPrincipal(BRAIN)}`);
  });
  holds[0]?.();
  await vi.waitFor(() => expect(holds).toHaveLength(2));
  expect(settled).toEqual([]);
  holds[1]?.();
  await Promise.all([reading, action]);
  expect(settled.toSorted()).toEqual(['action principal-b', 'reading principal-b']);
  expect(announced).toEqual(['authenticated principal-b']);
});

test('sign-ins that land during one brain read share a single read as the newest account', async () => {
  const events = accountEvents();
  const requested: string[] = [];
  const { fetch, holds } = everyReadHeld(requested);
  const announced: string[] = [];
  let account = 'principal-a';
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => tokenUntil(NOW + 3_600_000, account),
      onAccountChange: events.onAccountChange,
    },
    fetch,
    now: () => NOW,
  });
  credentials.onAuthState((state) =>
    announced.push(`${state.phase} ${state.collaboration.principalId}`),
  );
  const action = credentials.ensure(BRAIN, 'manual');
  await vi.waitFor(() => expect(holds).toHaveLength(1));
  account = 'principal-b';
  events.signIn();
  account = 'principal-c';
  events.signIn();
  holds[0]?.();
  await vi.waitFor(() => expect(holds).toHaveLength(2));
  holds[1]?.();
  await vi.waitFor(() => expect(requested).toHaveLength(2));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(holds).toHaveLength(2);
  await action;
  expect(credentials.currentPrincipal(BRAIN)).toBe('principal-c');
  expect(announced).toEqual(['authenticated principal-c']);
});

test('a sign-in during the read that replaces an earlier one still supersedes it', async () => {
  const events = accountEvents();
  const { fetch, holds } = everyReadHeld();
  let account = 'principal-a';
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => tokenUntil(NOW + 3_600_000, account),
      onAccountChange: events.onAccountChange,
    },
    fetch,
    now: () => NOW,
  });
  const action = credentials.ensure(BRAIN, 'manual');
  await vi.waitFor(() => expect(holds).toHaveLength(1));
  account = 'principal-b';
  events.signIn();
  holds[0]?.();
  await vi.waitFor(() => expect(holds).toHaveLength(2));
  account = 'principal-c';
  events.signIn();
  holds[1]?.();
  await vi.waitFor(() => expect(holds).toHaveLength(3));
  holds[2]?.();
  await action;
  expect(credentials.currentPrincipal(BRAIN)).toBe('principal-c');
});

test('a sign-out after a sign-in during a brain read cancels the read the sign-in queued', async () => {
  const events = accountEvents();
  const requested: string[] = [];
  const { fetch, holds } = firstReadHeld(requested);
  let asked = 0;
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => {
        asked++;
        return tokenUntil(NOW + 3_600_000);
      },
      onAccountChange: events.onAccountChange,
    },
    fetch,
    now: () => NOW,
  });
  const action = credentials.ensure(BRAIN, 'manual');
  await vi.waitFor(() => expect(holds).toHaveLength(1));
  events.signIn();
  events.signOut();
  holds[0]?.();
  await action;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(requested).toHaveLength(1);
  expect(asked).toBe(1);
  expect(credentials.currentCredential(BRAIN)).toBeNull();
});

test('closing the host while a brain read is held starts no read a sign-in queued', async () => {
  const events = accountEvents();
  const requested: string[] = [];
  const { fetch, holds } = firstReadHeld(requested);
  let asked = 0;
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => {
        asked++;
        return tokenUntil(NOW + 3_600_000);
      },
      onAccountChange: events.onAccountChange,
    },
    fetch,
    now: () => NOW,
  });
  const action = credentials.ensure(BRAIN, 'manual');
  await vi.waitFor(() => expect(holds).toHaveLength(1));
  events.signIn();
  credentials.close();
  holds[0]?.();
  await action;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(requested).toHaveLength(1);
  expect(asked).toBe(1);
});

test('a brain read that finishes after the host closed keeps no credential', async () => {
  const { fetch, holds } = firstReadHeld();
  credentials = createHostBrainCredentials({
    frontDoor: { apiToken: async () => tokenUntil(NOW + 3_600_000) },
    fetch,
    now: () => NOW,
  });
  const action = credentials.ensure(BRAIN, 'manual');
  await vi.waitFor(() => expect(holds).toHaveLength(1));
  credentials.close();
  holds[0]?.();
  await action;
  expect(credentials.currentCredential(BRAIN)).toBeNull();
});

function deletedBrain(): Response {
  const envelope = publicApiErrorEnvelope(
    'NOT_FOUND',
    PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE,
    undefined,
    { deletedAt: '2026-12-18T17:00:00.000Z' },
  );
  return new Response(envelope.body, envelope);
}

const ONE_HOUR_MS = 3_600_000;

test.for([
  { trigger: 'time passing', act: () => undefined },
  { trigger: 'a background folder call', act: (held) => held.ensure(BRAIN) },
  { trigger: 'a folder action', act: (held) => held.ensure(BRAIN, 'manual') },
  { trigger: 'a sign-in', act: (_held, events) => events.signIn() },
  {
    trigger: 'a sign-out and a sign-in',
    act: (_held, events) => {
      events.signOut();
      events.signIn();
    },
  },
  { trigger: 'a rejected credential', act: (held) => held.rejected(BRAIN) },
] satisfies {
  trigger: string;
  act: (held: HostBrainCredentials, events: ReturnType<typeof accountEvents>) => unknown;
}[])('a brain Cloud reports deleted is never asked about again after $trigger', async ({ act }) => {
  vi.useFakeTimers({ now: NOW });
  const events = accountEvents();
  const deletions: string[] = [];
  let tokens = 0;
  let reads = 0;
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => {
        tokens++;
        return tokenUntil(Date.now() + ONE_HOUR_MS);
      },
      onAccountChange: events.onAccountChange,
    },
    fetch: async () => {
      reads++;
      return deletedBrain();
    },
  });
  credentials.onBrainDeleted((brainUrl) => deletions.push(brainUrl));
  await credentials.ensure(BRAIN);
  expect({ tokens, reads }).toEqual({ tokens: 1, reads: 1 });
  await act(credentials, events);
  await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
  expect({ tokens, reads }).toEqual({ tokens: 1, reads: 1 });
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(deletions).toEqual([BRAIN]);
});

test('a deletion reported to an account that has since changed is kept, and the read that sign-in queued is not sent', async () => {
  const events = accountEvents();
  const deletions: string[] = [];
  const holds: (() => void)[] = [];
  let tokens = 0;
  credentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => {
        tokens++;
        return tokenUntil(NOW + ONE_HOUR_MS);
      },
      onAccountChange: events.onAccountChange,
    },
    fetch: async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      holds.push(resolve);
      await promise;
      return deletedBrain();
    },
    now: () => NOW,
  });
  credentials.onBrainDeleted((brainUrl) => deletions.push(brainUrl));
  const action = credentials.ensure(BRAIN, 'manual');
  await vi.waitFor(() => expect(holds).toHaveLength(1));
  events.signIn();
  holds[0]?.();
  await action;
  expect(deletions).toEqual([BRAIN]);
  expect(holds).toHaveLength(1);
  expect(tokens).toBe(1);
});

test('a read still waiting for its token when the brain is deleted never reaches Cloud', async () => {
  const token = Promise.withResolvers<ReturnType<typeof tokenUntil>>();
  const requested: string[] = [];
  credentials = createHostBrainCredentials({
    frontDoor: { apiToken: () => token.promise },
    fetch: brainReadFetch(requested),
    now: () => NOW,
  });
  const waiting = credentials.ensure(BRAIN);
  credentials.brainDeleted(BRAIN);
  token.resolve(tokenUntil(NOW + ONE_HOUR_MS));
  await waiting;
  expect(requested).toEqual([]);
  expect(credentials.currentCredential(BRAIN)).toBeNull();
});

test('a brain read answered after the brain was deleted gives no credential back', async () => {
  const { fetch, holds } = firstReadHeld();
  const phases: string[] = [];
  credentials = createHostBrainCredentials({
    frontDoor: { apiToken: async () => tokenUntil(NOW + ONE_HOUR_MS) },
    fetch,
    now: () => NOW,
  });
  credentials.onAuthState((state) => phases.push(state.phase));
  const reading = credentials.ensure(BRAIN);
  await vi.waitFor(() => expect(holds).toHaveLength(1));
  credentials.brainDeleted(BRAIN);
  holds[0]?.();
  await reading;
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(phases).toEqual(['idle']);
});

test('a deletion confirmed on this computer drops the held credential, is announced once, and leaves another brain signed in', async () => {
  vi.useFakeTimers({ now: NOW });
  const otherId = '22222222-2222-3333-4444-555555555555';
  const other = `${ORIGIN}/projects/${otherId}`;
  const reads: string[] = [];
  const states: string[] = [];
  const deletions: string[] = [];
  const logged: string[] = [];
  credentials = createHostBrainCredentials({
    log: (line) => logged.push(line),
    frontDoor: { apiToken: async () => tokenUntil(Date.now() + ONE_HOUR_MS) },
    fetch: async (input) => {
      const id = String(input).split('/').at(-1) ?? '';
      reads.push(id);
      return Response.json({ kind: 'cloud', id, name: 'notes', ...READY_EDITOR });
    },
  });
  await credentials.ensure(BRAIN);
  await credentials.ensure(other);
  credentials.onAuthState((state) => states.push(`${state.phase} ${state.projectUrl}`));
  const stop = credentials.onBrainDeleted((brainUrl) => deletions.push(brainUrl));
  credentials.brainDeleted(BRAIN);
  credentials.brainDeleted(BRAIN);
  credentials.rejected(BRAIN);
  expect(logged).toEqual([]);
  expect(credentials.currentCredential(BRAIN)).toBeNull();
  expect(states).toEqual([`idle ${BRAIN}`]);
  expect(deletions).toEqual([BRAIN]);
  await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
  expect(reads).toEqual([BRAIN_ID, otherId, otherId]);
  expect(credentials.currentPrincipal(other)).toBe('principal-a');
  stop();
  credentials.brainDeleted(other);
  expect(deletions).toEqual([BRAIN]);
});

test('a deletion confirmed for a brain this process never read is remembered', async () => {
  const requested: string[] = [];
  credentials = createHostBrainCredentials({
    frontDoor: { apiToken: async () => tokenUntil(NOW + ONE_HOUR_MS) },
    fetch: brainReadFetch(requested),
    now: () => NOW,
  });
  credentials.brainDeleted(BRAIN);
  await credentials.ensure(BRAIN, 'manual');
  expect(requested).toEqual([]);
});

test('a deletion confirmed while a missing brain waits for its next check cancels that check', async () => {
  vi.useFakeTimers({ now: NOW });
  let reads = 0;
  credentials = createHostBrainCredentials({
    frontDoor: tokenOnlyFrontDoor(),
    fetch: async () => {
      reads++;
      return missingBrain();
    },
  });
  await credentials.ensure(BRAIN);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reads).toBe(2);
  credentials.brainDeleted(BRAIN);
  await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
  expect(reads).toBe(2);
});
