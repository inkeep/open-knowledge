import { expect, test } from 'vitest';
import type { CloudFolderState, CloudFolderStuckDoc } from '../../desktop-bridge.ts';
import { classifyFolderState } from './folder-sync.ts';

function state(overrides: Partial<CloudFolderState>): CloudFolderState {
  return {
    projectUrl: 'https://cloud.example/brains/b1',
    folder: '/notes',
    phase: 'up-to-date',
    pauseReason: null,
    safety: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1,
    ...overrides,
  };
}

function stuck(reason: CloudFolderStuckDoc['reason']): CloudFolderStuckDoc {
  return {
    incidentId: 'i1',
    documentPath: 'a',
    relPath: 'a.md',
    reason,
    owner: 'user',
    shape: null,
    detail: null,
    attempts: 1,
    since: 1,
    nextRetryAt: null,
  };
}

function held(kind: string): CloudFolderState['safety'] {
  return {
    bindingId: 'bnd',
    generation: 1,
    phase: 'paused',
    holds: [{ kind, since: 1, detail: {} }],
    rescanRequired: false,
  };
}

test('a folder is settled only when it is up to date with nothing pending', () => {
  expect(classifyFolderState(state({}))).toEqual({ kind: 'settled' });
  expect(classifyFolderState(state({ pending: 1 }))).toEqual({ kind: 'progressing' });
});

test('a folder whose local changes are still settling is not settled yet', () => {
  const safety = (phase: NonNullable<CloudFolderState['safety']>['phase']) => ({
    bindingId: 'bnd',
    generation: 1,
    phase,
    holds: [],
    rescanRequired: false,
  });
  expect(classifyFolderState(state({ safety: safety('ready') }))).toEqual({ kind: 'settled' });
  for (const phase of ['checking', 'settling', 'applying'] as const)
    expect(classifyFolderState(state({ safety: safety(phase) }))).toEqual({
      kind: 'progressing',
    });
});

test.for(['starting', 'downloading', 'syncing', 'repairing'] as const)(
  'a folder that is %s is still progressing',
  (phase) => {
    expect(classifyFolderState(state({ phase }))).toEqual({ kind: 'progressing' });
  },
);

test.for([
  ['signed-out', 'auth-expired', false],
  ['auth', 'auth-expired', true],
  ['locked', 'locked', true],
  ['folder-missing', 'folder-missing', false],
  ['disk-full', 'disk-full', false],
  ['crashed', 'error', true],
  ['cap', 'error', false],
  ['host-too-old', 'error', false],
  ['sync-state-outdated', 'needs-attention', false],
  ['sync-state-damaged', 'needs-attention', false],
] as const)('a folder paused for %s is blocked with %s', ([pauseReason, code, retryable]) => {
  expect(classifyFolderState(state({ phase: 'paused', pauseReason }))).toEqual({
    kind: 'blocked',
    code,
    retryable,
  });
});

test('a held folder names the safety hold that stops it', () => {
  expect(
    classifyFolderState(state({ phase: 'paused', safety: held('bulk-review-required') })),
  ).toEqual({ kind: 'blocked', code: 'review-pending', retryable: false });
  expect(
    classifyFolderState(state({ phase: 'paused', safety: held('branch-selection-required') })),
  ).toEqual({ kind: 'blocked', code: 'git-branches-required', retryable: false });
  expect(classifyFolderState(state({ phase: 'paused', safety: held('root-missing') }))).toEqual({
    kind: 'blocked',
    code: 'needs-attention',
    retryable: false,
  });
});

test('a folder that needs attention reports a conflict when a page conflicts', () => {
  expect(
    classifyFolderState(state({ phase: 'needs-attention', stuck: [stuck('conflict')] })),
  ).toEqual({ kind: 'blocked', code: 'conflict', retryable: false });
  expect(
    classifyFolderState(state({ phase: 'needs-attention', stuck: [stuck('page-too-large')] })),
  ).toEqual({ kind: 'blocked', code: 'needs-attention', retryable: false });
});

test('offline waits and an error stops', () => {
  expect(classifyFolderState(state({ phase: 'offline' }))).toEqual({
    kind: 'blocked',
    code: 'offline',
    retryable: true,
  });
  expect(classifyFolderState(state({ phase: 'error' }))).toEqual({
    kind: 'blocked',
    code: 'error',
    retryable: false,
  });
});
