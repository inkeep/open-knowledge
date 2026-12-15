import {
  classifyPublicApiError,
  createPublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  PRINCIPAL_RESOLVING,
  type PrincipalState,
  principalStateLabel,
} from '@/comments/machines/principal-machine';
import { cloudBrainPrincipal, LocalIdentityReadError } from '@/lib/brain-principal';
import { brainAnswerFor, brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import type { PrincipalIdentity } from '@/lib/principal-identity';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  classifyPrincipalReadFailure,
  type PrincipalReader,
  startPrincipalReader,
} from './principal-reader';

const me: PrincipalIdentity = {
  id: 'me',
  display_name: 'Me',
  display_email: '',
  displayName: 'Me',
  displayEmail: '',
  source: 'authenticated',
  createdAt: '2026-01-01T00:00:00.000Z',
};

let readers: PrincipalReader[];

beforeEach(() => {
  readers = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  for (const reader of readers) reader.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function start(read: () => Promise<unknown>, from: PrincipalState = PRINCIPAL_RESOLVING) {
  const states: string[] = [];
  const known: string[] = [];
  const reader = startPrincipalReader({
    from,
    read,
    onKnown: (principal) => known.push(principal.id),
    onChange: (state) => states.push(principalStateLabel(state)),
  });
  readers.push(reader);
  return { reader, states, known };
}

test('a failed principal read retries on its own and the principal becomes known', async () => {
  const read = vi
    .fn<() => Promise<unknown>>()
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(me);
  const { states, known } = start(read);
  await vi.advanceTimersByTimeAsync(0);
  expect(states).toEqual(['failed:unreachable']);

  await vi.advanceTimersByTimeAsync(2_000);

  expect(read).toHaveBeenCalledTimes(2);
  expect(states).toEqual(['failed:unreachable', 'retrying', 'known']);
  expect(known).toEqual(['me']);
});

test('Try again reads at once instead of waiting for the backoff', async () => {
  const read = vi
    .fn<() => Promise<unknown>>()
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(me);
  const { reader, states } = start(read);
  await vi.advanceTimersByTimeAsync(0);

  reader.retry();
  await vi.advanceTimersByTimeAsync(0);

  expect(read).toHaveBeenCalledTimes(2);
  expect(states).toEqual(['failed:unreachable', 'retrying', 'known']);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(2);
});

test('an answer that is not a principal settles as unreadable and waits for Try again', async () => {
  const read = vi
    .fn<() => Promise<unknown>>()
    .mockResolvedValueOnce({ unexpected: true })
    .mockResolvedValueOnce(me);
  const { reader, states } = start(read);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(states).toEqual(['failed:unreadable']);
  expect(read).toHaveBeenCalledTimes(1);

  reader.retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(states).toEqual(['failed:unreadable', 'retrying', 'known']);
});

test('Try again while the first read is still out starts no second read', async () => {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const read = vi.fn<() => Promise<unknown>>().mockReturnValueOnce(promise);
  const { reader, states } = start(read);

  reader.retry();
  resolve(me);
  await vi.advanceTimersByTimeAsync(0);

  expect(read).toHaveBeenCalledTimes(1);
  expect(states).toEqual(['known']);
});

test('a failed re-read keeps the principal already known and does not retry', async () => {
  const read = vi.fn<() => Promise<unknown>>().mockRejectedValue(new TypeError('Failed to fetch'));
  const { states, known } = start(read, { kind: 'known', principal: me });
  await vi.advanceTimersByTimeAsync(60_000);

  expect(read).toHaveBeenCalledTimes(1);
  expect(states).toEqual([]);
  expect(known).toEqual([]);
});

test('a reader started from a failure resumes as a retry', async () => {
  const read = vi.fn<() => Promise<unknown>>().mockResolvedValueOnce(me);
  const { states } = start(read, { kind: 'failed', failures: 3, reason: 'unreachable' });
  await vi.advanceTimersByTimeAsync(0);
  expect(states).toEqual(['retrying', 'known']);
});

test('a disposed reader ignores a late answer and schedules nothing', async () => {
  const { promise, reject } = Promise.withResolvers<unknown>();
  const read = vi.fn<() => Promise<unknown>>().mockReturnValueOnce(promise);
  const { reader, states } = start(read);

  reader.dispose();
  reject(new TypeError('Failed to fetch'));
  await vi.advanceTimersByTimeAsync(60_000);

  expect(states).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
});

test('a disposed reader cannot publish a principal that arrives later', async () => {
  const { promise, resolve } = Promise.withResolvers<PrincipalIdentity>();
  const { reader, states, known } = start(() => promise);

  reader.dispose();
  resolve(me);
  await promise;

  expect({ states, known }).toEqual({ states: [], known: [] });
});

test('a failed read warns once per brain, and again after a brain switch', async () => {
  switchBrainScope({ brainPath: null });
  const warn = vi.mocked(console.warn);
  const principalWarnings = () =>
    warn.mock.calls.filter(([message]) => String(message).startsWith('[principal-fetch]')).length;
  const failing = () => Promise.reject(new TypeError('Failed to fetch'));
  start(failing);
  start(failing);
  await vi.advanceTimersByTimeAsync(0);
  expect(principalWarnings()).toBe(1);

  switchBrainScope({ brainPath: null });
  start(failing);
  await vi.advanceTimersByTimeAsync(0);

  expect(principalWarnings()).toBe(2);
});

const account = {
  userId: me.id,
  name: me.displayName,
  email: me.displayEmail,
  image: null,
  createdAt: me.createdAt,
};

const brainAnswer = () => Response.json(brainAnswerFor('project-1', brainPrincipalFor('editor')));

function apiRead(answer: () => Response | Promise<Response>) {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://principal.example',
    validation: 'except-outputs',
    fetch: async () => answer(),
  });
  return vi.fn(async () =>
    cloudBrainPrincipal(account, await api.brains.get({ brainId: 'project-1' })),
  );
}

test.each([
  ['an answered refusal', () => publicApiError(403, 'FORBIDDEN', 'No access'), 'failed:refused'],
  [
    'an answered sign-in refusal',
    () => publicApiError(401, 'UNAUTHORIZED', 'Signed out'),
    'failed:refused',
  ],
  ['an answered not-found', () => publicApiError(404, 'NOT_FOUND', 'Gone'), 'failed:refused'],
  [
    'an answered server error',
    () => publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Broke'),
    'failed:server-error',
  ],
  ['an answered conflict', () => publicApiError(409, 'CONFLICT', 'Conflict'), 'failed:rejected'],
  [
    'a body an intermediary returned instead of the API',
    () => new Response('<html>Sign in to the network</html>', { status: 200 }),
    'failed:unreadable',
  ],
])('%s settles without retrying on its own', async (_name, answer, label) => {
  const read = apiRead(answer);
  const { states } = start(read);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(states).toEqual([label]);
  expect(read).toHaveBeenCalledTimes(1);
});

test('an answered temporary outage is recorded apart from a network failure and retried', async () => {
  let answers = 0;
  const read = apiRead(() =>
    answers++ === 0 ? publicApiError(503, 'SERVICE_UNAVAILABLE', 'Busy') : brainAnswer(),
  );
  const { states } = start(read);
  await vi.advanceTimersByTimeAsync(0);
  expect(states).toEqual(['failed:unavailable']);

  await vi.advanceTimersByTimeAsync(2_000);

  expect(states).toEqual(['failed:unavailable', 'retrying', 'known']);
});

test('a throttled principal read waits for Try again instead of retrying on its own', async () => {
  let answers = 0;
  const read = apiRead(() =>
    answers++ === 0 ? publicApiError(429, 'TOO_MANY_REQUESTS', 'Slow down') : brainAnswer(),
  );
  const { reader, states } = start(read);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(states).toEqual(['failed:throttled']);
  expect(read).toHaveBeenCalledTimes(1);

  reader.retry();
  await vi.advanceTimersByTimeAsync(0);

  expect(states).toEqual(['failed:throttled', 'retrying', 'known']);
});

test('a host with no brain identity settles without retrying', async () => {
  const read = vi
    .fn<() => Promise<unknown>>()
    .mockRejectedValue(new Error('Project identity unavailable'));
  const { states } = start(read);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(states).toEqual(['failed:internal']);
  expect(read).toHaveBeenCalledTimes(1);
});

test('a principal the window cannot take on is not a read failure and is not retried', async () => {
  const read = vi.fn<() => Promise<unknown>>().mockResolvedValue(me);
  const states: string[] = [];
  const reader = startPrincipalReader({
    from: PRINCIPAL_RESOLVING,
    read,
    onKnown: () => {
      throw new Error('Cannot change the account owning this provider pool');
    },
    onChange: (state) => states.push(principalStateLabel(state)),
  });
  readers.push(reader);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(states).toEqual(['failed:identity-refused']);
  expect(read).toHaveBeenCalledTimes(1);
});

test('a malformed body from an intermediary is unreadable, not a refusal', async () => {
  const error = await apiRead(
    () => new Response('<html>Sign in to the network</html>', { status: 500 }),
  )().catch((caught: unknown) => caught);
  expect(classifyPublicApiError(error).source).toBe('gateway');
  expect(classifyPrincipalReadFailure(error)).toBe('unreadable');
});

test('a 429 from an intermediary is throttled, like one the API answers', async () => {
  const error = await apiRead(
    () => new Response('<html>Too many requests</html>', { status: 429 }),
  )().catch((caught: unknown) => caught);
  expect(classifyPublicApiError(error)).toMatchObject({ source: 'gateway', status: 429 });
  expect(classifyPrincipalReadFailure(error)).toBe('throttled');
});

test.each([
  [
    'a restart answer from the local host retries as unavailable',
    new LocalIdentityReadError('http', 503),
    'unavailable',
  ],
  ['a refusal from the local host is refused', new LocalIdentityReadError('http', 403), 'refused'],
  [
    'a local answer with no readable identity is unreadable',
    new LocalIdentityReadError('malformed'),
    'unreadable',
  ],
  [
    'a stalled local read that timed out is unreachable',
    new DOMException('timed out', 'TimeoutError'),
    'unreachable',
  ],
] as const)('%s', (_name, error, failure) => {
  expect(classifyPrincipalReadFailure(error)).toBe(failure);
});
