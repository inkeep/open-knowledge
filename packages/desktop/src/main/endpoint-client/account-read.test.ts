import type { LocalAccount } from '@inkeep/openknowledge-core/local-api';
import { CLOUD_PROBE_DELAYS_MS } from '@inkeep/openknowledge-daemon/bindings';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  type AccountRead,
  type AccountReadDeps,
  accountIdFor,
  createAccountRead,
  type MainEndpointSource,
  type SignedInAccount,
} from './account-read.ts';
import {
  CLOUD_ORIGIN,
  SIGNED_IN,
  SIGNED_OUT,
  startAnsweringEndpoint,
} from './endpoint-client.test-helper.ts';
import { createMainEndpointClient, type MainEndpoint } from './main-endpoint-client.ts';

const ANSWER_LIMIT = { timeout: 10_000 };

function heldEndpoint(start: MainEndpoint | null) {
  let current = start;
  const listeners = new Set<() => void>();
  const source: MainEndpointSource = {
    current: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    source,
    become(next: MainEndpoint | null) {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

function readThrough(
  source: MainEndpointSource,
  client = createMainEndpointClient(source.current),
) {
  const read = createAccountRead({ endpoint: source, client });
  onTestFinished(() => read.dispose());
  return read;
}

async function signedIn(read: AccountRead): Promise<void> {
  await expect
    .poll(() => read.current(), ANSWER_LIMIT)
    .toEqual({ status: 'signed-in', cloudOrigin: CLOUD_ORIGIN, accountId: SIGNED_IN.accountId });
}

describe("main's read of who is signed in", () => {
  test('reads nothing before the endpoint is available, and the signed-in account once it is', async () => {
    const answering = await startAnsweringEndpoint(async () => SIGNED_IN);
    const held = heldEndpoint(null);
    const read = readThrough(held.source);

    expect(read.current()).toEqual({ status: 'unknown' });
    expect(answering.accountReads()).toBe(0);

    held.become(answering.endpoint.value);
    await signedIn(read);
  });

  test('an unfamiliar account state clears the last known identity without signing out', async () => {
    const answering = await startAnsweringEndpoint(async () => SIGNED_IN);
    const read = readThrough(heldEndpoint(answering.endpoint.value).source);
    await signedIn(read);
    answering.answer(async () => ({ kind: 'unknown', raw: { kind: 'switching' } }));
    const changed = Promise.withResolvers<void>();
    read.onChange(changed.resolve);
    read.readAgain();
    await changed.promise;
    expect(read.current()).toEqual({ status: 'unknown' });
  });

  test('reads again on an account message', async () => {
    const answering = await startAnsweringEndpoint(async () => SIGNED_IN);
    const read = readThrough(heldEndpoint(answering.endpoint.value).source);
    await signedIn(read);

    answering.answer(async () => SIGNED_OUT);
    read.readAgain();

    await expect.poll(() => read.current(), ANSWER_LIMIT).toEqual({ status: 'signed-out' });
  });

  test('reads as unknown, never signed out, when the endpoint cannot read the sign-in', async () => {
    const answering = await startAnsweringEndpoint(async () => SIGNED_IN);
    const read = readThrough(heldEndpoint(answering.endpoint.value).source);
    await signedIn(read);

    answering.answer(async () => 'cloud_unreachable');
    read.readAgain();

    await expect.poll(() => read.current(), ANSWER_LIMIT).toEqual({ status: 'unknown' });
  });

  test('reads as unknown at once when the endpoint stops being available', async () => {
    const answering = await startAnsweringEndpoint(async () => SIGNED_IN);
    const held = heldEndpoint(answering.endpoint.value);
    const read = readThrough(held.source);
    await signedIn(read);

    held.become(null);

    expect(read.current()).toEqual({ status: 'unknown' });
  });

  test('keeps the answer of the latest read when an earlier read answers after it', async () => {
    const answers: ((answer: LocalAccount) => void)[] = [];
    const client: AccountReadDeps['client'] = {
      account: {
        get: () => new Promise<LocalAccount>((resolve) => answers.push(resolve)),
      },
    };
    const held = heldEndpoint({
      origin: 'https://127.0.0.1:1',
      capability: 'capability',
      fingerprint256: 'AA',
    });
    const read = createAccountRead({ endpoint: held.source, client });
    onTestFinished(() => read.dispose());
    read.readAgain();
    expect(answers).toHaveLength(2);
    const [earlier, later] = answers;

    later?.(SIGNED_OUT);
    await expect.poll(() => read.current()).toEqual({ status: 'signed-out' });
    earlier?.(SIGNED_IN);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(read.current()).toEqual({ status: 'signed-out' });
  });
});

const AVAILABLE: MainEndpoint = {
  origin: 'https://127.0.0.1:1',
  capability: 'capability',
  fingerprint256: 'AA',
};

function answeredOneByOne() {
  const answers: ((answer: LocalAccount) => void)[] = [];
  const client: AccountReadDeps['client'] = {
    account: {
      get: () => new Promise<LocalAccount>((resolve) => answers.push(resolve)),
    },
  };
  return { client, answers };
}

const readsSettled = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("telling main's parts when the answer changes", () => {
  test('each listener hears every change of answer, to another account, to signed out and to unknown, and nothing for a read that answers the same', async () => {
    const { client, answers } = answeredOneByOne();
    const held = heldEndpoint(AVAILABLE);
    const read = createAccountRead({ endpoint: held.source, client });
    onTestFinished(() => read.dispose());
    const heard: SignedInAccount[] = [];
    read.onChange(() => heard.push(read.current()));
    const another = { ...SIGNED_IN, accountId: 'usr_grace' };

    answers[0]?.(SIGNED_IN);
    await readsSettled();
    read.readAgain();
    answers[1]?.(SIGNED_IN);
    await readsSettled();
    read.readAgain();
    answers[2]?.(another);
    await readsSettled();
    read.readAgain();
    answers[3]?.(SIGNED_OUT);
    await readsSettled();
    held.become(null);
    held.become(null);

    expect(heard).toEqual([
      { status: 'signed-in', cloudOrigin: CLOUD_ORIGIN, accountId: SIGNED_IN.accountId },
      { status: 'signed-in', cloudOrigin: CLOUD_ORIGIN, accountId: 'usr_grace' },
      { status: 'signed-out' },
      { status: 'unknown' },
    ]);
  });

  test('a listener that stopped listening, or one on a read that was disposed, hears nothing more', async () => {
    const { client, answers } = answeredOneByOne();
    const held = heldEndpoint(AVAILABLE);
    const read = createAccountRead({ endpoint: held.source, client });
    let stoppedHeard = 0;
    let keptHeard = 0;
    const stop = read.onChange(() => {
      stoppedHeard += 1;
    });
    read.onChange(() => {
      keptHeard += 1;
    });

    stop();
    answers[0]?.(SIGNED_IN);
    await readsSettled();
    read.dispose();
    read.readAgain();
    answers[1]?.(SIGNED_OUT);
    held.become(null);
    await readsSettled();

    expect({ stoppedHeard, keptHeard }).toEqual({ stoppedHeard: 0, keptHeard: 1 });
  });
});

describe('the account a brain is kept under', () => {
  const brainOn = (origin: string) => `${origin}/brains/0195ca00-0000-7000-8000-0000000000d1`;
  const signedInHere = {
    status: 'signed-in',
    cloudOrigin: CLOUD_ORIGIN,
    accountId: SIGNED_IN.accountId,
  } as const;

  test('is the signed-in account for a brain on its own Cloud server', () => {
    expect(accountIdFor(signedInHere, brainOn(CLOUD_ORIGIN))).toBe(SIGNED_IN.accountId);
  });

  test('is none for a brain on another Cloud server, or while nobody is known to be signed in', () => {
    expect(accountIdFor(signedInHere, brainOn('https://other-cloud.example'))).toBeNull();
    expect(accountIdFor({ status: 'signed-out' }, brainOn(CLOUD_ORIGIN))).toBeNull();
    expect(accountIdFor({ status: 'unknown' }, brainOn(CLOUD_ORIGIN))).toBeNull();
  });
});

describe('reading again', () => {
  test('publishes a changed account, a signed-out answer and an unavailable answer', async () => {
    const answering = await startAnsweringEndpoint(async () => SIGNED_IN);
    const read = readThrough(heldEndpoint(answering.endpoint.value).source);
    await signedIn(read);
    const other = { ...SIGNED_IN, accountId: `${SIGNED_IN.accountId}-other` };
    answering.answer(async () => other);
    read.readAgain();
    await expect
      .poll(() => read.current(), ANSWER_LIMIT)
      .toEqual({
        status: 'signed-in',
        cloudOrigin: other.cloudOrigin,
        accountId: other.accountId,
      });
    answering.answer(async () => SIGNED_OUT);
    read.readAgain();
    await expect.poll(() => read.current(), ANSWER_LIMIT).toEqual({ status: 'signed-out' });
    answering.answer(async () => 'cloud_unreachable');
    read.readAgain();
    await expect.poll(() => read.current(), ANSWER_LIMIT).toEqual({ status: 'unknown' });
  });
});

test('any admitted account event publishes unknown before its authoritative read, and keeps only the latest answer', async () => {
  const { client, answers } = answeredOneByOne();
  const held = heldEndpoint(AVAILABLE);
  const read = createAccountRead({ endpoint: held.source, client });
  onTestFinished(() => read.dispose());
  answers[0]?.(SIGNED_IN);
  await signedIn(read);
  const heard: SignedInAccount[] = [];
  read.onChange(() => heard.push(read.current()));

  read.accountChanged();
  expect(read.current()).toEqual({ status: 'unknown' });
  read.accountChanged();
  expect(read.current()).toEqual({ status: 'unknown' });
  expect(heard).toEqual([{ status: 'unknown' }]);
  expect(answers).toHaveLength(3);
  answers[2]?.(SIGNED_IN);
  await signedIn(read);
  answers[1]?.(SIGNED_OUT);
  await readsSettled();
  expect(read.current()).toEqual({
    status: 'signed-in',
    cloudOrigin: CLOUD_ORIGIN,
    accountId: SIGNED_IN.accountId,
  });
});

test('an invalidation listener failure still starts the authoritative read', async () => {
  const { client, answers } = answeredOneByOne();
  const read = createAccountRead({ endpoint: heldEndpoint(AVAILABLE).source, client });
  onTestFinished(() => read.dispose());
  answers[0]?.(SIGNED_IN);
  await signedIn(read);
  read.readAgain();
  const failure = new Error('invalidation listener failed');
  read.onChange(() => {
    if (read.current().status === 'unknown') throw failure;
  });

  expect(() => read.accountChanged()).toThrow(failure);
  expect(read.current()).toEqual({ status: 'unknown' });
  expect(answers).toHaveLength(3);
  answers[2]?.(SIGNED_OUT);
  await expect.poll(() => read.current(), ANSWER_LIMIT).toEqual({ status: 'signed-out' });
  answers[1]?.(SIGNED_IN);
  await readsSettled();
  expect(read.current()).toEqual({ status: 'signed-out' });
});

test('a rejected obsolete account request cannot replace the newest answer', async () => {
  const answers: PromiseWithResolvers<LocalAccount>[] = [];
  const read = createAccountRead({
    endpoint: heldEndpoint(AVAILABLE).source,
    client: {
      account: {
        get: () => {
          const answer = Promise.withResolvers<LocalAccount>();
          answers.push(answer);
          return answer.promise;
        },
      },
    },
  });
  onTestFinished(() => {
    read.dispose();
    for (const answer of answers) answer.resolve(SIGNED_OUT);
  });
  answers[0]?.resolve(SIGNED_IN);
  await readsSettled();
  read.readAgain();
  read.readAgain();
  expect(answers).toHaveLength(3);
  answers[2]?.resolve(SIGNED_OUT);
  await expect.poll(() => read.current(), ANSWER_LIMIT).toEqual({ status: 'signed-out' });
  answers[1]?.reject(new Error('obsolete owned endpoint request failed'));
  await readsSettled();
  expect(read.current()).toEqual({ status: 'signed-out' });
});

test('account invalidation never republishes the old identity from an earlier read', async () => {
  const { client, answers } = answeredOneByOne();
  const read = createAccountRead({ endpoint: heldEndpoint(AVAILABLE).source, client });
  onTestFinished(() => {
    read.dispose();
    for (const answer of answers) answer(SIGNED_OUT);
  });
  answers[0]?.(SIGNED_IN);
  await readsSettled();
  const heard: SignedInAccount[] = [];
  read.onChange(() => heard.push(read.current()));
  read.readAgain();
  read.accountChanged();
  expect(read.current()).toEqual({ status: 'unknown' });
  answers[2]?.(SIGNED_OUT);
  await expect.poll(() => read.current(), ANSWER_LIMIT).toEqual({ status: 'signed-out' });
  answers[1]?.(SIGNED_IN);
  await readsSettled();
  expect(read.current()).toEqual({ status: 'signed-out' });
  expect(heard).toEqual([{ status: 'unknown' }, { status: 'signed-out' }]);
});

test('endpoint loss reads as unknown and rejects a late answer from a read started before it', async () => {
  const { client, answers } = answeredOneByOne();
  const held = heldEndpoint(AVAILABLE);
  const read = createAccountRead({ endpoint: held.source, client });
  onTestFinished(() => {
    read.dispose();
    for (const answer of answers) answer(SIGNED_OUT);
  });
  answers[0]?.(SIGNED_IN);
  await signedIn(read);
  read.readAgain();
  expect(answers).toHaveLength(2);
  held.become(null);
  expect(read.current()).toEqual({ status: 'unknown' });
  answers[1]?.(SIGNED_IN);
  await readsSettled();
  expect(read.current()).toEqual({ status: 'unknown' });
});

test('dispose prevents later publications and later reads', async () => {
  const { client, answers } = answeredOneByOne();
  const read = createAccountRead({ endpoint: heldEndpoint(AVAILABLE).source, client });
  onTestFinished(() => {
    read.dispose();
    for (const answer of answers) answer(SIGNED_OUT);
  });
  answers[0]?.(SIGNED_IN);
  await readsSettled();
  const heard: SignedInAccount[] = [];
  read.onChange(() => heard.push(read.current()));
  read.readAgain();
  answers[1]?.(SIGNED_OUT);
  await expect.poll(() => read.current(), ANSWER_LIMIT).toEqual({ status: 'signed-out' });
  expect(heard).toEqual([{ status: 'signed-out' }]);
  heard.length = 0;
  read.readAgain();
  expect(answers).toHaveLength(3);
  read.dispose();
  answers[2]?.(SIGNED_IN);
  await readsSettled();
  read.readAgain();
  read.accountChanged();
  await readsSettled();
  expect(answers).toHaveLength(3);
  expect(read.current()).toEqual({ status: 'signed-out' });
  expect(heard).toEqual([]);
});

test('recovers the authoritative account after a real unavailable response without another account or network event', async () => {
  const answering = await startAnsweringEndpoint(async () => 'cloud_unreachable');
  const read = readThrough(heldEndpoint(answering.endpoint.value).source);
  await expect.poll(() => answering.accountReads(), ANSWER_LIMIT).toBeGreaterThan(0);
  answering.answer(async () => SIGNED_IN);

  await signedIn(read);
  expect(answering.accountReads()).toBeGreaterThan(1);
});

describe('recovering an unavailable account read', () => {
  function unavailableRead() {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const held = heldEndpoint(AVAILABLE);
    const get = vi
      .fn<AccountReadDeps['client']['account']['get']>()
      .mockRejectedValue(new Error('endpoint unavailable'));
    const read = readThrough(held.source, { account: { get } });
    return { held, read, get };
  }

  test('backs off failed reads, then stops retrying after a known signed-out answer', async () => {
    const { read, get } = unavailableRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(1);
    for (const delay of [...CLOUD_PROBE_DELAYS_MS, CLOUD_PROBE_DELAYS_MS.at(-1) ?? 0]) {
      const before = get.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(get).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(get).toHaveBeenCalledTimes(before + 1);
    }
    get.mockResolvedValue(SIGNED_OUT);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS.at(-1) ?? 0);
    expect(read.current()).toEqual({ status: 'signed-out' });
    const completed = get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).toHaveBeenCalledTimes(completed);
  });

  test.each(['endpoint-lost', 'disposed'] as const)(
    'starts no more reads after %s',
    async (stop) => {
      const { held, read, get } = unavailableRead();
      await vi.advanceTimersByTimeAsync(0);
      expect(get).toHaveBeenCalledTimes(1);
      if (stop === 'disposed') read.dispose();
      else held.become(null);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(get).toHaveBeenCalledTimes(1);
      expect(read.current()).toEqual({ status: 'unknown' });
    },
  );

  test('a late answer from a superseded read cannot reset recovery backoff', async () => {
    const { read, get } = unavailableRead();
    const stale = Promise.withResolvers<LocalAccount>();
    get.mockImplementationOnce(() => stale.promise);
    read.readAgain();
    read.readAgain();
    await vi.advanceTimersByTimeAsync(0);
    stale.resolve(SIGNED_IN);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[0]);
    const failedAgain = get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(CLOUD_PROBE_DELAYS_MS[1] - 1);
    expect(get).toHaveBeenCalledTimes(failedAgain);
    expect(read.current()).toEqual({ status: 'unknown' });
    await vi.advanceTimersByTimeAsync(1);
    expect(get).toHaveBeenCalledTimes(failedAgain + 1);
  });

  test('an explicit successful read cancels the pending recovery read', async () => {
    const { read, get } = unavailableRead();
    await vi.advanceTimersByTimeAsync(0);
    get.mockResolvedValue(SIGNED_IN);
    read.readAgain();
    await vi.advanceTimersByTimeAsync(0);
    expect(read.current()).toMatchObject({ status: 'signed-in' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
