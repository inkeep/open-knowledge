import { describe, expect, test } from 'vitest';
import type { CloudConvertReadyPreview } from '@/lib/cloud-convert';
import type { CloudConvertStatus } from '@/lib/desktop-bridge-types';
import {
  type AddToCloudEvent,
  type AddToCloudRun,
  type AddToCloudSetup,
  type AddToCloudState,
  addToCloudStateLabel,
  canStart,
  dismissesOnClose,
  IDLE_ADD_TO_CLOUD,
  isRunActive,
  showsFolderStage,
  transitionAddToCloud,
} from './add-to-cloud-state';

const PREVIEW: CloudConvertReadyPreview = {
  ok: true,
  projectName: 'Team Notes',
  projectKind: 'folder',
  folder: '/Users/me/Team Notes',
  account: { email: 'me@example.com', origin: 'https://cloud.example' },
  workspaces: [
    { workspaceId: 'ws-acme', name: 'Acme', alias: 'acme', canCreate: true, readOnly: false },
  ],
  moves: [],
  staysLocal: [],
  blockers: [],
  waiting: [],
  privateCommentsFromOthers: 0,
  maxFileBytes: 20 * 1024 * 1024,
};

const OTHER_PREVIEW: CloudConvertReadyPreview = {
  ...PREVIEW,
  projectKind: 'app-only',
  folder: null,
};

function status(
  stage: CloudConvertStatus['stage'],
  over: Partial<CloudConvertStatus> = {},
): CloudConvertStatus {
  return {
    attemptId: 'attempt-1',
    stage,
    progress: null,
    problem: null,
    planLimit: null,
    message: null,
    projectUrl: null,
    canStop: false,
    canResume: false,
    waiting: [],
    ...over,
  };
}

const UPLOADING = status('uploading', { canStop: true });
const SEALING = status('connecting');
const FAILED = status('failed', { problem: 'network' });
const HANDOFF = status('needs-attention', {
  problem: 'cloud-open-failed',
  projectUrl: 'https://cloud.example/brains/1',
  canResume: true,
});
const FOLDER_HANDOFF = status('needs-attention', {
  problem: 'unexpected',
  projectUrl: 'https://cloud.example/brains/1',
  canResume: true,
});
const SEALED_FAILURE = status('needs-attention', {
  problem: 'local-busy',
  projectUrl: 'https://cloud.example/brains/1',
});
const STOPPED = status('stopped');

function setup(over: Partial<Omit<AddToCloudSetup, 'kind'>> = {}): AddToCloudSetup {
  return {
    kind: 'setup',
    step: 'destination',
    preview: { kind: 'loading', previous: null },
    request: { seq: 1, interactive: false },
    start: { kind: 'idle' },
    dismissOnClose: false,
    leftAttemptId: null,
    ...over,
  };
}

function run(
  current: CloudConvertStatus | null,
  over: Partial<Omit<AddToCloudRun, 'kind' | 'status'>> = {},
): AddToCloudRun {
  return {
    kind: 'running',
    status: current,
    dismissOnClose: false,
    stop: { kind: 'idle', failed: false },
    handoff: { kind: 'idle' },
    lastPreview: PREVIEW,
    ...over,
  };
}

const ready = { kind: 'ready', preview: PREVIEW } as const;
const readyOther = { kind: 'ready', preview: OTHER_PREVIEW } as const;
const seq2 = { seq: 2, interactive: false } as const;
const signIn2 = { seq: 2, interactive: true } as const;
const unavailable = { kind: 'failed', reason: 'unavailable' } as const;

const STATES = {
  idle: IDLE_ADD_TO_CLOUD,
  checkingRun: { kind: 'checking-run' },
  destinationLoading: setup(),
  destinationReady: setup({ preview: ready }),
  retriedReady: setup({ preview: ready, dismissOnClose: true }),
  destinationHeld: setup({ preview: { kind: 'failed', reason: 'held-by-open' } }),
  destinationSigningIn: setup({ preview: { kind: 'signing-in' }, request: signIn2 }),
  review: setup({ step: 'review', preview: ready }),
  reviewRechecking: setup({
    step: 'review',
    preview: { kind: 'loading', previous: PREVIEW },
    request: seq2,
  }),
  reviewStarting: setup({ step: 'review', preview: ready, start: { kind: 'starting' } }),
  reviewRefused: setup({
    step: 'review',
    preview: ready,
    start: { kind: 'refused', reason: 'busy' },
  }),
  waitingForStatus: run(null),
  uploading: run(UPLOADING),
  confirmingStop: run(UPLOADING, { stop: { kind: 'confirming', failed: false } }),
  stopping: run(UPLOADING, { stop: { kind: 'stopping' } }),
  stoppingPastStop: run(SEALING, { stop: { kind: 'stopping' } }),
  failed: run(FAILED, { dismissOnClose: true }),
  handoff: run(HANDOFF, { dismissOnClose: true }),
  resuming: run(HANDOFF, { dismissOnClose: true, handoff: { kind: 'resuming' } }),
  folderHandoff: run(FOLDER_HANDOFF, { dismissOnClose: true }),
  sealedFailure: run(SEALED_FAILURE, { dismissOnClose: true }),
  stopped: run(STOPPED, { dismissOnClose: true }),
} as const satisfies Record<string, AddToCloudState>;

const EVENTS = {
  opened: { kind: 'opened' },
  'run-found': { kind: 'run-found', status: UPLOADING },
  'no-run-found': { kind: 'no-run-found' },
  'preview-requested': { kind: 'preview-requested', interactive: false },
  'sign-in-requested': { kind: 'preview-requested', interactive: true },
  'editing-resumed': { kind: 'editing-resumed' },
  'preview-loaded': { kind: 'preview-loaded', seq: 1, preview: OTHER_PREVIEW },
  'stale preview-loaded': { kind: 'preview-loaded', seq: 9, preview: OTHER_PREVIEW },
  'preview-failed': { kind: 'preview-failed', seq: 1, reason: 'unavailable' },
  'stale preview-failed': { kind: 'preview-failed', seq: 9, reason: 'unavailable' },
  'review-chosen': { kind: 'review-chosen' },
  'back-chosen': { kind: 'back-chosen' },
  'start-chosen': { kind: 'start-chosen' },
  'start-accepted': { kind: 'start-accepted' },
  'start-refused blocked': { kind: 'start-refused', reason: 'blocked' },
  'start-refused sign-in': { kind: 'start-refused', reason: 'sign-in-required' },
  'start-refused invalid': { kind: 'start-refused', reason: 'invalid' },
  'start-refused busy': { kind: 'start-refused', reason: 'busy' },
  'status-read uploading': { kind: 'status-read', status: UPLOADING },
  'status-read sealing': { kind: 'status-read', status: SEALING },
  'status-read failed': { kind: 'status-read', status: FAILED },
  'stop-chosen': { kind: 'stop-chosen' },
  'stop-dismissed': { kind: 'stop-dismissed' },
  'stop-confirmed': { kind: 'stop-confirmed' },
  'stop-sent': { kind: 'stop-sent' },
  'stop-failed': { kind: 'stop-failed' },
  'resume-chosen': { kind: 'resume-chosen' },
  'resume-sent': { kind: 'resume-sent' },
  'resume-failed': { kind: 'resume-failed' },
  'retry-chosen': { kind: 'retry-chosen' },
  closed: { kind: 'closed' },
} as const satisfies Record<string, AddToCloudEvent>;

type StateName = keyof typeof STATES;
type EventName = keyof typeof EVENTS;

const CHECKING_RUN: AddToCloudState = { kind: 'checking-run' };

const retried = setup({
  preview: { kind: 'loading', previous: PREVIEW },
  dismissOnClose: true,
  leftAttemptId: 'attempt-1',
});

const MOVES: Record<StateName, Partial<Record<EventName, AddToCloudState>>> = {
  idle: {},
  checkingRun: {
    'run-found': run(UPLOADING, { lastPreview: null }),
    'no-run-found': setup(),
  },
  destinationLoading: {
    'run-found': run(UPLOADING, { lastPreview: null }),
    'preview-requested': setup({ request: seq2 }),
    'sign-in-requested': setup({ preview: { kind: 'signing-in' }, request: signIn2 }),
    'editing-resumed': setup({ request: seq2 }),
    'preview-loaded': setup({ preview: readyOther }),
    'preview-failed': setup({ preview: unavailable }),
  },
  destinationReady: {
    'run-found': run(UPLOADING),
    'preview-requested': setup({ preview: { kind: 'loading', previous: PREVIEW }, request: seq2 }),
    'sign-in-requested': setup({ preview: { kind: 'signing-in' }, request: signIn2 }),
    'preview-loaded': setup({ preview: readyOther }),
    'preview-failed': setup({ preview: unavailable }),
    'review-chosen': setup({ step: 'review', preview: ready }),
  },
  retriedReady: {
    'run-found': run(UPLOADING),
    'preview-requested': setup({
      preview: { kind: 'loading', previous: PREVIEW },
      request: seq2,
      dismissOnClose: true,
    }),
    'sign-in-requested': setup({
      preview: { kind: 'signing-in' },
      request: signIn2,
      dismissOnClose: true,
    }),
    'preview-loaded': setup({ preview: readyOther, dismissOnClose: true }),
    'preview-failed': setup({ preview: unavailable, dismissOnClose: true }),
    'review-chosen': setup({ step: 'review', preview: ready, dismissOnClose: true }),
    closed: setup({ preview: ready }),
  },
  destinationHeld: {
    'run-found': run(UPLOADING, { lastPreview: null }),
    'preview-requested': setup({ request: seq2 }),
    'sign-in-requested': setup({ preview: { kind: 'signing-in' }, request: signIn2 }),
    'editing-resumed': setup({ request: seq2 }),
    'preview-loaded': setup({ preview: readyOther }),
    'preview-failed': setup({ preview: unavailable }),
  },
  destinationSigningIn: {
    'run-found': run(UPLOADING, { lastPreview: null }),
    'preview-requested': setup({ request: { seq: 3, interactive: false } }),
    'sign-in-requested': setup({
      preview: { kind: 'signing-in' },
      request: { seq: 3, interactive: true },
    }),
  },
  review: {
    'run-found': run(UPLOADING),
    'preview-requested': setup({
      step: 'review',
      preview: { kind: 'loading', previous: PREVIEW },
      request: seq2,
    }),
    'sign-in-requested': setup({
      step: 'review',
      preview: { kind: 'signing-in' },
      request: signIn2,
    }),
    'preview-loaded': setup({ step: 'review', preview: readyOther }),
    'preview-failed': setup({ preview: unavailable }),
    'back-chosen': setup({ preview: ready }),
    'start-chosen': setup({ step: 'review', preview: ready, start: { kind: 'starting' } }),
  },
  reviewRechecking: {
    'run-found': run(UPLOADING),
    'preview-requested': setup({
      step: 'review',
      preview: { kind: 'loading', previous: PREVIEW },
      request: { seq: 3, interactive: false },
    }),
    'sign-in-requested': setup({
      step: 'review',
      preview: { kind: 'signing-in' },
      request: { seq: 3, interactive: true },
    }),
    'editing-resumed': setup({
      step: 'review',
      preview: { kind: 'loading', previous: PREVIEW },
      request: { seq: 3, interactive: false },
    }),
    'back-chosen': setup({ preview: { kind: 'loading', previous: PREVIEW }, request: seq2 }),
  },
  reviewStarting: {
    'run-found': run(UPLOADING),
    'preview-requested': setup({
      step: 'review',
      preview: { kind: 'loading', previous: PREVIEW },
      request: seq2,
      start: { kind: 'starting' },
    }),
    'sign-in-requested': setup({
      step: 'review',
      preview: { kind: 'signing-in' },
      request: signIn2,
      start: { kind: 'starting' },
    }),
    'preview-loaded': setup({ step: 'review', preview: readyOther, start: { kind: 'starting' } }),
    'preview-failed': setup({ preview: unavailable, start: { kind: 'starting' } }),
    'start-accepted': run(null),
    'start-refused blocked': setup({
      step: 'review',
      preview: { kind: 'loading', previous: PREVIEW },
      request: seq2,
      start: { kind: 'refused', reason: 'blocked' },
    }),
    'start-refused sign-in': setup({
      preview: { kind: 'failed', reason: 'sign-in-required' },
      start: { kind: 'refused', reason: 'sign-in-required' },
    }),
    'start-refused invalid': setup({
      preview: ready,
      start: { kind: 'refused', reason: 'invalid' },
    }),
    'start-refused busy': setup({
      step: 'review',
      preview: ready,
      start: { kind: 'refused', reason: 'busy' },
    }),
  },
  reviewRefused: {
    'run-found': run(UPLOADING),
    'preview-requested': setup({
      step: 'review',
      preview: { kind: 'loading', previous: PREVIEW },
      request: seq2,
      start: { kind: 'refused', reason: 'busy' },
    }),
    'sign-in-requested': setup({
      step: 'review',
      preview: { kind: 'signing-in' },
      request: signIn2,
      start: { kind: 'refused', reason: 'busy' },
    }),
    'preview-loaded': setup({
      step: 'review',
      preview: readyOther,
      start: { kind: 'refused', reason: 'busy' },
    }),
    'preview-failed': setup({ preview: unavailable, start: { kind: 'refused', reason: 'busy' } }),
    'back-chosen': setup({ preview: ready, start: { kind: 'refused', reason: 'busy' } }),
    'start-chosen': setup({ step: 'review', preview: ready, start: { kind: 'starting' } }),
  },
  waitingForStatus: {
    'status-read uploading': run(UPLOADING),
    'status-read sealing': run(SEALING),
    'status-read failed': run(FAILED, { dismissOnClose: true }),
  },
  uploading: {
    'status-read sealing': run(SEALING),
    'status-read failed': run(FAILED, { dismissOnClose: true }),
    'stop-chosen': run(UPLOADING, { stop: { kind: 'confirming', failed: false } }),
  },
  confirmingStop: {
    'status-read sealing': run(SEALING),
    'status-read failed': run(FAILED, { dismissOnClose: true }),
    'stop-dismissed': run(UPLOADING),
    'stop-confirmed': run(UPLOADING, { stop: { kind: 'stopping' } }),
  },
  stopping: {
    'status-read sealing': run(SEALING, { stop: { kind: 'stopping' } }),
    'status-read failed': run(FAILED, { dismissOnClose: true, stop: { kind: 'stopping' } }),
    'stop-sent': run(UPLOADING),
    'stop-failed': run(UPLOADING, { stop: { kind: 'confirming', failed: true } }),
  },
  stoppingPastStop: {
    'status-read uploading': run(UPLOADING, { stop: { kind: 'stopping' } }),
    'status-read failed': run(FAILED, { dismissOnClose: true, stop: { kind: 'stopping' } }),
    'stop-sent': run(SEALING),
    'stop-failed': run(SEALING, { stop: { kind: 'idle', failed: true } }),
  },
  failed: {
    'status-read uploading': run(UPLOADING, { dismissOnClose: true }),
    'status-read sealing': run(SEALING, { dismissOnClose: true }),
    'retry-chosen': retried,
    closed: run(FAILED),
  },
  handoff: {
    'status-read uploading': run(UPLOADING, { dismissOnClose: true }),
    'status-read sealing': run(SEALING, { dismissOnClose: true }),
    'status-read failed': run(FAILED, { dismissOnClose: true }),
    'resume-chosen': run(HANDOFF, { dismissOnClose: true, handoff: { kind: 'resuming' } }),
    'retry-chosen': { ...retried, leftAttemptId: null },
    closed: run(HANDOFF),
  },
  resuming: {
    'status-read uploading': run(UPLOADING, {
      dismissOnClose: true,
      handoff: { kind: 'resuming' },
    }),
    'status-read sealing': run(SEALING, { dismissOnClose: true, handoff: { kind: 'resuming' } }),
    'status-read failed': run(FAILED, { dismissOnClose: true, handoff: { kind: 'resuming' } }),
    'resume-sent': run(null),
    'resume-failed': run(HANDOFF, { dismissOnClose: true, handoff: { kind: 'failed' } }),
    'retry-chosen': { ...retried, leftAttemptId: null },
    closed: run(HANDOFF, { handoff: { kind: 'resuming' } }),
  },
  folderHandoff: {
    'status-read uploading': run(UPLOADING, { dismissOnClose: true }),
    'status-read sealing': run(SEALING, { dismissOnClose: true }),
    'status-read failed': run(FAILED, { dismissOnClose: true }),
    'resume-chosen': run(FOLDER_HANDOFF, { dismissOnClose: true, handoff: { kind: 'resuming' } }),
    'retry-chosen': { ...retried, leftAttemptId: null },
    closed: run(FOLDER_HANDOFF),
  },
  sealedFailure: {
    'status-read uploading': run(UPLOADING, { dismissOnClose: true }),
    'status-read sealing': run(SEALING, { dismissOnClose: true }),
    'status-read failed': run(FAILED, { dismissOnClose: true }),
    'retry-chosen': { ...retried, leftAttemptId: null },
    closed: run(SEALED_FAILURE),
  },
  stopped: {
    'status-read uploading': run(UPLOADING, { dismissOnClose: true }),
    'status-read sealing': run(SEALING, { dismissOnClose: true }),
    'status-read failed': run(FAILED, { dismissOnClose: true }),
    'retry-chosen': retried,
    closed: run(STOPPED),
  },
};

const STATE_NAMES = Object.keys(STATES) as StateName[];
const EVENT_NAMES = Object.keys(EVENTS) as EventName[];

describe('the Move to cloud dialog moves only where its transition table says', () => {
  const cells = STATE_NAMES.flatMap((state) => EVENT_NAMES.map((event) => [state, event] as const));
  test.each(cells)('%s on %s', (stateName, eventName) => {
    const state: AddToCloudState = STATES[stateName];
    const expected = eventName === 'opened' ? CHECKING_RUN : (MOVES[stateName][eventName] ?? state);
    expect(transitionAddToCloud(state, EVENTS[eventName])).toEqual(expected);
  });
});

describe('what the dialog derives from its state', () => {
  test('status is polled while a run has no status yet or has not reached an end', () => {
    expect(isRunActive(STATES.waitingForStatus)).toBe(true);
    expect(isRunActive(STATES.uploading)).toBe(true);
    expect(isRunActive(STATES.failed)).toBe(false);
    expect(isRunActive(STATES.handoff)).toBe(false);
    expect(isRunActive(STATES.review)).toBe(false);
  });

  test('closing dismisses a finished attempt, including after Try again went back to setup', () => {
    expect(dismissesOnClose(STATES.failed)).toBe(true);
    expect(dismissesOnClose(STATES.retriedReady)).toBe(true);
    expect(dismissesOnClose(STATES.uploading)).toBe(false);
    expect(dismissesOnClose(STATES.destinationReady)).toBe(false);
    expect(dismissesOnClose(STATES.checkingRun)).toBe(false);
  });

  test('the folder step shows unless the last preview was a brain kept only in the app', () => {
    expect(showsFolderStage(null)).toBe(true);
    expect(showsFolderStage(PREVIEW)).toBe(true);
    expect(showsFolderStage(OTHER_PREVIEW)).toBe(false);
  });

  test('the state label names the step, the start in flight, or the stage of the run', () => {
    expect(addToCloudStateLabel(STATES.idle)).toBe('idle');
    expect(addToCloudStateLabel(STATES.checkingRun)).toBe('checking-run');
    expect(addToCloudStateLabel(STATES.destinationReady)).toBe('destination');
    expect(addToCloudStateLabel(STATES.review)).toBe('review');
    expect(addToCloudStateLabel(STATES.reviewStarting)).toBe('starting');
    expect(addToCloudStateLabel(STATES.waitingForStatus)).toBe('waiting-for-status');
    expect(addToCloudStateLabel(STATES.handoff)).toBe('needs-attention');
  });
});

test('Move to cloud cannot start while the review step is still checking the brain again', () => {
  const rechecking = STATES.reviewRechecking;
  if (rechecking.kind !== 'setup') throw new Error('reviewRechecking is a setup state');
  expect(canStart(rechecking)).toBe(false);
  expect(transitionAddToCloud(rechecking, EVENTS['start-chosen'])).toBe(rechecking);
  const review = STATES.review;
  if (review.kind !== 'setup') throw new Error('review is a setup state');
  expect(canStart(review)).toBe(true);
});

test('a status read for the move Try again left behind does not replace the new setup, while another move does', () => {
  const afterRetry = transitionAddToCloud(STATES.failed, { kind: 'retry-chosen' });
  expect(afterRetry).toEqual(retried);
  expect(transitionAddToCloud(afterRetry, { kind: 'run-found', status: FAILED })).toEqual(retried);
  const another = status('uploading', { attemptId: 'attempt-2', canStop: true });
  expect(transitionAddToCloud(afterRetry, { kind: 'run-found', status: another })).toEqual(
    run(another),
  );
});

test('a retry from an open sealed failure returns to the move when the folder still reports it is converting', () => {
  const sealed = status('needs-attention', { problem: 'local-busy' });
  const afterRetry = transitionAddToCloud(run(sealed, { dismissOnClose: true }), {
    kind: 'retry-chosen',
  });
  expect(afterRetry.kind).toBe('setup');
  const current = transitionAddToCloud(afterRetry, { kind: 'run-found', status: sealed });
  expect(current).toMatchObject({ kind: 'running', status: sealed });
});

test('a start refused as not a local brain keeps the review where it was', () => {
  const review = STATES.reviewStarting;
  const reason = 'not-local-project' as const;
  expect(transitionAddToCloud(review, { kind: 'start-refused', reason })).toEqual({
    ...review,
    start: { kind: 'refused', reason },
  });
});
