import { describe, expect, test } from 'vitest';
import {
  type ArrivalEvent,
  type ArrivalFocus,
  type ArrivalLatch,
  arrivalExpected,
  NO_ARRIVAL,
  takeArrival,
  transitionArrival,
} from './arrival-state';

const latch = (fields: Partial<ArrivalLatch>): ArrivalLatch => ({ ...NO_ARRIVAL, ...fields });

describe('transitionArrival', () => {
  const rows: readonly [string, ArrivalLatch, ArrivalEvent, ArrivalLatch][] = [
    [
      'a heading request names its page',
      NO_ARRIVAL,
      { kind: 'heading-requested', path: '/acme/roadmap' },
      latch({ headingRequestedFor: '/acme/roadmap' }),
    ],
    [
      'a heading request for the page already announced lets it announce again',
      latch({ announced: '/acme/roadmap' }),
      { kind: 'heading-requested', path: '/acme/roadmap' },
      latch({ headingRequestedFor: '/acme/roadmap', announced: null }),
    ],
    [
      'a heading request for another page keeps the announcement',
      latch({ announced: '/acme' }),
      { kind: 'heading-requested', path: '/acme/roadmap' },
      latch({ headingRequestedFor: '/acme/roadmap', announced: '/acme' }),
    ],
    [
      'a key or pointer press drops the request and keeps focus on the current page',
      latch({ headingRequestedFor: '/acme/roadmap', movedBySwitch: true }),
      { kind: 'current-focus-kept', path: '/acme' },
      latch({ focusKeptOn: '/acme', movedBySwitch: true }),
    ],
    [
      'a switch keeps focus on its destination',
      latch({ headingRequestedFor: '/acme/roadmap' }),
      { kind: 'focus-kept-on', path: '/acme/roadmap' },
      latch({ headingRequestedFor: '/acme/roadmap', focusKeptOn: '/acme/roadmap' }),
    ],
    [
      'a heading switch clears kept focus',
      latch({ focusKeptOn: '/acme' }),
      { kind: 'focus-kept-on', path: null },
      NO_ARRIVAL,
    ],
    [
      'a scope move marks the next heading as arrived and forgets the announcement',
      latch({ announced: '/acme/roadmap', focusKeptOn: '/acme' }),
      { kind: 'scope-moved' },
      latch({ movedBySwitch: true, focusKeptOn: '/acme' }),
    ],
    [
      'a workspace change marks the next heading as arrived',
      latch({ announced: '/acme' }),
      { kind: 'workspace-shown-changed' },
      latch({ movedBySwitch: true, announced: '/acme' }),
    ],
    [
      'leaving for a page the server picks drops every intent for a known page',
      latch({ headingRequestedFor: '/acme', focusKeptOn: '/acme', announced: '/acme' }),
      { kind: 'leaving-for-unknown-page', through: '/~/workspaces/ws_northwind?arrival=invited' },
      latch({
        movedBySwitch: true,
        passingThrough: '/~/workspaces/ws_northwind?arrival=invited',
        announced: '/acme',
      }),
    ],
    [
      'an announcement records its page',
      NO_ARRIVAL,
      { kind: 'announced', path: '/acme' },
      latch({ announced: '/acme' }),
    ],
    [
      'reset forgets everything',
      latch({
        headingRequestedFor: '/a',
        focusKeptOn: '/b',
        movedBySwitch: true,
        passingThrough: '/d',
        announced: '/c',
      }),
      { kind: 'reset' },
      NO_ARRIVAL,
    ],
  ];
  test.each(rows)('%s', (_name, from, event, next) => {
    expect(transitionArrival(from, event)).toEqual(next);
  });
});

describe('takeArrival', () => {
  const rows: readonly [string, ArrivalLatch, string | null, ArrivalFocus, ArrivalLatch][] = [
    [
      'nothing asked for and no switch keeps focus where it is',
      NO_ARRIVAL,
      '/acme',
      'unmoved',
      NO_ARRIVAL,
    ],
    [
      'the requested heading takes focus and clears the switch',
      latch({ headingRequestedFor: '/acme', movedBySwitch: true, focusKeptOn: '/acme' }),
      '/acme',
      'heading',
      NO_ARRIVAL,
    ],
    [
      'another heading drops the request without a switch',
      latch({ headingRequestedFor: '/acme/roadmap', focusKeptOn: '/acme' }),
      '/acme',
      'unmoved',
      latch({ focusKeptOn: '/acme' }),
    ],
    [
      'after a switch the arriving heading takes focus',
      latch({ movedBySwitch: true }),
      '/acme/roadmap',
      'heading',
      NO_ARRIVAL,
    ],
    [
      'after a switch the page whose focus was kept keeps it',
      latch({ movedBySwitch: true, focusKeptOn: '/acme/roadmap' }),
      '/acme/roadmap',
      'kept',
      NO_ARRIVAL,
    ],
    [
      'after a switch a heading with no page takes focus',
      latch({ movedBySwitch: true, focusKeptOn: '/acme' }),
      null,
      'heading',
      NO_ARRIVAL,
    ],
    [
      'the page passed through on the way takes focus and leaves the arrival for the page after it',
      latch({ movedBySwitch: true, passingThrough: '/~/workspaces/ws_northwind?arrival=invited' }),
      '/~/workspaces/ws_northwind?arrival=invited',
      'heading',
      latch({ movedBySwitch: true, passingThrough: '/~/workspaces/ws_northwind?arrival=invited' }),
    ],
    [
      'the page after the one passed through takes focus and ends the arrival',
      latch({ movedBySwitch: true, passingThrough: '/~/workspaces/ws_northwind?arrival=invited' }),
      '/northwind',
      'heading',
      NO_ARRIVAL,
    ],
    [
      'a requested heading ends an arrival that was passing through',
      latch({ headingRequestedFor: '/acme', movedBySwitch: true, passingThrough: '/w' }),
      '/acme',
      'heading',
      NO_ARRIVAL,
    ],
    [
      'the announcement survives taking focus',
      latch({ movedBySwitch: true, announced: '/acme' }),
      '/acme',
      'heading',
      latch({ announced: '/acme' }),
    ],
  ];
  test.each(rows)('%s', (_name, from, path, focus, next) => {
    expect(takeArrival(from, path)).toEqual({ focus, latch: next });
  });
});

describe('arrivalExpected', () => {
  const rows: readonly [ArrivalLatch, string, boolean][] = [
    [NO_ARRIVAL, '/acme', false],
    [latch({ movedBySwitch: true }), '/acme', true],
    [latch({ headingRequestedFor: '/acme' }), '/acme', true],
    [latch({ headingRequestedFor: '/acme/roadmap' }), '/acme', false],
  ];
  test.each(rows)('%o expects an arrival at %s: %s', (from, path, expected) => {
    expect(arrivalExpected(from, path)).toBe(expected);
  });
});
