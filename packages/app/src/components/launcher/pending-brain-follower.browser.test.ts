import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  notePendingWriting,
  type PendingBrainIdentity,
  readPendingBrains,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
} from '@/lib/pending-brain-record';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { noteCreation, resetWatchedCreationsForTests, watchedCreations } from './creation-watch';
import {
  followPendingBrain,
  resumePendingBrainFollowers,
  stopPendingBrainFollowersForTests,
} from './pending-brain-follower';

let leaveCloudWebPage: () => void = () => {};

beforeEach(() => {
  leaveCloudWebPage = enterCloudWebPage();
});

afterEach(() => {
  leaveCloudWebPage();
});

const ACCOUNT = 'account-a';

function brain(name: string): PendingBrainIdentity {
  const alias = name.toLowerCase();
  return {
    brainId: `brain-${alias}`,
    workspaceId: 'w1',
    workspaceAlias: 'acme',
    alias,
    name,
    description: '',
    createdAt: Date.now(),
    audience: 'team',
  };
}

function brainReads(answers: Record<string, readonly string[]>) {
  const reads: string[] = [];
  const left = new Map(Object.entries(answers).map(([id, list]) => [id, [...list]]));
  const client = {
    brains: {
      get: async ({ brainId }: { brainId: string }) => {
        reads.push(brainId);
        const list = left.get(brainId) ?? [];
        const status = list.length > 1 ? list.shift() : list[0];
        if (status === undefined) throw new Error(`no answer for ${brainId}`);
        return { kind: 'cloud', brainId, status };
      },
    },
  } as unknown as PublicApiClient;
  return { client, reads };
}

const noWait = async () => {};

function unansweredReads() {
  const outstanding: Array<(error: unknown) => void> = [];
  const get = vi.fn(
    () =>
      new Promise<never>((_answer, refuse) => {
        outstanding.push(refuse);
      }),
  );
  return { client: { brains: { get } } as unknown as PublicApiClient, get, outstanding };
}

function controlledWaits() {
  const asked: Array<{ readonly ms: number; readonly elapse: () => void }> = [];
  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((elapse, abandon) => {
      asked.push({ ms, elapse });
      signal.addEventListener('abort', () => abandon(signal.reason), { once: true });
    });
  return { asked, sleep };
}

function refuseTheReadOut(outstanding: Array<(error: unknown) => void>) {
  const refuse = outstanding.shift();
  if (refuse === undefined) throw new Error('no status read is out');
  expect(outstanding).toEqual([]);
  refuse(Object.assign(new Error('unauthorized'), { status: 401 }));
}

function askedWait(asked: ReturnType<typeof controlledWaits>['asked'], index: number) {
  return vi.waitFor(() => {
    const wait = asked[index];
    if (wait === undefined) throw new Error(`wait ${index} has not been asked for`);
    return wait;
  });
}

function afterQueuedWork() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  stopPendingBrainFollowersForTests();
  resetWatchedCreationsForTests();
  resetPendingBrainsForTests();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('following a pending Brain creation', () => {
  test('moves the record to ready when the brain reads ready', async () => {
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);
    const { client, reads } = brainReads({
      [roadmap.brainId]: ['pending', 'pending', 'ready'],
    });
    await expect(followPendingBrain(client, ACCOUNT, roadmap, { sleep: noWait })).resolves.toBe(
      'succeeded',
    );
    expect(reads).toEqual([roadmap.brainId, roadmap.brainId, roadmap.brainId]);
    expect(readPendingBrains(ACCOUNT)).toEqual([
      { ...roadmap, operationId: roadmap.brainId, phase: 'ready', wroteAt: null },
    ]);
  });

  test('moves a record holding writing to failed, and drops one holding none, when the brain reads failed', async () => {
    const roadmap = brain('Roadmap');
    const lab = brain('Lab');
    recordAcceptedBrain(ACCOUNT, roadmap);
    recordAcceptedBrain(ACCOUNT, lab);
    notePendingWriting(ACCOUNT, roadmap.brainId, 7);
    const { client } = brainReads({
      [roadmap.brainId]: ['failed'],
      [lab.brainId]: ['failed'],
    });
    await expect(followPendingBrain(client, ACCOUNT, roadmap, { sleep: noWait })).resolves.toBe(
      'failed',
    );
    await followPendingBrain(client, ACCOUNT, lab, { sleep: noWait });
    expect(readPendingBrains(ACCOUNT)).toEqual([
      {
        ...roadmap,
        operationId: roadmap.brainId,
        phase: 'failed',
        wroteAt: 7,
        failure: 'setup-failed',
      },
    ]);
  });

  test('leaves the record as it was when the status cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);
    const client = {
      brains: {
        get: async () => {
          throw Object.assign(new Error('unauthorized'), { status: 401 });
        },
      },
    } as unknown as PublicApiClient;
    await expect(followPendingBrain(client, ACCOUNT, roadmap, { sleep: noWait })).resolves.toBe(
      'unsettled',
    );
    expect(readPendingBrains(ACCOUNT)).toEqual([
      { ...roadmap, operationId: roadmap.brainId, phase: 'accepted', wroteAt: null },
    ]);
  });

  test('runs one follower per Brain, however often it is asked', async () => {
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);
    const answer = Promise.withResolvers<{ kind: 'cloud'; status: string }>();
    const get = vi.fn(() => answer.promise);
    const client = { brains: { get } } as unknown as PublicApiClient;
    const first = followPendingBrain(client, ACCOUNT, roadmap, { sleep: noWait });
    const second = followPendingBrain(client, ACCOUNT, roadmap, { sleep: noWait });
    expect(second).toBe(first);
    answer.resolve({ kind: 'cloud', status: 'ready' });
    await first;
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('resuming followers after a reload', () => {
  test('follows each Brain still being set up, and none that is ready or failed', async () => {
    const roadmap = brain('Roadmap');
    const lab = brain('Lab');
    const notes = brain('Notes');
    recordAcceptedBrain(ACCOUNT, roadmap);
    recordAcceptedBrain(ACCOUNT, lab);
    recordAcceptedBrain(ACCOUNT, notes);
    const { client: settle } = brainReads({ [lab.brainId]: ['ready'] });
    await followPendingBrain(settle, ACCOUNT, lab, { sleep: noWait });
    resetPendingBrainsForTests();

    const { client, reads } = brainReads({
      [roadmap.brainId]: ['ready'],
      [notes.brainId]: ['pending', 'ready'],
    });
    resumePendingBrainFollowers(client, ACCOUNT, { sleep: noWait });
    await vi.waitFor(() =>
      expect(readPendingBrains(ACCOUNT).map(({ brainId, phase }) => [brainId, phase])).toEqual([
        [roadmap.brainId, 'ready'],
        [lab.brainId, 'ready'],
        [notes.brainId, 'ready'],
      ]),
    );
    expect(new Set(reads)).toEqual(new Set([roadmap.brainId, notes.brainId]));
  });

  test('stopping a resume leaves alone a follower that was already running, which still settles its record', async () => {
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);
    const answer = Promise.withResolvers<{ kind: 'cloud'; status: string }>();
    const get = vi.fn(() => answer.promise);
    const client = { brains: { get } } as unknown as PublicApiClient;
    const running = followPendingBrain(client, ACCOUNT, roadmap, { sleep: noWait });
    const { stop } = resumePendingBrainFollowers(client, ACCOUNT, { sleep: noWait });
    stop();
    expect(followPendingBrain(client, ACCOUNT, roadmap, { sleep: noWait })).toBe(running);
    answer.resolve({ kind: 'cloud', status: 'ready' });
    await expect(running).resolves.toBe('succeeded');
    expect(get).toHaveBeenCalledTimes(1);
    expect(readPendingBrains(ACCOUNT)).toEqual([
      { ...roadmap, operationId: roadmap.brainId, phase: 'ready', wroteAt: null },
    ]);
  });

  test('stopping the resumed followers leaves their records untouched', async () => {
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);
    const answer = Promise.withResolvers<{ kind: 'cloud'; status: string }>();
    const asked = Promise.withResolvers<void>();
    const client = {
      brains: {
        get: () => {
          asked.resolve();
          return answer.promise;
        },
      },
    } as unknown as PublicApiClient;
    const { stop } = resumePendingBrainFollowers(client, ACCOUNT, { sleep: noWait });
    await asked.promise;
    stop();
    answer.resolve({ kind: 'cloud', status: 'ready' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(readPendingBrains(ACCOUNT)).toEqual([
      { ...roadmap, operationId: roadmap.brainId, phase: 'accepted', wroteAt: null },
    ]);
  });
});

describe('rechecking a workspace once it can be read again', () => {
  test('asks again when a newer recheck arrives while an earlier one is still out and that answer cannot tell', async () => {
    const firstAnswer = Promise.withResolvers<{ kind: 'cloud'; status: string }>();
    const get = vi
      .fn()
      .mockReturnValueOnce(firstAnswer.promise)
      .mockResolvedValueOnce({ kind: 'cloud', status: 'ready' });
    const followers = resumePendingBrainFollowers(
      { brains: { get } } as unknown as PublicApiClient,
      ACCOUNT,
      { sleep: noWait },
    );
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);

    followers.recheck(roadmap.workspaceId);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    followers.recheck(roadmap.workspaceId);
    firstAnswer.reject(Object.assign(new Error('unauthorized'), { status: 401 }));

    await vi.waitFor(() =>
      expect(readPendingBrains(ACCOUNT)).toEqual([
        { ...roadmap, operationId: roadmap.brainId, phase: 'ready', wroteAt: null },
      ]),
    );
  });
});

describe('pacing the status reads of a brain whose reads keep ending without an answer', () => {
  test('reads its status at a pace that slows on its own, however often its workspace list answers', async () => {
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);
    const { client, get, outstanding } = unansweredReads();
    const { asked, sleep } = controlledWaits();
    const followers = resumePendingBrainFollowers(client, ACCOUNT, { sleep });
    onTestFinished(followers.stop);
    const endReadUnanswered = async () => {
      const refuse = outstanding.shift();
      if (refuse === undefined) throw new Error('no status read is out');
      expect(outstanding).toEqual([]);
      const ended = followPendingBrain(client, ACCOUNT, roadmap, { sleep });
      refuse(Object.assign(new Error('unauthorized'), { status: 401 }));
      await expect(ended).resolves.toBe('unsettled');
    };

    expect(get).toHaveBeenCalledTimes(1);
    await endReadUnanswered();
    for (let listAnswer = 0; listAnswer < 4; listAnswer += 1) {
      followers.recheck(roadmap.workspaceId);
      if (outstanding.length > 0) await endReadUnanswered();
    }
    expect(get.mock.calls.length).toBeLessThanOrEqual(2);

    for (let elapsed = 0; elapsed < 3; elapsed += 1) {
      const wait = await vi.waitFor(() => {
        const next = asked[elapsed];
        if (next === undefined) throw new Error('no wait has been asked for');
        return next;
      });
      const readsBefore = get.mock.calls.length;
      for (let listAnswer = 0; listAnswer < 4; listAnswer += 1)
        followers.recheck(roadmap.workspaceId);
      expect(get).toHaveBeenCalledTimes(readsBefore);
      wait.elapse();
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(readsBefore + 1));
      await endReadUnanswered();
    }
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(3));
    const waits = asked.map(({ ms }) => ms);
    expect(waits).toEqual(waits.toSorted((shorter, longer) => shorter - longer));
    expect(Math.max(...waits)).toBeGreaterThan(Math.min(...waits));
  });

  test('reads its status no further on its own when its workspace list does not answer, and at once when it next does', async () => {
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);
    const { client, get, outstanding } = unansweredReads();
    const { asked, sleep } = controlledWaits();
    const followers = resumePendingBrainFollowers(client, ACCOUNT, { sleep });
    onTestFinished(followers.stop);
    const ended = followPendingBrain(client, ACCOUNT, roadmap, { sleep });
    const refuse = outstanding.shift();
    if (refuse === undefined) throw new Error('no status read is out');
    refuse(Object.assign(new Error('unauthorized'), { status: 401 }));
    await expect(ended).resolves.toBe('unsettled');

    for (const { elapse } of asked) elapse();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(get).toHaveBeenCalledTimes(1);

    followers.recheck(roadmap.workspaceId);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  });

  test('reads its status no further when the read its list answer led to cannot tell and the list stays silent through the next wait, and at once when it next answers', async () => {
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);
    const { client, get, outstanding } = unansweredReads();
    const { asked, sleep } = controlledWaits();
    const followers = resumePendingBrainFollowers(client, ACCOUNT, { sleep });
    onTestFinished(followers.stop);
    const startUp = followPendingBrain(client, ACCOUNT, roadmap, { sleep });
    refuseTheReadOut(outstanding);
    await expect(startUp).resolves.toBe('unsettled');

    const firstWait = await askedWait(asked, 0);
    followers.recheck(roadmap.workspaceId);
    firstWait.elapse();
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    const listAsked = followPendingBrain(client, ACCOUNT, roadmap, { sleep });
    refuseTheReadOut(outstanding);
    await expect(listAsked).resolves.toBe('unsettled');

    const nextWait = await askedWait(asked, 1);
    nextWait.elapse();
    await afterQueuedWork();
    expect(get).toHaveBeenCalledTimes(2);

    followers.recheck(roadmap.workspaceId);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
  });

  test('reads its status once more after its next wait when its list answered during a wait that ended while a read begun elsewhere was out, and that read cannot tell', async () => {
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);
    const { client, get, outstanding } = unansweredReads();
    const { asked, sleep } = controlledWaits();
    const followers = resumePendingBrainFollowers(client, ACCOUNT, { sleep });
    onTestFinished(followers.stop);
    const startUp = followPendingBrain(client, ACCOUNT, roadmap, { sleep });
    refuseTheReadOut(outstanding);
    await expect(startUp).resolves.toBe('unsettled');

    const firstWait = await askedWait(asked, 0);
    followers.recheck(roadmap.workspaceId);
    const opened = followPendingBrain(client, ACCOUNT, roadmap, { sleep });
    expect(get).toHaveBeenCalledTimes(2);
    followers.recheck(roadmap.workspaceId);
    firstWait.elapse();
    await afterQueuedWork();
    expect(get).toHaveBeenCalledTimes(2);

    refuseTheReadOut(outstanding);
    await expect(opened).resolves.toBe('unsettled');
    const nextWait = await askedWait(asked, 1);
    expect(get).toHaveBeenCalledTimes(2);
    nextWait.elapse();
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
  });

  test('stops slowing its status reads once their wait reaches a ceiling, however long its reads keep ending without an answer', async () => {
    const roadmap = brain('Roadmap');
    recordAcceptedBrain(ACCOUNT, roadmap);
    const { client, get, outstanding } = unansweredReads();
    const { asked, sleep } = controlledWaits();
    const followers = resumePendingBrainFollowers(client, ACCOUNT, { sleep });
    onTestFinished(followers.stop);
    const startUp = followPendingBrain(client, ACCOUNT, roadmap, { sleep });
    refuseTheReadOut(outstanding);
    await expect(startUp).resolves.toBe('unsettled');

    const rounds = 8;
    for (let round = 0; round < rounds; round += 1) {
      const wait = await askedWait(asked, round);
      followers.recheck(roadmap.workspaceId);
      wait.elapse();
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(round + 2));
      const ended = followPendingBrain(client, ACCOUNT, roadmap, { sleep });
      refuseTheReadOut(outstanding);
      await expect(ended).resolves.toBe('unsettled');
    }
    await askedWait(asked, rounds);

    const waits = asked.map(({ ms }) => ms);
    expect(waits).toEqual(waits.toSorted((shorter, longer) => shorter - longer));
    expect(Math.max(...waits)).toBeGreaterThan(Math.min(...waits));
    expect(waits.at(-1)).toBe(waits.at(-2));
  });
});

describe('the one follower of a handed-off creation', () => {
  test('also tells the creation watch how setup ended, so Home and the sidebar learn it wherever the creator is', async () => {
    const roadmap = brain('Roadmap');
    const lab = brain('Lab');
    for (const { brainId, workspaceId, workspaceAlias, name, alias, audience } of [roadmap, lab])
      noteCreation({
        kind: 'accepted',
        creation: { brainId, workspaceId, workspaceAlias, name, description: '', alias, audience },
      });
    recordAcceptedBrain(ACCOUNT, roadmap);
    recordAcceptedBrain(ACCOUNT, lab);
    notePendingWriting(ACCOUNT, roadmap.brainId, 7);
    const { client } = brainReads({
      [roadmap.brainId]: ['failed'],
      [lab.brainId]: ['ready'],
    });

    await followPendingBrain(client, ACCOUNT, roadmap, { sleep: noWait });
    await followPendingBrain(client, ACCOUNT, lab, { sleep: noWait });

    expect(watchedCreations()).toEqual([
      expect.objectContaining({ brainId: roadmap.brainId, phase: 'failed' }),
    ]);
  });
});
