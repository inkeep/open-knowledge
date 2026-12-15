import type {
  CloudFolderBranchProblem,
  CloudFolderGitCoverage,
  CloudFolderGitRepository,
  CloudFolderSafety,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test } from 'vitest';
import {
  type BranchDialogEvent,
  type BranchDialogState,
  branchDialogLabel,
  branchDialogRefusal,
  LOADING_BRANCHES,
  transitionBranchDialog,
} from './cloud-folder-branch-state';

const STATUS: CloudFolderSafety = {
  bindingId: 'binding-1',
  generation: 9,
  phase: 'paused',
  holds: [],
  rescanRequired: false,
};

const DOCS = 'refs/heads/docs';
const MAIN = 'refs/heads/main';

function repository(over: Partial<CloudFolderGitRepository> = {}): CloudFolderGitRepository {
  return {
    coverageRoot: '',
    relation: 'root',
    layout: 'main',
    worktreeRoot: '/notes',
    head: { kind: 'branch', ref: DOCS, resolved: true },
    suggestedRef: DOCS,
    chosenRef: null,
    selectableRefs: [DOCS, MAIN],
    omittedRefs: 0,
    ...over,
  };
}

function coverage(
  revision: string,
  repositories: readonly CloudFolderGitRepository[] = [repository()],
  confirmable = true,
): CloudFolderGitCoverage {
  return {
    confirmable,
    repositories,
    blockers: [],
    coverageRevision: revision,
    policyRevision: 1,
    policyState: 'none',
    eligibility: 'held',
    associations: [],
  };
}

const C1 = coverage('rev-1');
const C2 = coverage('rev-2', [
  repository(),
  repository({ coverageRoot: 'tools', relation: 'child' }),
]);
const UNCHOSEN = coverage('rev-1', [repository({ suggestedRef: null })]);
const BLOCKED = coverage('rev-1', [repository()], false);
const PROBLEMS: readonly CloudFolderBranchProblem[] = [
  { kind: 'ref-not-found', coverageRoot: '', branchRef: DOCS },
];

function ready(
  over: Partial<Extract<BranchDialogState, { kind: 'ready' }>> = {},
): BranchDialogState {
  return {
    kind: 'ready',
    coverage: C1,
    status: STATUS,
    reloaded: null,
    confirm: { kind: 'idle' },
    ...over,
  };
}

const STATES = {
  loading: LOADING_BRANCHES,
  reloading: {
    kind: 'loading',
    carry: { previous: C1, why: 'coverage-changed' },
  },
  loadFailed: { kind: 'load-failed', reason: 'busy', carry: null },
  reloadFailed: {
    kind: 'load-failed',
    reason: 'busy',
    carry: { previous: C1, why: 'coverage-changed' },
  },
  ready: ready(),
  unchosen: ready({ coverage: UNCHOSEN }),
  blocked: ready({ coverage: BLOCKED }),
  confirming: ready({ confirm: { kind: 'confirming' } }),
  refused: ready({
    confirm: { kind: 'refused', reason: 'selection-rejected', problems: PROBLEMS },
  }),
} as const satisfies Record<string, BranchDialogState>;

const EVENTS = {
  'coverage-loaded': { kind: 'coverage-loaded', coverage: C2, status: STATUS },
  'coverage-failed': { kind: 'coverage-failed', reason: 'busy' },
  'recheck-chosen': { kind: 'recheck-chosen' },
  'confirm-chosen': { kind: 'confirm-chosen' },
  'confirm-accepted': { kind: 'confirm-accepted' },
  'confirm-refused changed': { kind: 'confirm-refused', reason: 'coverage-changed', problems: [] },
  'confirm-refused stale': { kind: 'confirm-refused', reason: 'stale', problems: [] },
  'confirm-refused rejected': {
    kind: 'confirm-refused',
    reason: 'selection-rejected',
    problems: PROBLEMS,
  },
} as const satisfies Record<string, BranchDialogEvent>;

type StateName = keyof typeof STATES;
type EventName = keyof typeof EVENTS;

const MOVES: Record<StateName, Partial<Record<EventName, BranchDialogState>>> = {
  loading: {
    'coverage-loaded': ready({ coverage: C2 }),
    'coverage-failed': STATES.loadFailed,
  },
  reloading: {
    'coverage-loaded': ready({
      coverage: C2,
      reloaded: { why: 'coverage-changed', previous: C1 },
    }),
    'coverage-failed': STATES.reloadFailed,
  },
  loadFailed: {
    'recheck-chosen': LOADING_BRANCHES,
  },
  reloadFailed: {
    'recheck-chosen': STATES.reloading,
  },
  ready: {
    'confirm-chosen': ready({ confirm: { kind: 'confirming' } }),
  },
  unchosen: {},
  blocked: {},
  confirming: {
    'confirm-accepted': ready(),
    'confirm-refused changed': {
      kind: 'loading',
      carry: { previous: C1, why: 'coverage-changed' },
    },
    'confirm-refused stale': {
      kind: 'loading',
      carry: { previous: C1, why: 'stale' },
    },
    'confirm-refused rejected': STATES.refused,
  },
  refused: {
    'confirm-chosen': ready({ confirm: { kind: 'confirming' } }),
  },
};

describe('the switch dialog moves only where its transition table says', () => {
  const cells = (Object.keys(STATES) as StateName[]).flatMap((state) =>
    (Object.keys(EVENTS) as EventName[]).map((event) => [state, event] as const),
  );
  test.each(cells)('%s on %s', (stateName, eventName) => {
    const state: BranchDialogState = STATES[stateName];
    expect(transitionBranchDialog(state, EVENTS[eventName])).toEqual(
      MOVES[stateName][eventName] ?? state,
    );
  });
});

describe('what the dialog shows for each state', () => {
  test('a failed load and a refused confirmation name their reason; nothing else does', () => {
    expect(branchDialogRefusal(STATES.loadFailed)).toBe('busy');
    expect(branchDialogRefusal(STATES.refused)).toBe('selection-rejected');
    expect(branchDialogRefusal(STATES.ready)).toBeNull();
    expect(branchDialogRefusal(STATES.reloading)).toBeNull();
  });

  test('the state label tells a confirmation in flight and a refusal from a ready dialog', () => {
    expect(branchDialogLabel(STATES.loading)).toBe('loading');
    expect(branchDialogLabel(STATES.reloadFailed)).toBe('load-failed');
    expect(branchDialogLabel(STATES.ready)).toBe('ready');
    expect(branchDialogLabel(STATES.confirming)).toBe('confirming');
    expect(branchDialogLabel(STATES.refused)).toBe('refused');
  });
});
