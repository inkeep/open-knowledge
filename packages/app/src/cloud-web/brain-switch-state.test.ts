import { describe, expect, test } from 'vitest';
import {
  type Arrival,
  announceArrival,
  type BrainSwitchEvent,
  type BrainSwitchFailure,
  type BrainSwitchState,
  type BrainSwitchStatus,
  type BrainSwitchTarget,
  IDLE_BRAIN_SWITCH,
  transitionBrainSwitch,
  type UploadsPrompt,
} from './brain-switch-state';

const ROADMAP: BrainSwitchTarget = {
  workspace: 'acme',
  brain: 'roadmap',
  name: 'Roadmap',
  refreshBrains: () => undefined,
  focus: 'heading',
};

const shownOnHome: BrainSwitchFailure = {
  target: ROADMAP,
  reason: 'refused',
  shownOn: '/acme',
  leftFrom: '/globex/plans',
};
const shownEverywhere: BrainSwitchFailure = { ...shownOnHome, shownOn: null };

const saying = (status: BrainSwitchStatus, attempt: number | null = null) =>
  ({ kind: 'saying', status, attempt }) as const;
const opening = (brainPath: string, name = 'Roadmap'): BrainSwitchStatus => ({
  kind: 'opening',
  brainPath,
  name,
});
const withState = (fields: Partial<BrainSwitchState>): BrainSwitchState => ({
  ...IDLE_BRAIN_SWITCH,
  ...fields,
});
const PROMPT: UploadsPrompt = { name: 'Roadmap', leaving: 'Notes', answer: () => undefined };

describe('transitionBrainSwitch', () => {
  const rows: readonly [string, BrainSwitchState, BrainSwitchEvent, BrainSwitchState][] = [
    [
      'a new attempt releases the markers older attempts hold',
      withState({
        pending: { brainPath: '/acme/roadmap', attempt: 1 },
        pendingWorkspace: { workspace: 'acme', attempt: 1 },
        announcement: saying(opening('/acme/roadmap'), 1),
      }),
      { kind: 'attempt-began', attempt: 2 },
      IDLE_BRAIN_SWITCH,
    ],
    [
      'a new attempt keeps an announcement no attempt owns',
      withState({ announcement: saying(opening('/acme/roadmap')) }),
      { kind: 'attempt-began', attempt: 2 },
      withState({ announcement: saying(opening('/acme/roadmap')) }),
    ],
    [
      'a new attempt keeps the markers it already holds',
      withState({ pending: { brainPath: '/acme/roadmap', attempt: 2 } }),
      { kind: 'attempt-began', attempt: 2 },
      withState({ pending: { brainPath: '/acme/roadmap', attempt: 2 } }),
    ],
    [
      'clearing the failure forgets it',
      withState({ failure: { kind: 'failed', failure: shownEverywhere, page: 'shown' } }),
      { kind: 'failure-cleared' },
      IDLE_BRAIN_SWITCH,
    ],
    [
      'a workspace switch marks the workspace and says it is opening its Home',
      withState({ failure: { kind: 'failed', failure: shownEverywhere, page: 'shown' } }),
      {
        kind: 'workspace-switch-began',
        attempt: 3,
        workspace: 'globex',
        homePath: '/globex',
        name: 'Globex',
      },
      withState({
        pendingWorkspace: { workspace: 'globex', attempt: 3 },
        announcement: saying(opening('/globex', 'Globex'), 3),
      }),
    ],
    [
      'a Brain that starts opening is pending and announced',
      IDLE_BRAIN_SWITCH,
      { kind: 'project-opening', attempt: 4, brainPath: '/acme/roadmap', name: 'Roadmap' },
      withState({
        pending: { brainPath: '/acme/roadmap', attempt: 4 },
        announcement: saying(opening('/acme/roadmap'), 4),
      }),
    ],
    [
      'a failure shown on a Home waits for that page',
      withState({
        pending: { brainPath: '/acme/roadmap', attempt: 4 },
        announcement: saying(opening('/acme/roadmap'), 4),
      }),
      {
        kind: 'switch-failed',
        failure: shownOnHome,
      },
      withState({ failure: { kind: 'failed', failure: shownOnHome, page: 'arriving' } }),
    ],
    [
      'a failure shown everywhere is shown at once',
      IDLE_BRAIN_SWITCH,
      {
        kind: 'switch-failed',
        failure: shownEverywhere,
      },
      withState({ failure: { kind: 'failed', failure: shownEverywhere, page: 'shown' } }),
    ],
    [
      'a settled attempt releases its markers and its announcement',
      withState({
        pending: { brainPath: '/acme/roadmap', attempt: 4 },
        pendingWorkspace: { workspace: 'acme', attempt: 4 },
        announcement: saying(opening('/acme/roadmap'), 4),
      }),
      { kind: 'markers-released', attempt: 4, keepStatus: false },
      IDLE_BRAIN_SWITCH,
    ],
    [
      'a settled attempt that navigated keeps its announcement for the arrival',
      withState({
        pending: { brainPath: '/acme/roadmap', attempt: 4 },
        announcement: saying(opening('/acme/roadmap'), 4),
      }),
      { kind: 'markers-released', attempt: 4, keepStatus: true },
      withState({ announcement: saying(opening('/acme/roadmap'), 4) }),
    ],
    [
      'a settled attempt leaves a newer attempt alone',
      withState({
        pending: { brainPath: '/acme/roadmap', attempt: 5 },
        announcement: saying(opening('/acme/roadmap'), 5),
      }),
      { kind: 'markers-released', attempt: 4, keepStatus: false },
      withState({
        pending: { brainPath: '/acme/roadmap', attempt: 5 },
        announcement: saying(opening('/acme/roadmap'), 5),
      }),
    ],
    [
      'asking about uploads holds the prompt',
      IDLE_BRAIN_SWITCH,
      { kind: 'uploads-asked', prompt: PROMPT },
      withState({ uploadsPrompt: PROMPT }),
    ],
    [
      'an answer closes the prompt',
      withState({ uploadsPrompt: PROMPT }),
      { kind: 'uploads-answered' },
      IDLE_BRAIN_SWITCH,
    ],
    [
      'a Brain opened from the list says it is opening',
      IDLE_BRAIN_SWITCH,
      { kind: 'opening-noted', brainPath: '/acme/roadmap', name: 'Roadmap', openBrain: null },
      withState({ announcement: saying(opening('/acme/roadmap')) }),
    ],
    [
      'the Brain already open is not announced as opening',
      IDLE_BRAIN_SWITCH,
      {
        kind: 'opening-noted',
        brainPath: '/acme/roadmap',
        name: 'Roadmap',
        openBrain: '/acme/roadmap',
      },
      IDLE_BRAIN_SWITCH,
    ],
    [
      'a Brain already announced as opening keeps its attempt',
      withState({ announcement: saying(opening('/acme/roadmap'), 4) }),
      { kind: 'opening-noted', brainPath: '/acme/roadmap', name: 'Roadmap', openBrain: null },
      withState({ announcement: saying(opening('/acme/roadmap'), 4) }),
    ],
    [
      'a scope move to the pending Brain clears it and a failure shown everywhere',
      withState({
        failure: { kind: 'failed', failure: shownEverywhere, page: 'shown' },
        pending: { brainPath: '/acme/roadmap', attempt: 4 },
      }),
      { kind: 'scope-moved', shown: '/acme/roadmap' },
      IDLE_BRAIN_SWITCH,
    ],
    [
      'a scope move elsewhere keeps the pending Brain and a failure shown on its Home',
      withState({
        failure: { kind: 'failed', failure: shownOnHome, page: 'arriving' },
        pending: { brainPath: '/acme/roadmap', attempt: 4 },
      }),
      { kind: 'scope-moved', shown: null },
      withState({
        failure: { kind: 'failed', failure: shownOnHome, page: 'arriving' },
        pending: { brainPath: '/acme/roadmap', attempt: 4 },
      }),
    ],
    [
      'a scope move into the failed Brain clears its failure',
      withState({ failure: { kind: 'failed', failure: shownOnHome, page: 'shown' } }),
      { kind: 'scope-moved', shown: '/acme/roadmap' },
      IDLE_BRAIN_SWITCH,
    ],
    [
      'dismissing a failure forgets it and keeps an unrelated announcement',
      withState({
        failure: { kind: 'failed', failure: shownEverywhere, page: 'shown' },
        announcement: saying(opening('/acme/notes')),
      }),
      { kind: 'failure-dismissed' },
      withState({ announcement: saying(opening('/acme/notes')) }),
    ],
    [
      'a failure waiting for its Home is shown once that page resolves',
      withState({ failure: { kind: 'failed', failure: shownOnHome, page: 'arriving' } }),
      { kind: 'page-resolved', pathname: '/acme/' },
      withState({ failure: { kind: 'failed', failure: shownOnHome, page: 'shown' } }),
    ],
    [
      'a failure waiting for its Home ignores the page it leaves',
      withState({ failure: { kind: 'failed', failure: shownOnHome, page: 'arriving' } }),
      { kind: 'page-resolved', pathname: '/globex/plans/' },
      withState({ failure: { kind: 'failed', failure: shownOnHome, page: 'arriving' } }),
    ],
    [
      'a failure that never reached its Home is cleared when some other page resolves',
      withState({ failure: { kind: 'failed', failure: shownOnHome, page: 'arriving' } }),
      { kind: 'page-resolved', pathname: '/~/account' },
      IDLE_BRAIN_SWITCH,
    ],
    [
      'a failure shown on its Home stays while that page does',
      withState({ failure: { kind: 'failed', failure: shownOnHome, page: 'shown' } }),
      { kind: 'page-resolved', pathname: '/acme' },
      withState({ failure: { kind: 'failed', failure: shownOnHome, page: 'shown' } }),
    ],
    [
      'a failure shown on its Home is cleared once its page is left',
      withState({ failure: { kind: 'failed', failure: shownOnHome, page: 'shown' } }),
      { kind: 'page-resolved', pathname: '/~/account' },
      IDLE_BRAIN_SWITCH,
    ],
    [
      'a failure shown everywhere ignores page changes',
      withState({ failure: { kind: 'failed', failure: shownEverywhere, page: 'shown' } }),
      { kind: 'page-resolved', pathname: '/~/account' },
      withState({ failure: { kind: 'failed', failure: shownEverywhere, page: 'shown' } }),
    ],
    [
      'reset forgets everything',
      withState({
        failure: { kind: 'failed', failure: shownEverywhere, page: 'shown' },
        pending: { brainPath: '/acme/roadmap', attempt: 4 },
        pendingWorkspace: { workspace: 'acme', attempt: 4 },
        announcement: saying(opening('/acme/roadmap'), 4),
        uploadsPrompt: PROMPT,
      }),
      { kind: 'reset' },
      IDLE_BRAIN_SWITCH,
    ],
  ];
  test.each(rows)('%s', (_name, from, event, next) => {
    expect(transitionBrainSwitch(from, event)).toEqual(next);
  });

  test('a page change that leaves the failure as it was keeps the same state', () => {
    const waiting = withState({
      failure: { kind: 'failed', failure: shownOnHome, page: 'arriving' },
    });
    expect(
      transitionBrainSwitch(waiting, { kind: 'page-resolved', pathname: '/globex/plans' }),
    ).toBe(waiting);
  });
});

describe('announceArrival', () => {
  const BRAIN: Arrival = { kind: 'project', name: 'Roadmap' };
  const PAGE: Arrival = { kind: 'page' };
  const UNOPENED: Arrival = { kind: 'unopened' };
  const rows: readonly [
    string,
    BrainSwitchState,
    { readonly arrivalPath: string; readonly arrival: Arrival; readonly expected: boolean },
    BrainSwitchState,
    boolean,
  ][] = [
    [
      'a page with nothing to say is still marked announced',
      IDLE_BRAIN_SWITCH,
      { arrivalPath: '/acme', arrival: PAGE, expected: false },
      IDLE_BRAIN_SWITCH,
      true,
    ],
    [
      'a page arriving while another Brain opens keeps the opening announcement',
      withState({
        pending: { brainPath: '/acme/roadmap', attempt: 4 },
        announcement: saying(opening('/acme/roadmap'), 4),
      }),
      { arrivalPath: '/acme', arrival: PAGE, expected: false },
      withState({
        pending: { brainPath: '/acme/roadmap', attempt: 4 },
        announcement: saying(opening('/acme/roadmap'), 4),
      }),
      true,
    ],
    [
      'a page arriving after a switch silences the announcement',
      withState({ announcement: saying(opening('/acme', 'Acme'), 3) }),
      { arrivalPath: '/acme', arrival: PAGE, expected: true },
      IDLE_BRAIN_SWITCH,
      true,
    ],
    [
      'an unopened Brain the switch was opening says it is unavailable',
      withState({ announcement: saying(opening('/acme/roadmap'), 4) }),
      { arrivalPath: '/acme/roadmap', arrival: UNOPENED, expected: true },
      withState({
        announcement: saying(
          { kind: 'unavailable', brainPath: '/acme/roadmap', name: 'Roadmap' },
          4,
        ),
      }),
      true,
    ],
    [
      'an unopened Brain no attempt was opening silences the announcement',
      withState({ announcement: saying(opening('/acme/roadmap')) }),
      { arrivalPath: '/acme/roadmap', arrival: UNOPENED, expected: false },
      IDLE_BRAIN_SWITCH,
      true,
    ],
    [
      'a Brain nobody switched to says nothing and stays unannounced',
      IDLE_BRAIN_SWITCH,
      { arrivalPath: '/acme/roadmap', arrival: BRAIN, expected: false },
      IDLE_BRAIN_SWITCH,
      false,
    ],
    [
      'a Brain arrived at by a switch says it opened',
      IDLE_BRAIN_SWITCH,
      { arrivalPath: '/acme/roadmap', arrival: BRAIN, expected: true },
      withState({
        announcement: saying({ kind: 'opened', brainPath: '/acme/roadmap', name: 'Roadmap' }),
      }),
      true,
    ],
    [
      'a Brain keeps the name its opening announcement used',
      withState({ announcement: saying(opening('/acme/roadmap', 'Road map (old)'), 4) }),
      { arrivalPath: '/acme/roadmap', arrival: BRAIN, expected: false },
      withState({
        announcement: saying({
          kind: 'opened',
          brainPath: '/acme/roadmap',
          name: 'Road map (old)',
        }),
      }),
      true,
    ],
  ];
  test.each(rows)('%s', (_name, from, arrival, next, announced) => {
    expect(announceArrival(from, arrival)).toEqual({ state: next, announced });
  });
});
