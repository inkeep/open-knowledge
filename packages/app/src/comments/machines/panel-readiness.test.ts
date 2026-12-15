import { describe, expect, test } from 'vitest';
import type { CommentsServed } from '../provider';
import type { CommentsFailure } from '../v1-client';
import type { CommentsLoadStatus } from '../v1-store';
import {
  type CommentsAccess,
  type CommentsDocument,
  type CommentsPanelReadiness,
  type CommentsTabInputs,
  commentsPanelStateLabel,
  deriveCommentsListReadiness,
  deriveCommentsTabReadiness,
} from './panel-readiness';
import type { PrincipalStateKind } from './principal-machine';

const SERVED: CommentsServed[] = ['unknown', 'served', 'not-served'];
const IDENTITY: PrincipalStateKind[] = ['resolving', 'failed', 'retrying', 'known'];
const ACCESS: CommentsAccess[] = [
  'setting-up',
  'pending',
  'no-access',
  'workspace-read-only',
  'granted',
  'unconfirmed',
];
const DOCUMENT: CommentsDocument[] = [
  { kind: 'connecting' },
  { kind: 'synced-without-id' },
  { kind: 'identified', docId: 'doc-1' },
];

function everyInput(): CommentsTabInputs[] {
  const inputs: CommentsTabInputs[] = [];
  for (const served of SERVED)
    for (const cloud of [false, true])
      for (const identity of IDENTITY)
        for (const access of ACCESS)
          for (const document of DOCUMENT)
            inputs.push({ served, cloud, identity, access, document });
  return inputs;
}

const ready: CommentsTabInputs = {
  served: 'served',
  cloud: true,
  identity: 'known',
  access: 'granted',
  document: { kind: 'identified', docId: 'doc-1' },
};

describe('comments tab readiness', () => {
  test.each<[string, Partial<CommentsTabInputs>, ReturnType<typeof deriveCommentsTabReadiness>]>([
    [
      'availability not read yet',
      { served: 'unknown' },
      { kind: 'hidden', why: 'availability-unknown' },
    ],
    ['host serves no comments', { served: 'not-served' }, { kind: 'hidden', why: 'not-served' }],
    [
      'cloud identity still reading',
      { identity: 'resolving' },
      { kind: 'waiting', on: 'identity' },
    ],
    ['cloud identity read failed', { identity: 'failed' }, { kind: 'failed', on: 'identity' }],
    [
      'cloud identity retry in flight keeps the failure',
      { identity: 'retrying' },
      { kind: 'failed', on: 'identity' },
    ],
    [
      'cloud brain still setting up waits for setup, even before the page connects',
      { access: 'setting-up', document: { kind: 'connecting' } },
      { kind: 'waiting', on: 'setup' },
    ],
    ['cloud permission pending', { access: 'pending' }, { kind: 'waiting', on: 'permission' }],
    ['cloud permission refused', { access: 'no-access' }, { kind: 'refused', why: 'no-access' }],
    [
      'cloud workspace read-only',
      { access: 'workspace-read-only' },
      { kind: 'refused', why: 'workspace-read-only' },
    ],
    [
      'cloud permission read failed for another reason proceeds',
      { access: 'unconfirmed' },
      { kind: 'open', docId: 'doc-1' },
    ],
    [
      'document id not arrived yet is a wait',
      { document: { kind: 'connecting' } },
      { kind: 'waiting', on: 'document' },
    ],
    [
      'document synced without an id is a failure',
      { document: { kind: 'synced-without-id' } },
      { kind: 'failed', on: 'document' },
    ],
    [
      'local host ignores identity and permission',
      { cloud: false, identity: 'failed', access: 'no-access' },
      { kind: 'open', docId: 'doc-1' },
    ],
    ['everything ready', {}, { kind: 'open', docId: 'doc-1' }],
  ])('%s', (_name, overrides, expected) => {
    expect(deriveCommentsTabReadiness({ ...ready, ...overrides })).toEqual(expected);
  });

  test('an unserved or unknown host is hidden whatever else is true', () => {
    for (const input of everyInput().filter((candidate) => candidate.served !== 'served'))
      expect(deriveCommentsTabReadiness(input).kind).toBe('hidden');
  });

  test('a cloud identity that is not known decides the panel before permission or document', () => {
    for (const input of everyInput().filter(
      (candidate) =>
        candidate.served === 'served' && candidate.cloud && candidate.identity !== 'known',
    )) {
      const readiness = deriveCommentsTabReadiness(input);
      expect(readiness.kind === 'waiting' || readiness.kind === 'failed').toBe(true);
      expect('on' in readiness && readiness.on).toBe('identity');
    }
  });

  test('a local host decides on the document alone', () => {
    for (const input of everyInput().filter(
      (candidate) => candidate.served === 'served' && !candidate.cloud,
    )) {
      expect(deriveCommentsTabReadiness(input)).toEqual(
        deriveCommentsTabReadiness({
          ...input,
          identity: 'known',
          access: 'granted',
        }),
      );
    }
  });
});

describe('comments list readiness', () => {
  test.each<[boolean, CommentsLoadStatus, CommentsFailure['reason'] | null, string]>([
    [false, 'idle', null, 'waiting:threads'],
    [true, 'loading', null, 'waiting:threads'],
    [true, 'ready', null, 'ready'],
    [true, 'cached', null, 'cached:threads'],
    [false, 'cached', null, 'cached:threads'],
    [false, 'error', 'unreachable', 'failed:threads'],
    [true, 'error', 'unreachable', 'failed:threads'],
    [true, 'error', 'forbidden', 'refused:forbidden'],
    [true, 'ready', 'forbidden', 'refused:forbidden'],
    [false, 'error', 'forbidden', 'failed:threads'],
  ])('cloud=%s status=%s failure=%s is %s', (cloud, status, failure, label) => {
    expect(commentsPanelStateLabel(deriveCommentsListReadiness({ cloud, status, failure }))).toBe(
      label,
    );
  });
});

describe('panel state labels', () => {
  test('each readiness has one bounded label', () => {
    const readiness: CommentsPanelReadiness[] = [
      { kind: 'hidden', why: 'not-served' },
      { kind: 'hidden', why: 'availability-unknown' },
      { kind: 'waiting', on: 'identity' },
      { kind: 'waiting', on: 'setup' },
      { kind: 'waiting', on: 'permission' },
      { kind: 'waiting', on: 'document' },
      { kind: 'waiting', on: 'panel-code' },
      { kind: 'waiting', on: 'threads' },
      { kind: 'refused', why: 'no-access' },
      { kind: 'refused', why: 'workspace-read-only' },
      { kind: 'refused', why: 'forbidden' },
      { kind: 'failed', on: 'identity' },
      { kind: 'failed', on: 'document' },
      { kind: 'failed', on: 'panel-code' },
      { kind: 'failed', on: 'threads' },
      { kind: 'cached', on: 'threads' },
      { kind: 'ready' },
    ];
    expect(readiness.map(commentsPanelStateLabel)).toEqual([
      'hidden:not-served',
      'hidden:availability-unknown',
      'waiting:identity',
      'waiting:setup',
      'waiting:permission',
      'waiting:document',
      'waiting:panel-code',
      'waiting:threads',
      'refused:no-access',
      'refused:workspace-read-only',
      'refused:forbidden',
      'failed:identity',
      'failed:document',
      'failed:panel-code',
      'failed:threads',
      'cached:threads',
      'ready',
    ]);
  });
});
