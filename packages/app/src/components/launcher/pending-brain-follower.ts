import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import {
  markPendingBrainFailed,
  markPendingBrainReady,
  type PendingBrainRecord,
  readPendingBrains,
} from '@/lib/pending-brain-record';
import { noteCreation } from './creation-watch';
import { type CreationOutcome, followCreation } from './web-launcher-data';

type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

interface Follower {
  readonly controller: AbortController;
  readonly outcome: Promise<CreationOutcome>;
}

// precedent #project-scope-as-one-unit app-wide: one follower per account and Brain being set up, so a project switch does not stop the record from learning that its setup ended.
const followers = new Map<string, Follower>();

function followerKey(accountId: string, brainId: string): string {
  return JSON.stringify([accountId, brainId]);
}

function startFollower(
  api: PublicApiClient,
  accountId: string,
  record: Pick<PendingBrainRecord, 'brainId' | 'createdAt'>,
  options: { sleep?: Sleep },
): { readonly follower: Follower; readonly started: boolean } {
  const key = followerKey(accountId, record.brainId);
  const running = followers.get(key);
  if (running !== undefined) return { follower: running, started: false };
  const controller = new AbortController();
  const outcome = followCreation(
    api,
    { brainId: record.brainId, acceptedAt: record.createdAt },
    { signal: controller.signal, ...options },
  )
    .catch((error: unknown): CreationOutcome => {
      if (!controller.signal.aborted)
        console.warn(
          '[pending-brain] following a creation stopped',
          { brainId: record.brainId },
          error,
        );
      return 'unsettled';
    })
    .then((settled) => {
      if (followers.get(key)?.controller === controller) followers.delete(key);
      if (controller.signal.aborted) return 'unsettled';
      if (settled === 'succeeded') markPendingBrainReady(accountId, record.brainId);
      if (settled === 'failed') markPendingBrainFailed(accountId, record.brainId, 'setup-failed');
      noteCreation({ kind: settled === 'failed' ? 'failed' : 'ended', brainId: record.brainId });
      return settled;
    });
  const follower = { controller, outcome };
  followers.set(key, follower);
  return { follower, started: true };
}

export function followPendingBrain(
  api: PublicApiClient,
  accountId: string,
  record: Pick<PendingBrainRecord, 'brainId' | 'createdAt'>,
  options: { sleep?: Sleep } = {},
): Promise<CreationOutcome> {
  return startFollower(api, accountId, record, options).follower.outcome;
}

export interface PendingBrainFollowerOwner {
  readonly recheck: (
    workspaceId: string,
    listAnswer?: { readonly firstInThisTab?: boolean },
  ) => void;
  readonly stop: () => void;
}

const RECHECK_FIRST_WAIT_MS = 2000;
const RECHECK_WAIT_CAP_MS = 30_000;

interface RecheckPace {
  waits: number;
  due: boolean;
  cooling: AbortController | undefined;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((elapse, abandon) => {
    const timer = setTimeout(elapse, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        abandon(signal.reason);
      },
      { once: true },
    );
  });
}

export function resumePendingBrainFollowers(
  api: PublicApiClient,
  accountId: string,
  options: { sleep?: Sleep } = {},
): PendingBrainFollowerOwner {
  const owned = new Map<string, Follower>();
  const watched = new WeakSet<Follower>();
  const paces = new Map<string, RecheckPace>();
  const wait = options.sleep ?? pause;
  let stopped = false;
  const accepted = (workspaceId?: string) =>
    readPendingBrains(accountId).filter(
      (record) =>
        record.phase === 'accepted' &&
        (workspaceId === undefined || record.workspaceId === workspaceId),
    );
  const paceOf = (key: string): RecheckPace => {
    const known = paces.get(key);
    if (known !== undefined) return known;
    const pace: RecheckPace = { waits: 0, due: false, cooling: undefined };
    paces.set(key, pace);
    return pace;
  };
  const coolDown = (record: PendingBrainRecord, pace: RecheckPace) => {
    const controller = new AbortController();
    pace.cooling = controller;
    const ms = Math.min(RECHECK_FIRST_WAIT_MS * 2 ** pace.waits, RECHECK_WAIT_CAP_MS);
    pace.waits += 1;
    void wait(ms, controller.signal).then(
      () => {
        if (stopped || pace.cooling !== controller) return;
        pace.cooling = undefined;
        if (!pace.due) return;
        pace.due = false;
        const current = accepted(record.workspaceId).find(
          (candidate) => candidate.brainId === record.brainId,
        );
        if (current !== undefined && !follow(current)) pace.due = true;
      },
      (error: unknown) => {
        if (!controller.signal.aborted) throw error;
      },
    );
  };
  const follow = (record: PendingBrainRecord) => {
    const key = followerKey(accountId, record.brainId);
    const { follower, started } = startFollower(api, accountId, record, options);
    if (started) owned.set(key, follower);
    if (!watched.has(follower)) {
      watched.add(follower);
      void follower.outcome.then((settled) => {
        if (stopped) return;
        if (settled !== 'unsettled') {
          paces.delete(key);
          return;
        }
        const pace = paceOf(key);
        if (pace.cooling === undefined) coolDown(record, pace);
      });
    }
    return started;
  };
  for (const record of accepted()) follow(record);
  return {
    recheck: (workspaceId, listAnswer = {}) => {
      if (stopped) return;
      for (const record of accepted(workspaceId)) {
        const key = followerKey(accountId, record.brainId);
        const pace = paces.get(key);
        if (pace?.cooling !== undefined) {
          pace.due = true;
          continue;
        }
        if (!follow(record) && listAnswer.firstInThisTab !== true) paceOf(key).due = true;
      }
    },
    stop: () => {
      stopped = true;
      for (const pace of paces.values()) pace.cooling?.abort();
      paces.clear();
      for (const [key, follower] of owned) {
        follower.controller.abort();
        if (followers.get(key) === follower) followers.delete(key);
      }
      owned.clear();
    },
  };
}

export function stopPendingBrainFollowersForTests(): void {
  for (const follower of followers.values()) follower.controller.abort();
  followers.clear();
}
