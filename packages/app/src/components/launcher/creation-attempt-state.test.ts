import { describe, expect, it } from 'vitest';
import type { CatalogWorkspace } from '@/lib/cloud-brain-catalog';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import {
  type CreationAttemptEvent,
  type CreationAttemptState,
  creationInFlight,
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

const roadmap: CreateBrainInput = {
  workspace,
  name: 'Roadmap',
  description: '',
  alias: 'roadmap',
  audience: 'team',
};
const wiki: CreateBrainInput = {
  workspace,
  name: 'Wiki',
  description: '',
  alias: 'wiki',
  audience: 'restricted',
};

function run(state: CreationAttemptState, ...events: CreationAttemptEvent[]) {
  return events.reduce(transitionCreationAttempt, state);
}

const sending = run(NO_CREATION, { kind: 'submitted', attempt: 1, request: roadmap });
const waiting = run(sending, { kind: 'accepted', attempt: 1 });
const failed = run(sending, {
  kind: 'refused',
  attempt: 1,
  failure: { ok: false, reason: 'alias-taken' },
});

describe('transitionCreationAttempt', () => {
  it.each<{
    readonly from: string;
    readonly state: CreationAttemptState;
    readonly event: CreationAttemptEvent;
    readonly to: CreationAttemptState;
  }>([
    {
      from: 'idle',
      state: NO_CREATION,
      event: { kind: 'submitted', attempt: 1, request: roadmap },
      to: { kind: 'sending', attempt: 1, request: roadmap, announced: false },
    },
    {
      from: 'failed',
      state: failed,
      event: { kind: 'submitted', attempt: 2, request: wiki },
      to: { kind: 'sending', attempt: 2, request: wiki, announced: false },
    },
    {
      from: 'sending',
      state: sending,
      event: { kind: 'accepted', attempt: 1 },
      to: { kind: 'waiting', attempt: 1, request: roadmap, announced: false, reach: 'reachable' },
    },
    {
      from: 'sending',
      state: sending,
      event: { kind: 'announce-due', attempt: 1 },
      to: { kind: 'sending', attempt: 1, request: roadmap, announced: true },
    },
    {
      from: 'waiting',
      state: waiting,
      event: { kind: 'announce-due', attempt: 1 },
      to: { kind: 'waiting', attempt: 1, request: roadmap, announced: true, reach: 'reachable' },
    },
    {
      from: 'waiting',
      state: waiting,
      event: { kind: 'reach-changed', attempt: 1, reach: 'unreachable' },
      to: { kind: 'waiting', attempt: 1, request: roadmap, announced: false, reach: 'unreachable' },
    },
    {
      from: 'sending',
      state: sending,
      event: { kind: 'refused', attempt: 1, failure: { ok: false, reason: 'try-again' } },
      to: {
        kind: 'failed',
        attempt: 1,
        request: roadmap,
        failure: { ok: false, reason: 'try-again' },
      },
    },
    {
      from: 'waiting',
      state: waiting,
      event: { kind: 'refused', attempt: 1, failure: { ok: false, reason: 'failed' } },
      to: {
        kind: 'failed',
        attempt: 1,
        request: roadmap,
        failure: { ok: false, reason: 'failed' },
      },
    },
    {
      from: 'waiting',
      state: waiting,
      event: { kind: 'finished', attempt: 1 },
      to: NO_CREATION,
    },
    {
      from: 'sending',
      state: sending,
      event: { kind: 'finished', attempt: 1 },
      to: NO_CREATION,
    },
    {
      from: 'sending',
      state: sending,
      event: { kind: 'abandoned', attempt: 1 },
      to: NO_CREATION,
    },
    {
      from: 'waiting',
      state: waiting,
      event: { kind: 'abandoned', attempt: 1 },
      to: NO_CREATION,
    },
    {
      from: 'failed',
      state: failed,
      event: { kind: 'abandoned', attempt: 1 },
      to: NO_CREATION,
    },
  ])('$from + $event.kind', ({ state, event, to }) => {
    expect(transitionCreationAttempt(state, event)).toEqual(to);
  });

  it.each<{
    readonly name: string;
    readonly state: CreationAttemptState;
    readonly event: CreationAttemptEvent;
  }>([
    {
      name: 'a second submit while sending',
      state: sending,
      event: { kind: 'submitted', attempt: 2, request: wiki },
    },
    {
      name: 'a second submit while waiting',
      state: waiting,
      event: { kind: 'submitted', attempt: 2, request: wiki },
    },
    { name: 'any answer while idle', state: NO_CREATION, event: { kind: 'accepted', attempt: 1 } },
    {
      name: 'an answer for an abandoned creation',
      state: waiting,
      event: { kind: 'finished', attempt: 0 },
    },
    {
      name: 'an abandon of an earlier creation',
      state: waiting,
      event: { kind: 'abandoned', attempt: 0 },
    },
    { name: 'a repeated acceptance', state: waiting, event: { kind: 'accepted', attempt: 1 } },
    {
      name: 'reach while still sending',
      state: sending,
      event: { kind: 'reach-changed', attempt: 1, reach: 'unreachable' },
    },
    {
      name: 'unchanged reach',
      state: waiting,
      event: { kind: 'reach-changed', attempt: 1, reach: 'reachable' },
    },
    {
      name: 'a second announcement',
      state: run(sending, { kind: 'announce-due', attempt: 1 }),
      event: { kind: 'announce-due', attempt: 1 },
    },
    {
      name: 'an announcement after a refusal',
      state: failed,
      event: { kind: 'announce-due', attempt: 1 },
    },
    { name: 'a finish after a refusal', state: failed, event: { kind: 'finished', attempt: 1 } },
    {
      name: 'a second refusal',
      state: failed,
      event: { kind: 'refused', attempt: 1, failure: { ok: false, reason: 'failed' } },
    },
  ])('keeps the same state for $name', ({ state, event }) => {
    expect(transitionCreationAttempt(state, event)).toBe(state);
  });

  it('counts only sending and waiting as a creation in flight', () => {
    expect(
      [NO_CREATION, sending, waiting, failed].map((state) => creationInFlight(state)?.kind ?? null),
    ).toEqual([null, 'sending', 'waiting', null]);
  });
});
