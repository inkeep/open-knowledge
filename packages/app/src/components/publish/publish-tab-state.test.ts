import { describe, expect, test } from 'vitest';
import type { PublishAttempt } from './publish-attempt-state';
import { type LiveEdits, type PublishTabActions, publishTabActionsOf } from './publish-tab-state';

const BUILD = {
  brainId: 'brain-handbook',
  pageId: 'page-roadmap',
  snapshotId: 's1',
  url: 'https://handbook-calm-river.openknowledge.page/page-roadmap',
  mode: 'page',
  pageTitle: 'Roadmap',
  documentPath: 'roadmap',
} as const;

const ATTEMPTS = {
  idle: { kind: 'idle', ended: null },
  preparing: { kind: 'preparing', run: 1 },
  building: { kind: 'building', build: BUILD },
  live: { kind: 'live', build: BUILD, warnings: [], at: 1 },
  'failed, retry': { kind: 'failed', failure: { kind: 'not-sent' }, ended: null },
  'failed, reload': { kind: 'failed', failure: { kind: 'app-outdated' }, ended: null },
  'failed, no retry': {
    kind: 'failed',
    failure: { kind: 'build-failed', errorCode: 'publish_unavailable' },
    ended: { snapshotId: 's1', outcome: 'settled' },
  },
  unconfirmed: { kind: 'unconfirmed', cause: 'request-unconfirmed', ended: null },
} as const satisfies Record<string, PublishAttempt>;

const NONE = { kind: 'none' } as const;

describe('the Publish tab actions on a page that is not live', () => {
  test.each<[keyof typeof ATTEMPTS, PublishTabActions['primary']]>([
    ['idle', { kind: 'publish', mode: 'page' }],
    ['preparing', { kind: 'publishing', mode: 'page' }],
    ['building', { kind: 'publishing', mode: 'page' }],
    ['live', { kind: 'publish', mode: 'page' }],
    ['failed, retry', { kind: 'retry', mode: 'page' }],
    ['failed, reload', { kind: 'reload', mode: 'page' }],
    ['failed, no retry', NONE],
    ['unconfirmed', { kind: 'publish', mode: 'page' }],
  ])('%s offers %o and no Unpublish', (attempt, primary) => {
    expect(
      publishTabActionsOf({ attempt: ATTEMPTS[attempt], liveView: false, edits: 'unknown' }),
    ).toEqual({ primary, unpublish: 'none' });
  });
});

describe('the Publish tab actions on a live page', () => {
  test.each<[LiveEdits, PublishTabActions['primary']]>([
    ['unknown', { kind: 'publish', mode: 'changes' }],
    ['edited', { kind: 'publish', mode: 'changes' }],
    ['pending', NONE],
    ['current', NONE],
  ])('with %s edits, an idle page offers %o', (edits, primary) => {
    expect(publishTabActionsOf({ attempt: ATTEMPTS.idle, liveView: true, edits })).toEqual({
      primary,
      unpublish: 'available',
    });
  });

  test.each<[keyof typeof ATTEMPTS, PublishTabActions]>([
    ['building', { primary: { kind: 'publishing', mode: 'changes' }, unpublish: 'blocked' }],
    ['preparing', { primary: { kind: 'publishing', mode: 'changes' }, unpublish: 'blocked' }],
    ['failed, retry', { primary: { kind: 'retry', mode: 'changes' }, unpublish: 'available' }],
    ['failed, no retry', { primary: NONE, unpublish: 'available' }],
    ['unconfirmed', { primary: NONE, unpublish: 'available' }],
    ['live', { primary: NONE, unpublish: 'available' }],
  ])('with current edits, %s offers %o', (attempt, actions) => {
    expect(
      publishTabActionsOf({ attempt: ATTEMPTS[attempt], liveView: true, edits: 'current' }),
    ).toEqual(actions);
  });
});
