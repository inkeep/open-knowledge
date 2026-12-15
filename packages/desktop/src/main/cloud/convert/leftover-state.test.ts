import { describe, expect, test } from 'vitest';
import {
  type ConvertDestinationRequest,
  type ConvertLeftover,
  claimConvertLeftover,
  NO_LEFTOVER,
} from './leftover-state.ts';

const WANTED: ConvertDestinationRequest = {
  userId: 'owner-1',
  localBrainId: 'local-1',
  audience: 'restricted',
  projectPath: '/work/notes',
  origin: 'https://cloud.example',
  workspaceId: 'ws-1',
  name: 'Team notes',
  description: 'Bird counts from the north ridge',
  alias: 'team-notes',
};

const REUSABLE: ConvertLeftover<'account'> = {
  kind: 'reusable',
  request: WANTED,
  projectId: 'brain-1',
  projectUrl: 'https://cloud.example/brains/brain-1',
  attemptId: 'attempt-1',
  account: 'account',
};

const UNCONFIRMED: ConvertLeftover<'account'> = {
  kind: 'unconfirmed-create',
  request: WANTED,
  projectId: 'brain-2',
  attemptId: 'attempt-3',
  idempotencyKey: 'attempt-2',
};

const CHANGES = {
  'another account': { userId: 'owner-2' },
  'another folder': { projectPath: '/work/other' },
  'another server': { origin: 'https://elsewhere.example' },
  'another workspace': { workspaceId: 'ws-2' },
  'another address': { alias: 'other-notes' },
  'another name': { name: 'Renamed notes' },
  'another description': { description: '' },
} satisfies Record<string, Partial<ConvertDestinationRequest>>;

type Change = keyof typeof CHANGES;

describe('claiming what an earlier attempt left in the cloud', () => {
  test('nothing left means a fresh create', () => {
    expect(claimConvertLeftover(NO_LEFTOVER, WANTED)).toEqual({ kind: 'nothing' });
  });

  test('the same destination reuses the closed brain or resumes the unconfirmed create', () => {
    expect(claimConvertLeftover(REUSABLE, WANTED)).toEqual({
      kind: 'reuse',
      projectId: 'brain-1',
      projectUrl: 'https://cloud.example/brains/brain-1',
    });
    expect(claimConvertLeftover(UNCONFIRMED, WANTED)).toEqual({
      kind: 'resume-create',
      projectId: 'brain-2',
      idempotencyKey: 'attempt-2',
    });
  });

  const REUSABLE_AFTER: Record<Change, string> = {
    'another account': 'nothing',
    'another folder': 'remove',
    'another server': 'nothing',
    'another workspace': 'remove',
    'another address': 'remove',
    'another name': 'reuse',
    'another description': 'reuse',
  };

  const UNCONFIRMED_AFTER: Record<Change, string> = {
    'another account': 'nothing',
    'another folder': 'remove',
    'another server': 'nothing',
    'another workspace': 'remove',
    'another address': 'remove',
    'another name': 'remove',
    'another description': 'remove',
  };

  test.each(Object.keys(CHANGES) as Change[])(
    'a request for %s removes a leftover on the same server, forgets one on another, and renames a closed brain',
    (change) => {
      const wanted = { ...WANTED, ...CHANGES[change] };
      expect(claimConvertLeftover(REUSABLE, wanted).kind).toBe(REUSABLE_AFTER[change]);
      expect(claimConvertLeftover(UNCONFIRMED, wanted).kind).toBe(UNCONFIRMED_AFTER[change]);
    },
  );

  test('a removal names the brain and the attempt that made it, and the account only a closed brain kept', () => {
    const elsewhere = { ...WANTED, alias: 'other-notes' };
    expect(claimConvertLeftover(REUSABLE, elsewhere)).toEqual({
      kind: 'remove',
      projectId: 'brain-1',
      attemptId: 'attempt-1',
      account: 'account',
      keepReady: false,
    });
    expect(claimConvertLeftover(UNCONFIRMED, elsewhere)).toEqual({
      kind: 'remove',
      projectId: 'brain-2',
      attemptId: 'attempt-3',
      account: null,
      keepReady: true,
    });
  });
});
