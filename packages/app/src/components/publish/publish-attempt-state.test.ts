import { describe, expect, test } from 'vitest';
import {
  type AwaitedBuild,
  type EndedWait,
  endedWaitOf,
  IDLE_ATTEMPT,
  type PublishAttempt,
  type PublishAttemptEvent,
  type PublishFailure,
  type PublishRecovery,
  publishRecoveryOf,
  transitionPublishAttempt,
} from './publish-attempt-state';

function build(snapshotId: string): AwaitedBuild {
  return {
    brainId: 'brain-handbook',
    pageId: 'page-roadmap',
    snapshotId,
    mode: 'changes',
    pageTitle: 'Roadmap',
    docName: 'roadmap',
  };
}

const RUNNING = build('s1');
const NEXT = build('s2');
const WARNINGS = [{ code: 'site_link_unavailable', detail: 'Some links are shown as plain text.' }];
const SETTLED_S1: EndedWait = { snapshotId: 's1', outcome: 'settled' };
const UNCONFIRMED_S1: EndedWait = { snapshotId: 's1', outcome: 'unconfirmed' };

const STATES = {
  idle: IDLE_ATTEMPT,
  'idle after s1 settled': { kind: 'idle', ended: SETTLED_S1 },
  'idle after s1 unconfirmed': { kind: 'idle', ended: UNCONFIRMED_S1 },
  preparing: { kind: 'preparing', run: 1 },
  building: { kind: 'building', build: RUNNING },
  live: { kind: 'live', build: RUNNING, warnings: [], at: 5 },
  'failed, retry': {
    kind: 'failed',
    failure: { kind: 'refused', reason: 'publish-in-progress' },
    ended: null,
  },
  'failed, no retry': {
    kind: 'failed',
    failure: { kind: 'build-failed', errorCode: 'render_failed' },
    ended: SETTLED_S1,
  },
  'unconfirmed wait': { kind: 'unconfirmed', cause: 'wait-allowance-spent', ended: UNCONFIRMED_S1 },
  'unconfirmed request': { kind: 'unconfirmed', cause: 'request-unconfirmed', ended: null },
} as const satisfies Record<string, PublishAttempt>;

type StateName = keyof typeof STATES;

const EVENTS = {
  'publish-started': { kind: 'publish-started', run: 2 },
  'publish-accepted': { kind: 'publish-accepted', run: 1, build: NEXT },
  'publish-failed': { kind: 'publish-failed', run: 1, failure: { kind: 'not-sent' } },
  'publish-unconfirmed': { kind: 'publish-unconfirmed', run: 1 },
  'build-adopted s1': { kind: 'build-adopted', build: RUNNING },
  'build-adopted s2': { kind: 'build-adopted', build: NEXT },
  'build-live': { kind: 'build-live', snapshotId: 's1', warnings: WARNINGS, at: 9 },
  'build-failed': { kind: 'build-failed', snapshotId: 's1', errorCode: 'page_refused' },
  'build-unconfirmed': { kind: 'build-unconfirmed', snapshotId: 's1', cause: 'site-unreadable' },
  'tab-shown': { kind: 'tab-shown' },
  'tab-hidden, page live': { kind: 'tab-hidden', pageLive: true },
  'tab-hidden, page not live': { kind: 'tab-hidden', pageLive: false },
  unpublished: { kind: 'unpublished' },
} as const satisfies Record<string, PublishAttemptEvent>;

type EventName = keyof typeof EVENTS;

const SAME = 'same';
const PREPARING_2: PublishAttempt = { kind: 'preparing', run: 2 };
const BUILDING_S1: PublishAttempt = { kind: 'building', build: RUNNING };
const BUILDING_S2: PublishAttempt = { kind: 'building', build: NEXT };
const IDLE_SETTLED_S1: PublishAttempt = { kind: 'idle', ended: SETTLED_S1 };
const IDLE_UNCONFIRMED_S1: PublishAttempt = { kind: 'idle', ended: UNCONFIRMED_S1 };

type Row = Record<EventName, PublishAttempt | typeof SAME>;

function row(changes: Partial<Row>): Row {
  const unchanged: Row = {
    'publish-started': SAME,
    'publish-accepted': SAME,
    'publish-failed': SAME,
    'publish-unconfirmed': SAME,
    'build-adopted s1': SAME,
    'build-adopted s2': SAME,
    'build-live': SAME,
    'build-failed': SAME,
    'build-unconfirmed': SAME,
    'tab-shown': SAME,
    'tab-hidden, page live': SAME,
    'tab-hidden, page not live': SAME,
    unpublished: SAME,
  };
  return { ...unchanged, ...changes };
}

const TABLE: Record<StateName, Row> = {
  idle: row({
    'publish-started': PREPARING_2,
    'build-adopted s1': BUILDING_S1,
    'build-adopted s2': BUILDING_S2,
  }),
  'idle after s1 settled': row({
    'publish-started': PREPARING_2,
    'build-adopted s2': BUILDING_S2,
  }),
  'idle after s1 unconfirmed': row({
    'publish-started': PREPARING_2,
    'build-adopted s2': BUILDING_S2,
    'tab-shown': IDLE_ATTEMPT,
  }),
  preparing: row({
    'publish-accepted': BUILDING_S2,
    'publish-failed': { kind: 'failed', failure: { kind: 'not-sent' }, ended: null },
    'publish-unconfirmed': { kind: 'unconfirmed', cause: 'request-unconfirmed', ended: null },
  }),
  building: row({
    'build-live': { kind: 'live', build: RUNNING, warnings: WARNINGS, at: 9 },
    'build-failed': {
      kind: 'failed',
      failure: { kind: 'build-failed', errorCode: 'page_refused' },
      ended: SETTLED_S1,
    },
    'build-unconfirmed': { kind: 'unconfirmed', cause: 'site-unreadable', ended: UNCONFIRMED_S1 },
  }),
  live: row({
    'publish-started': PREPARING_2,
    'build-adopted s2': BUILDING_S2,
    'tab-hidden, page live': IDLE_SETTLED_S1,
    'tab-hidden, page not live': IDLE_SETTLED_S1,
    unpublished: IDLE_SETTLED_S1,
  }),
  'failed, retry': row({
    'publish-started': PREPARING_2,
    'tab-hidden, page not live': IDLE_ATTEMPT,
    unpublished: IDLE_ATTEMPT,
  }),
  'failed, no retry': row({
    'publish-started': PREPARING_2,
    'tab-hidden, page live': IDLE_SETTLED_S1,
    'tab-hidden, page not live': IDLE_SETTLED_S1,
    unpublished: IDLE_SETTLED_S1,
  }),
  'unconfirmed wait': row({
    'publish-started': PREPARING_2,
    'build-adopted s2': BUILDING_S2,
    'tab-shown': { kind: 'unconfirmed', cause: 'wait-allowance-spent', ended: null },
    'tab-hidden, page not live': IDLE_UNCONFIRMED_S1,
    unpublished: IDLE_UNCONFIRMED_S1,
  }),
  'unconfirmed request': row({
    'publish-started': PREPARING_2,
    'build-adopted s1': BUILDING_S1,
    'build-adopted s2': BUILDING_S2,
    'tab-hidden, page not live': IDLE_ATTEMPT,
    unpublished: IDLE_ATTEMPT,
  }),
};

const STATE_NAMES = Object.keys(STATES) as StateName[];
const EVENT_NAMES = Object.keys(EVENTS) as EventName[];
const CELLS = STATE_NAMES.flatMap((state) =>
  EVENT_NAMES.map((event) => ({ state, event, expected: TABLE[state][event] })),
);

function run(from: PublishAttempt, ...events: PublishAttemptEvent[]): PublishAttempt {
  return events.reduce(transitionPublishAttempt, from);
}

describe('the publish attempt of one page', () => {
  test.each(CELLS)('$state on $event', ({ state, event, expected }) => {
    const from = STATES[state];
    const to = transitionPublishAttempt(from, EVENTS[event]);
    if (expected === SAME) expect(to).toBe(from);
    else expect(to).toEqual(expected);
  });

  test('a build that expired without its site reconciled ends unconfirmed, and is never adopted again', () => {
    const ended = run(STATES.building, {
      kind: 'build-failed',
      snapshotId: 's1',
      errorCode: 'expiry_unreconciled',
    });
    expect(ended).toEqual({ kind: 'unconfirmed', cause: 'expiry-unreconciled', ended: SETTLED_S1 });
    const shownAgain = run(ended, { kind: 'tab-hidden', pageLive: false }, { kind: 'tab-shown' });
    expect(run(shownAgain, EVENTS['build-adopted s1'])).toBe(shownAgain);
  });

  test('a build whose wait ended unconfirmed is adopted again once the tab shows again, also after the tab was hidden', () => {
    const ended = run(STATES.building, EVENTS['build-unconfirmed']);
    const hidden = run(ended, { kind: 'tab-hidden', pageLive: false });
    expect(run(hidden, EVENTS['build-adopted s1'])).toBe(hidden);
    expect(run(hidden, { kind: 'tab-shown' }, EVENTS['build-adopted s1'])).toEqual(BUILDING_S1);
  });

  test('a page that just went live adopts a later build of it, but not the one that went live', () => {
    const live = run(STATES.building, EVENTS['build-live']);
    expect(run(live, EVENTS['build-adopted s1'])).toBe(live);
    expect(run(live, EVENTS['build-adopted s2'])).toEqual(BUILDING_S2);
  });

  test('answers for an earlier run or another build change nothing', () => {
    const preparing = STATES.preparing;
    expect(
      transitionPublishAttempt(preparing, { kind: 'publish-accepted', run: 2, build: NEXT }),
    ).toBe(preparing);
    expect(transitionPublishAttempt(preparing, { kind: 'publish-unconfirmed', run: 0 })).toBe(
      preparing,
    );
    const building = STATES.building;
    expect(
      transitionPublishAttempt(building, {
        kind: 'build-live',
        snapshotId: 's2',
        warnings: [],
        at: 1,
      }),
    ).toBe(building);
  });

  test.each([
    [STATES.idle, null],
    [STATES['idle after s1 unconfirmed'], UNCONFIRMED_S1],
    [STATES.preparing, null],
    [STATES.building, null],
    [STATES.live, SETTLED_S1],
    [STATES['failed, no retry'], SETTLED_S1],
    [STATES['unconfirmed request'], null],
  ] as const)('%o has ended wait %o', (attempt, ended) => {
    expect(endedWaitOf(attempt)).toEqual(ended);
  });
});

describe('how a failed publish recovers', () => {
  test.each<[PublishFailure, PublishRecovery]>([
    [{ kind: 'refused', reason: 'forbidden' }, 'retry'],
    [{ kind: 'not-sent' }, 'retry'],
    [{ kind: 'app-outdated' }, 'reload'],
    [{ kind: 'build-failed', errorCode: 'page_refused' }, 'retry'],
    [{ kind: 'build-failed', errorCode: null }, 'retry'],
    [{ kind: 'build-failed', errorCode: 'publish_unavailable' }, 'none'],
    [{ kind: 'build-failed', errorCode: 'render_failed' }, 'none'],
  ])('%o recovers by %s', (failure, recovery) => {
    expect(publishRecoveryOf(failure)).toBe(recovery);
  });
});
