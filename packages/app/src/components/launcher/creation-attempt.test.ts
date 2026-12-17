import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogWorkspace } from '@/lib/cloud-brain-catalog';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import {
  CREATION_STATUS_DELAY_MS,
  type CreationHandle,
  startCreationAttempt,
} from './creation-attempt';
import {
  type CreationAttemptState,
  NO_CREATION,
  transitionCreationAttempt,
} from './creation-attempt-state';
import type { CreateBrainInput } from './web-launcher-data';

const workspace: CatalogWorkspace = {
  workspaceId: 'o1',
  name: 'Acme',
  alias: 'acme',
  kind: 'team',
  canCreateBrains: true,
  atBrainLimit: false,
  canInviteMembers: true,
  canManageMembers: true,
  canManageBilling: true,
  canDelete: true,
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: null,
  lastOpenedAt: null,
};

const handles: CreationHandle[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.abandon();
  vi.useRealTimers();
});

function request(name: string): CreateBrainInput {
  return { workspace, name, description: '', alias: name.toLowerCase(), audience: 'team' };
}

function untilAborted<T>(answer: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    answer.then(resolve, reject);
  });
}

function heldServer() {
  const create = Promise.withResolvers<{ id: string; alias: string }>();
  const status = Promise.withResolvers<{ kind: 'cloud'; status: string }>();
  const signals: AbortSignal[] = [];
  const api = {
    brains: {
      create: (_input: unknown, { signal }: { signal: AbortSignal }) => {
        signals.push(signal);
        return untilAborted(create.promise, signal);
      },
      get: (_input: unknown, { signal }: { signal: AbortSignal }) =>
        untilAborted(status.promise, signal),
    },
  } as unknown as PublicApiClient;
  return { api, create, status, signals };
}

function start(api: PublicApiClient, name: string) {
  let state: CreationAttemptState = NO_CREATION;
  const handle = startCreationAttempt(api, request(name), 1, (event) => {
    state = transitionCreationAttempt(state, event);
  });
  handles.push(handle);
  return { handle, now: () => state };
}

describe('a creation attempt', () => {
  it('shows one creation from its request to its answer, then nothing', async () => {
    const server = heldServer();
    const { handle, now } = start(server.api, 'Roadmap');
    expect(now()).toMatchObject({ kind: 'sending', request: request('Roadmap') });

    server.create.resolve({ id: 'p', alias: 'roadmap' });
    await vi.waitFor(() => expect(now().kind).toBe('waiting'));
    server.status.resolve({ kind: 'cloud', status: 'ready' });

    expect(await handle.settled).toEqual({ ok: true, alias: 'roadmap' });
    expect(now()).toEqual({ kind: 'idle' });
  });

  it('keeps a failure to show until the creation is abandoned', async () => {
    const server = heldServer();
    const { handle, now } = start(server.api, 'Refused');
    server.create.reject(new Error('the request was refused'));

    expect(await handle.settled).toEqual({ ok: false, reason: 'try-again' });
    expect(now()).toMatchObject({ kind: 'failed', request: request('Refused') });

    handle.abandon();
    expect(now()).toEqual({ kind: 'idle' });
  });

  it('cancels the request when abandoned, and ignores its late answer', async () => {
    const server = heldServer();
    const { handle, now } = start(server.api, 'Roadmap');

    handle.abandon();
    server.create.resolve({ id: 'p', alias: 'roadmap' });

    expect(server.signals[0]?.aborted).toBe(true);
    expect(await handle.settled).toBeNull();
    expect(now()).toEqual({ kind: 'idle' });
  });

  it('announces a creation still in flight after the status delay', async () => {
    vi.useFakeTimers();
    const server = heldServer();
    const { now } = start(server.api, 'Slow');

    await vi.advanceTimersByTimeAsync(CREATION_STATUS_DELAY_MS - 1);
    expect(now()).toMatchObject({ announced: false });
    await vi.advanceTimersByTimeAsync(1);
    expect(now()).toMatchObject({ announced: true });
  });
});
