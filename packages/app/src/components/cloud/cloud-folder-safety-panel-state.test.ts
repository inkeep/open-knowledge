import { describe, expect, test } from 'vitest';
import {
  QUIET_SAFETY_PANEL,
  reviewLoadFor,
  type SafetyPanelEvent,
  type SafetyPanelState,
  transitionSafetyPanel,
} from './cloud-folder-safety-panel-state';

const REVIEW_HOLD = 'bulk-review-required';
const OTHER_HOLD = 'branch-mismatch';

function panel(over: Partial<SafetyPanelState> = {}): SafetyPanelState {
  return { ...QUIET_SAFETY_PANEL, ...over };
}

const STATES = {
  quiet: QUIET_SAFETY_PANEL,
  choosingBranches: panel({ dialog: 'branches' }),
  openingReview: panel({ reviewOpening: { kind: 'loading', hold: REVIEW_HOLD } }),
  openingReviewBehindDialog: panel({
    dialog: 'branches',
    reviewOpening: { kind: 'loading', hold: REVIEW_HOLD },
  }),
  reviewChunkFailed: panel({ reviewOpening: { kind: 'chunk-failed', hold: REVIEW_HOLD } }),
  reviewing: panel({ dialog: 'review' }),
} as const satisfies Record<string, SafetyPanelState>;

const EVENTS = {
  'branches chosen': { kind: 'dialog-chosen', dialog: 'branches' },
  'dialog closed': { kind: 'dialog-closed' },
  'review chosen': { kind: 'review-chosen', hold: REVIEW_HOLD },
  'review loaded': { kind: 'review-loaded' },
  'review chunk failed': { kind: 'review-chunk-failed' },
} as const satisfies Record<string, SafetyPanelEvent>;

type StateName = keyof typeof STATES;
type EventName = keyof typeof EVENTS;

const opening = { kind: 'loading', hold: REVIEW_HOLD } as const;
const chunkFailed = { kind: 'chunk-failed', hold: REVIEW_HOLD } as const;

const MOVES: Record<StateName, Partial<Record<EventName, SafetyPanelState>>> = {
  quiet: {
    'branches chosen': panel({ dialog: 'branches' }),
    'review chosen': panel({ reviewOpening: opening }),
  },
  choosingBranches: {
    'dialog closed': QUIET_SAFETY_PANEL,
    'review chosen': panel({ dialog: 'branches', reviewOpening: opening }),
  },
  openingReview: {
    'branches chosen': panel({ dialog: 'branches', reviewOpening: opening }),
    'review loaded': panel({ dialog: 'review' }),
    'review chunk failed': panel({ reviewOpening: chunkFailed }),
  },
  openingReviewBehindDialog: {
    'dialog closed': panel({ reviewOpening: opening }),
    'review loaded': panel({ dialog: 'branches' }),
    'review chunk failed': panel({ dialog: 'branches', reviewOpening: chunkFailed }),
  },
  reviewChunkFailed: {
    'branches chosen': panel({ dialog: 'branches', reviewOpening: chunkFailed }),
    'review chosen': panel({ reviewOpening: opening }),
  },
  reviewing: {
    'branches chosen': panel({ dialog: 'branches' }),
    'dialog closed': QUIET_SAFETY_PANEL,
    'review chosen': panel({ dialog: 'review', reviewOpening: opening }),
  },
};

describe('the folder safety panel moves only where its transition table says', () => {
  const cells = (Object.keys(STATES) as StateName[]).flatMap((state) =>
    (Object.keys(EVENTS) as EventName[]).map((event) => [state, event] as const),
  );
  test.each(cells)('%s on %s', (stateName, eventName) => {
    const state: SafetyPanelState = STATES[stateName];
    expect(transitionSafetyPanel(state, EVENTS[eventName])).toEqual(
      MOVES[stateName][eventName] ?? state,
    );
  });
});

test('only the hold whose review is opening shows it loading or failed', () => {
  expect(reviewLoadFor(STATES.openingReview.reviewOpening, REVIEW_HOLD)).toBe('loading');
  expect(reviewLoadFor(STATES.openingReview.reviewOpening, OTHER_HOLD)).toBe('idle');
  expect(reviewLoadFor(STATES.reviewChunkFailed.reviewOpening, REVIEW_HOLD)).toBe('chunk-failed');
  expect(reviewLoadFor(QUIET_SAFETY_PANEL.reviewOpening, REVIEW_HOLD)).toBe('idle');
});
