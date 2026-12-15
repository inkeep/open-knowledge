import { describe, expect, test } from 'vitest';
import {
  isUploadActionBusy,
  transitionUploadAction,
  UPLOAD_ACTION_IDLE,
  type UploadActionEvent,
  type UploadActionState,
} from './upload-action-state.ts';

const CURRENT = 2;
const SUPERSEDED = 1;

const states = {
  idle: UPLOAD_ACTION_IDLE,
  uploading: { kind: 'uploading', attempt: CURRENT },
  waiting: { kind: 'waiting', attempt: CURRENT },
  failed: { kind: 'failed', message: 'image.png is too large to upload.' },
} satisfies Record<string, UploadActionState>;

const leftPageMessage = 'Upload of image.png was cancelled because you left the page.';

const events = {
  picked: { kind: 'picked', attempt: 3 },
  offline: { kind: 'waiting', attempt: CURRENT, waiting: true },
  online: { kind: 'waiting', attempt: CURRENT, waiting: false },
  succeeded: { kind: 'succeeded', attempt: CURRENT },
  failed: { kind: 'failed', attempt: CURRENT, message: 'This brain is full.' },
  leftPage: { kind: 'left-page', attempt: CURRENT, message: leftPageMessage },
  stopped: { kind: 'stopped', attempt: CURRENT },
  staleOffline: { kind: 'waiting', attempt: SUPERSEDED, waiting: true },
  staleOnline: { kind: 'waiting', attempt: SUPERSEDED, waiting: false },
  staleSucceeded: { kind: 'succeeded', attempt: SUPERSEDED },
  staleFailed: { kind: 'failed', attempt: SUPERSEDED, message: 'This brain is full.' },
  staleLeftPage: { kind: 'left-page', attempt: SUPERSEDED, message: leftPageMessage },
  staleStopped: { kind: 'stopped', attempt: SUPERSEDED },
  refused: { kind: 'refused', message: "Cover images can't be uploaded on this server." },
  dismissed: { kind: 'dismissed' },
  abandoned: { kind: 'abandoned' },
} satisfies Record<string, UploadActionEvent>;

type StateName = keyof typeof states;
type EventName = keyof typeof events;

const nextUpload: UploadActionState = { kind: 'uploading', attempt: 3 };
const failedNow: UploadActionState = { kind: 'failed', message: 'This brain is full.' };
const refusedNow: UploadActionState = {
  kind: 'failed',
  message: "Cover images can't be uploaded on this server.",
};

const unchangedBy = (state: UploadActionState) => ({
  staleOffline: state,
  staleOnline: state,
  staleSucceeded: state,
  staleFailed: state,
  staleLeftPage: state,
  staleStopped: state,
});

const table: Record<StateName, Record<EventName, UploadActionState>> = {
  idle: {
    picked: nextUpload,
    offline: states.idle,
    online: states.idle,
    succeeded: states.idle,
    failed: states.idle,
    leftPage: states.idle,
    stopped: states.idle,
    ...unchangedBy(states.idle),
    refused: refusedNow,
    dismissed: states.idle,
    abandoned: states.idle,
  },
  uploading: {
    picked: nextUpload,
    offline: states.waiting,
    online: states.uploading,
    succeeded: states.idle,
    failed: failedNow,
    leftPage: states.idle,
    stopped: states.idle,
    ...unchangedBy(states.uploading),
    refused: refusedNow,
    dismissed: states.uploading,
    abandoned: states.idle,
  },
  waiting: {
    picked: nextUpload,
    offline: states.waiting,
    online: states.uploading,
    succeeded: states.idle,
    failed: failedNow,
    leftPage: states.idle,
    stopped: states.idle,
    ...unchangedBy(states.waiting),
    refused: refusedNow,
    dismissed: states.waiting,
    abandoned: states.idle,
  },
  failed: {
    picked: nextUpload,
    offline: states.failed,
    online: states.failed,
    succeeded: states.failed,
    failed: states.failed,
    leftPage: states.failed,
    stopped: states.failed,
    ...unchangedBy(states.failed),
    refused: refusedNow,
    dismissed: states.idle,
    abandoned: states.idle,
  },
};

describe('the upload button transition table', () => {
  test.each(
    Object.entries(table).flatMap(([from, row]) =>
      Object.entries(row).map(([event, to]) => ({
        from: from as StateName,
        event: event as EventName,
        to,
      })),
    ),
  )('$from + $event', ({ from, event, to }) => {
    expect(transitionUploadAction(states[from], events[event])).toEqual(to);
  });

  test.each<{ readonly state: StateName; readonly busy: boolean }>([
    { state: 'idle', busy: false },
    { state: 'uploading', busy: true },
    { state: 'waiting', busy: true },
    { state: 'failed', busy: false },
  ])('a $state button is busy: $busy', ({ state, busy }) => {
    expect(isUploadActionBusy(states[state])).toBe(busy);
  });
});
