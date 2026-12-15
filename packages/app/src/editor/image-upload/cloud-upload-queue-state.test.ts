import { describe, expect, test } from 'vitest';
import {
  type CloudUploadEvent,
  type CloudUploadJob,
  type CloudUploadJobs,
  type CloudUploadOutcome,
  type CloudUploadPhase,
  cloudUploadOwnedPaths,
  cloudUploadRetryingPaths,
  cloudUploadWaitingPaths,
  isActiveUploadPhase,
  isPendingUploadPhase,
  reduceCloudUploads,
} from './cloud-upload-queue-state.ts';

describe('reduceCloudUploads', () => {
  const job = (phase: CloudUploadJob['phase']): CloudUploadJobs =>
    new Map([['j', { id: 'j', name: 'a.png', phase }]]);

  test('walks one upload from queued to done through its lifecycle events', () => {
    let jobs: CloudUploadJobs = new Map();
    const phases: string[] = [];
    for (const event of [
      { type: 'enqueued', id: 'j', name: 'a.png', at: 0 },
      { type: 'started', id: 'j' },
      { type: 'created', id: 'j', uploadId: 'u1', path: 'docs/a.png', totalBytes: 16 },
      { type: 'progressed', id: 'j', bytesSent: 8, partsSent: 1, partCount: 2 },
      { type: 'progressed', id: 'j', bytesSent: 16, partsSent: 2, partCount: 2 },
      {
        type: 'settled',
        id: 'j',
        at: 1,
        listing: 4,
        outcome: { kind: 'done', path: 'docs/a.png', src: 'a.png', deduped: false },
      },
    ] as const) {
      jobs = reduceCloudUploads(jobs, event);
      phases.push(jobs.get('j')?.phase.kind ?? 'missing');
    }
    expect(phases).toEqual(['queued', 'creating', 'uploading', 'uploading', 'completing', 'done']);
    expect(jobs.get('j')?.phase).toEqual({
      kind: 'done',
      path: 'docs/a.png',
      src: 'a.png',
      deduped: false,
      afterListing: 4,
    });
  });

  test('a cancel lands only before completing, and a late settle never revives a cancelled job', () => {
    const uploading = job({
      kind: 'uploading',
      uploadId: 'u1',
      path: 'docs/a.png',
      bytesSent: 0,
      totalBytes: 16,
    });
    const cancelled = reduceCloudUploads(uploading, { type: 'cancel-requested', id: 'j' });
    expect(cancelled.get('j')?.phase).toEqual({
      kind: 'cancelled',
      uploadId: 'u1',
      path: 'docs/a.png',
    });
    const completing = job({
      kind: 'completing',
      uploadId: 'u1',
      path: 'docs/a.png',
      totalBytes: 16,
    });
    expect(reduceCloudUploads(completing, { type: 'cancel-requested', id: 'j' })).toBe(completing);
    const late = reduceCloudUploads(cancelled, {
      type: 'settled',
      id: 'j',
      at: 2,
      listing: 0,
      outcome: { kind: 'done', path: 'docs/a.png', src: 'a.png', deduped: false },
    });
    expect(late).toBe(cancelled);
  });

  test('a rate-limited create puts the job back in the queue until Retry-After passes', () => {
    const next = reduceCloudUploads(job({ kind: 'creating' }), {
      type: 'settled',
      id: 'j',
      at: 1_000,
      listing: 0,
      outcome: { kind: 'rate-limited', retryAfterMs: 30_000 },
    });
    expect(next.get('j')?.phase).toEqual({
      kind: 'queued',
      notBefore: 31_000,
      reason: 'rate-limited',
    });
  });

  test('a create sent back to the queue by a busy answer stays retrying through its next attempt until the server accepts it', () => {
    const creating: CloudUploadJobs = new Map([
      ['j', { id: 'j', name: 'a.png', folder: 'docs', phase: { kind: 'creating' } }],
    ]);
    const requeued = reduceCloudUploads(creating, {
      type: 'settled',
      id: 'j',
      at: 1_000,
      listing: 0,
      outcome: { kind: 'rate-limited', retryAfterMs: 8_000 },
    });
    expect([...cloudUploadRetryingPaths(requeued)]).toEqual(['docs/a.png']);
    expect([...cloudUploadWaitingPaths(requeued)]).toEqual(['docs/a.png']);

    const restarted = reduceCloudUploads(requeued, { type: 'started', id: 'j' });
    expect([...cloudUploadRetryingPaths(restarted)]).toEqual(['docs/a.png']);
    expect([...cloudUploadWaitingPaths(restarted)]).toEqual(['docs/a.png']);

    const accepted = reduceCloudUploads(restarted, {
      type: 'created',
      id: 'j',
      uploadId: 'u1',
      path: 'docs/a.png',
      totalBytes: 16,
    });
    expect([...cloudUploadRetryingPaths(accepted)]).toEqual([]);
    expect([...cloudUploadWaitingPaths(accepted)]).toEqual([]);

    const cancelled = reduceCloudUploads(requeued, { type: 'cancel-requested', id: 'j' });
    expect([...cloudUploadRetryingPaths(cancelled)]).toEqual([]);
    expect([...cloudUploadWaitingPaths(cancelled)]).toEqual([]);
  });

  test('a page hide ends the uploads that hold an upload id and leaves the rest', () => {
    const jobs: CloudUploadJobs = new Map<string, CloudUploadJob>([
      ['a', { id: 'a', name: 'a.png', phase: { kind: 'queued', notBefore: 0, reason: 'new' } }],
      [
        'b',
        {
          id: 'b',
          name: 'b.png',
          phase: { kind: 'uploading', uploadId: 'u2', path: 'b.png', bytesSent: 0, totalBytes: 9 },
        },
      ],
    ]);
    const next = reduceCloudUploads(jobs, { type: 'page-hidden' });
    expect(next.get('a')?.phase).toEqual({ kind: 'queued', notBefore: 0, reason: 'new' });
    expect(next.get('b')?.phase).toEqual({ kind: 'ended', uploadId: 'u2', path: 'b.png' });
  });
});

const upload = { uploadId: 'u1', path: 'docs/a.png', totalBytes: 16 } as const;
const queued: CloudUploadPhase = { kind: 'queued', notBefore: 0, reason: 'new' };
const requeued: CloudUploadPhase = { kind: 'queued', notBefore: 9_000, reason: 'rate-limited' };
const creating: CloudUploadPhase = { kind: 'creating' };
const creatingAgain: CloudUploadPhase = { kind: 'creating', retrying: true };
const creatingBackingOff: CloudUploadPhase = {
  kind: 'creating',
  backoff: { sleeps: 1 },
  retrying: true,
};
const cancelling: CloudUploadPhase = { kind: 'cancelling' };
const creatingSent: CloudUploadPhase = { kind: 'creating', importSent: true };
const cancellingSent: CloudUploadPhase = { kind: 'cancelling', importSent: true };
const uploading: CloudUploadPhase = { kind: 'uploading', ...upload, bytesSent: 0 };
const uploadingBackingOff: CloudUploadPhase = {
  ...uploading,
  backoff: { sleeps: 1 },
};
const completing: CloudUploadPhase = { kind: 'completing', ...upload };
const done: CloudUploadPhase = {
  kind: 'done',
  path: 'docs/a.png',
  src: 'a.png',
  deduped: false,
  afterListing: 0,
};
const waitingBeforeCreate: CloudUploadPhase = { kind: 'waiting', retryAtMs: 60_000 };
const waitingAfterCreate: CloudUploadPhase = { kind: 'waiting', retryAtMs: 60_000, upload };
const waitingAfterRefusal: CloudUploadPhase = {
  kind: 'waiting',
  retryAtMs: 60_000,
  wasRetrying: true,
};
const failed: CloudUploadPhase = { kind: 'failed', failure: { kind: 'internal' } };
const cancelled: CloudUploadPhase = { kind: 'cancelled' };
const ended: CloudUploadPhase = { kind: 'ended', uploadId: 'u1', path: 'docs/a.png' };

const settledWith = (outcome: CloudUploadOutcome): CloudUploadEvent => ({
  type: 'settled',
  id: 'j',
  at: 1_000,
  listing: 0,
  outcome,
});
const events = {
  refused: { type: 'refused-before-create', id: 'j', failure: { kind: 'too-large', maxSize: 64 } },
  started: { type: 'started', id: 'j' },
  created: { type: 'created', id: 'j', ...upload },
  createdAgain: {
    type: 'created',
    id: 'j',
    uploadId: 'u2',
    path: 'docs/again-a.png',
    totalBytes: 16,
  },
  partSent: { type: 'progressed', id: 'j', bytesSent: 8, partsSent: 1, partCount: 2 },
  lastPartSent: { type: 'progressed', id: 'j', bytesSent: 16, partsSent: 2, partCount: 2 },
  done: settledWith({ kind: 'done', path: 'docs/a.png', src: 'a.png', deduped: false }),
  failed: settledWith({ kind: 'failed', failure: { kind: 'internal' } }),
  rateLimited: settledWith({ kind: 'rate-limited', retryAfterMs: 30_000 }),
  unreachable: settledWith({ kind: 'unreachable', retryAfterMs: 60_000 }),
  aborted: settledWith({ kind: 'aborted' }),
  cancel: { type: 'cancel-requested', id: 'j' },
  retryWait: { type: 'retry-wait', id: 'j' },
  retryWaitEnded: { type: 'retry-wait-ended', id: 'j' },
  importSent: { type: 'import-sent', id: 'j' },
} satisfies Record<string, CloudUploadEvent>;

type EventName = keyof typeof events;

function jobWith(phase: CloudUploadPhase): CloudUploadJobs {
  return new Map([['j', { id: 'j', name: 'a.png', folder: 'docs', phase }]]);
}

describe('the upload job transition table', () => {
  test.each<{
    readonly from: string;
    readonly phase: CloudUploadPhase;
    readonly event: EventName;
    readonly to: CloudUploadPhase;
  }>([
    { from: 'queued', phase: queued, event: 'started', to: creating },
    { from: 'queued after a busy answer', phase: requeued, event: 'started', to: creatingAgain },
    { from: 'waiting before create', phase: waitingBeforeCreate, event: 'started', to: creating },
    {
      from: 'waiting after a refusal',
      phase: waitingAfterRefusal,
      event: 'started',
      to: creatingAgain,
    },
    {
      from: 'waiting after create',
      phase: waitingAfterCreate,
      event: 'started',
      to: { kind: 'uploading', ...upload, bytesSent: 0 },
    },
    {
      from: 'queued',
      phase: queued,
      event: 'refused',
      to: { kind: 'failed', failure: { kind: 'too-large', maxSize: 64 } },
    },
    { from: 'creating', phase: creating, event: 'created', to: uploading },
    {
      from: 'creating while backing off',
      phase: creatingBackingOff,
      event: 'created',
      to: uploadingBackingOff,
    },
    {
      from: 'uploading',
      phase: uploading,
      event: 'createdAgain',
      to: {
        kind: 'uploading',
        uploadId: 'u2',
        path: 'docs/again-a.png',
        totalBytes: 16,
        bytesSent: 0,
      },
    },
    {
      from: 'uploading',
      phase: uploading,
      event: 'partSent',
      to: { kind: 'uploading', ...upload, bytesSent: 8 },
    },
    { from: 'uploading', phase: uploading, event: 'lastPartSent', to: completing },
    {
      from: 'uploading while backing off',
      phase: uploadingBackingOff,
      event: 'lastPartSent',
      to: { ...completing, backoff: { sleeps: 1 } },
    },
    { from: 'creating', phase: creating, event: 'retryWait', to: creatingBackingOff },
    {
      from: 'creating again after a refusal',
      phase: creatingAgain,
      event: 'retryWait',
      to: creatingBackingOff,
    },
    {
      from: 'uploading while backing off',
      phase: uploadingBackingOff,
      event: 'retryWait',
      to: { ...uploading, backoff: { sleeps: 2 } },
    },
    {
      from: 'completing',
      phase: completing,
      event: 'retryWait',
      to: { ...completing, backoff: { sleeps: 1 } },
    },
    {
      from: 'creating while backing off',
      phase: creatingBackingOff,
      event: 'retryWaitEnded',
      to: creatingAgain,
    },
    {
      from: 'uploading with two waits',
      phase: { ...uploading, backoff: { sleeps: 2 } },
      event: 'retryWaitEnded',
      to: uploadingBackingOff,
    },
    { from: 'queued', phase: queued, event: 'cancel', to: cancelled },
    { from: 'queued after a busy answer', phase: requeued, event: 'cancel', to: cancelled },
    { from: 'creating', phase: creating, event: 'cancel', to: cancelling },
    {
      from: 'creating while backing off',
      phase: creatingBackingOff,
      event: 'cancel',
      to: cancelling,
    },
    {
      from: 'uploading',
      phase: uploading,
      event: 'cancel',
      to: { kind: 'cancelled', uploadId: 'u1', path: 'docs/a.png' },
    },
    { from: 'waiting before create', phase: waitingBeforeCreate, event: 'cancel', to: cancelled },
    {
      from: 'waiting after create',
      phase: waitingAfterCreate,
      event: 'cancel',
      to: { kind: 'cancelled', uploadId: 'u1', path: 'docs/a.png' },
    },
    { from: 'cancelling', phase: cancelling, event: 'done', to: cancelled },
    { from: 'cancelling', phase: cancelling, event: 'failed', to: cancelled },
    { from: 'cancelling', phase: cancelling, event: 'rateLimited', to: cancelled },
    { from: 'cancelling', phase: cancelling, event: 'unreachable', to: cancelled },
    { from: 'cancelling', phase: cancelling, event: 'aborted', to: cancelled },
    { from: 'creating', phase: creating, event: 'done', to: done },
    { from: 'creating', phase: creating, event: 'failed', to: failed },
    {
      from: 'creating while backing off',
      phase: creatingBackingOff,
      event: 'rateLimited',
      to: { kind: 'queued', notBefore: 31_000, reason: 'rate-limited' },
    },
    {
      from: 'creating',
      phase: creating,
      event: 'unreachable',
      to: { kind: 'waiting', retryAtMs: 61_000 },
    },
    {
      from: 'uploading while backing off',
      phase: uploadingBackingOff,
      event: 'unreachable',
      to: { kind: 'waiting', retryAtMs: 61_000, upload },
    },
    { from: 'creating', phase: creating, event: 'aborted', to: cancelled },
    {
      from: 'uploading',
      phase: uploading,
      event: 'aborted',
      to: { kind: 'cancelled', uploadId: 'u1', path: 'docs/a.png' },
    },
    { from: 'completing', phase: completing, event: 'done', to: done },
    { from: 'creating', phase: creating, event: 'importSent', to: creatingSent },
    {
      from: 'creating while backing off',
      phase: creatingBackingOff,
      event: 'importSent',
      to: { kind: 'creating', backoff: { sleeps: 1 }, retrying: true, importSent: true },
    },
    {
      from: 'creating with its import sent',
      phase: creatingSent,
      event: 'retryWait',
      to: creatingBackingOff,
    },
    {
      from: 'creating with its import sent',
      phase: creatingSent,
      event: 'cancel',
      to: cancellingSent,
    },
    { from: 'creating with its import sent', phase: creatingSent, event: 'done', to: done },
    {
      from: 'cancelling with its import sent',
      phase: cancellingSent,
      event: 'done',
      to: cancelled,
    },
    {
      from: 'cancelling with its import sent',
      phase: cancellingSent,
      event: 'aborted',
      to: cancelled,
    },
    {
      from: 'creating again after a refusal',
      phase: creatingAgain,
      event: 'created',
      to: uploading,
    },
    {
      from: 'creating again after a refusal',
      phase: creatingAgain,
      event: 'importSent',
      to: { kind: 'creating', retrying: true, importSent: true },
    },
    {
      from: 'creating again with its import sent',
      phase: { kind: 'creating', retrying: true, importSent: true },
      event: 'retryWait',
      to: creatingBackingOff,
    },
    {
      from: 'creating again after a refusal',
      phase: creatingAgain,
      event: 'cancel',
      to: cancelling,
    },
    { from: 'creating again after a refusal', phase: creatingAgain, event: 'done', to: done },
    { from: 'creating again after a refusal', phase: creatingAgain, event: 'failed', to: failed },
    {
      from: 'creating again after a refusal',
      phase: creatingAgain,
      event: 'aborted',
      to: cancelled,
    },
    {
      from: 'creating again after a refusal',
      phase: creatingAgain,
      event: 'rateLimited',
      to: { kind: 'queued', notBefore: 31_000, reason: 'rate-limited' },
    },
    {
      from: 'creating again after a refusal',
      phase: creatingAgain,
      event: 'unreachable',
      to: { kind: 'waiting', retryAtMs: 61_000, wasRetrying: true },
    },
    {
      from: 'creating while backing off',
      phase: creatingBackingOff,
      event: 'unreachable',
      to: { kind: 'waiting', retryAtMs: 61_000, wasRetrying: true },
    },
    { from: 'waiting after a refusal', phase: waitingAfterRefusal, event: 'cancel', to: cancelled },
  ])('$from + $event', ({ phase, event, to }) => {
    expect(reduceCloudUploads(jobWith(phase), events[event]).get('j')?.phase).toEqual(to);
  });

  const settledPhases = { done, failed, cancelled, ended };
  test.each(
    Object.entries(settledPhases).flatMap(([from, phase]) =>
      Object.entries(events).map(([name, event]) => ({ from, phase, name, event })),
    ),
  )('a $from job ignores $name', ({ phase, event }) => {
    const jobs = jobWith(phase);
    expect(reduceCloudUploads(jobs, event)).toBe(jobs);
  });

  test.each<{ readonly from: string; readonly phase: CloudUploadPhase; readonly event: EventName }>(
    [
      { from: 'cancelling', phase: cancelling, event: 'started' },
      { from: 'cancelling', phase: cancelling, event: 'created' },
      { from: 'cancelling', phase: cancelling, event: 'partSent' },
      { from: 'cancelling', phase: cancelling, event: 'cancel' },
      { from: 'cancelling', phase: cancelling, event: 'retryWait' },
      { from: 'cancelling', phase: cancelling, event: 'retryWaitEnded' },
      { from: 'cancelling', phase: cancelling, event: 'refused' },
      { from: 'completing', phase: completing, event: 'cancel' },
      { from: 'creating', phase: creating, event: 'retryWaitEnded' },
      { from: 'creating again after a refusal', phase: creatingAgain, event: 'retryWaitEnded' },
      { from: 'creating again after a refusal', phase: creatingAgain, event: 'started' },
      { from: 'creating', phase: creating, event: 'refused' },
      { from: 'creating', phase: creating, event: 'partSent' },
      { from: 'uploading', phase: uploading, event: 'created' },
      { from: 'uploading', phase: uploading, event: 'started' },
      { from: 'queued', phase: queued, event: 'retryWait' },
      { from: 'queued after a busy answer', phase: requeued, event: 'retryWaitEnded' },
      { from: 'waiting after create', phase: waitingAfterCreate, event: 'retryWait' },
      { from: 'queued', phase: queued, event: 'importSent' },
      { from: 'creating with its import sent', phase: creatingSent, event: 'importSent' },
      { from: 'cancelling', phase: cancelling, event: 'importSent' },
      { from: 'cancelling with its import sent', phase: cancellingSent, event: 'retryWait' },
      { from: 'uploading', phase: uploading, event: 'importSent' },
      { from: 'completing', phase: completing, event: 'importSent' },
      { from: 'waiting before create', phase: waitingBeforeCreate, event: 'importSent' },
    ],
  )('a $from job ignores $event', ({ phase, event }) => {
    const jobs = jobWith(phase);
    expect(reduceCloudUploads(jobs, events[event])).toBe(jobs);
  });

  test('an event for a job the queue does not hold changes nothing', () => {
    const jobs = jobWith(creating);
    expect(reduceCloudUploads(jobs, { type: 'cancel-requested', id: 'other' })).toBe(jobs);
  });

  test('an enqueued file starts queued as new, under its folder', () => {
    const jobs = reduceCloudUploads(new Map(), {
      type: 'enqueued',
      id: 'j',
      name: 'a.png',
      folder: 'docs',
      at: 4_000,
    });
    expect(jobs.get('j')).toEqual({
      id: 'j',
      name: 'a.png',
      folder: 'docs',
      phase: { kind: 'queued', notBefore: 4_000, reason: 'new' },
    });
  });

  test('a page hide leaves a cancelling job to its create and ends the uploads that hold an id', () => {
    const jobs: CloudUploadJobs = new Map<string, CloudUploadJob>([
      ['c', { id: 'c', name: 'c.png', phase: cancelling }],
      ['n', { id: 'n', name: 'n.png', phase: creating }],
      ['w', { id: 'w', name: 'w.png', phase: waitingAfterCreate }],
    ]);
    const next = reduceCloudUploads(jobs, { type: 'page-hidden' });
    expect([...next.values()].map((job) => [job.id, job.phase])).toEqual([
      ['c', cancelling],
      ['n', creating],
      ['w', ended],
    ]);
  });

  test('a reconnect brings forward a create waiting after a refusal and keeps the mark that it was retrying', () => {
    const next = reduceCloudUploads(jobWith(waitingAfterRefusal), {
      type: 'reconnected',
      at: 2_000,
    });
    expect(next.get('j')?.phase).toEqual({ kind: 'waiting', retryAtMs: 2_000, wasRetrying: true });
  });

  test('a reconnect brings a waiting retry forward and leaves other jobs alone', () => {
    const jobs: CloudUploadJobs = new Map<string, CloudUploadJob>([
      ['w', { id: 'w', name: 'w.png', phase: waitingAfterCreate }],
      ['c', { id: 'c', name: 'c.png', phase: cancelling }],
    ]);
    const next = reduceCloudUploads(jobs, { type: 'reconnected', at: 2_000 });
    expect(next.get('w')?.phase).toEqual({ kind: 'waiting', retryAtMs: 2_000, upload });
    expect(next.get('c')).toBe(jobs.get('c'));
  });
});

describe('when a job leaves the queue', () => {
  const pendingPhases = {
    queued,
    creating,
    cancelling,
    uploading,
    completing,
    'waiting after create': waitingAfterCreate,
  };
  const settledPhases = { done, failed, cancelled, ended };
  const retire: CloudUploadEvent = { type: 'retired', id: 'j' };

  test.each(Object.entries(settledPhases))('a %s job is retired', (_name, phase) => {
    expect([...reduceCloudUploads(jobWith(phase), retire).keys()]).toEqual([]);
  });

  test.each(Object.entries(pendingPhases))('a %s job is not retired', (_name, phase) => {
    const jobs = jobWith(phase);
    expect(reduceCloudUploads(jobs, retire)).toBe(jobs);
  });

  const at = (entries: readonly [string, CloudUploadPhase][]): CloudUploadJobs =>
    new Map(entries.map(([id, phase]) => [id, { id, name: 'a.png', phase }]));
  const doneElsewhere: CloudUploadPhase = { ...done, path: 'docs/b.png' };

  test('a listing requested after a job finished retires that job, whatever path it holds', () => {
    const jobs = at([
      ['finished', { ...done, afterListing: 3 }],
      ['elsewhere', { ...doneElsewhere, afterListing: 1 }],
      ['later', { ...done, path: 'docs/c.png', afterListing: 4 }],
      ['sending', uploading],
      ['failed', failed],
    ]);
    const next = reduceCloudUploads(jobs, { type: 'listing-applied', request: 4 });
    expect([...next.keys()]).toEqual(['later', 'sending', 'failed']);
  });

  test('a listing requested before every finished job finished changes nothing', () => {
    const jobs = at([
      ['finished', { ...done, afterListing: 4 }],
      ['sending', uploading],
    ]);
    expect(reduceCloudUploads(jobs, { type: 'listing-applied', request: 4 })).toBe(jobs);
    expect(reduceCloudUploads(jobs, { type: 'listing-applied', request: 2 })).toBe(jobs);
  });

  test('a job created at a path a finished job holds takes that path over', () => {
    const jobs = at([
      ['finished', done],
      ['elsewhere', doneElsewhere],
      ['j', creating],
    ]);
    const next = reduceCloudUploads(jobs, events.created);
    expect([...next.keys()]).toEqual(['elsewhere', 'j']);
    expect(next.get('j')?.phase).toEqual(uploading);
  });

  test('a job that finishes at a path a finished job holds takes that path over', () => {
    const jobs = at([
      ['finished', done],
      ['j', creating],
    ]);
    const next = reduceCloudUploads(jobs, events.done);
    expect([...next.entries()].map(([id, job]) => [id, job.phase])).toEqual([['j', done]]);
  });
});

describe('what each phase counts as', () => {
  test.each<{
    readonly name: string;
    readonly phase: CloudUploadPhase;
    readonly active: boolean;
    readonly pending: boolean;
    readonly waitingRow: boolean;
    readonly retryingRow: boolean;
    readonly keptTabPath: boolean;
  }>([
    {
      name: 'queued',
      phase: queued,
      active: false,
      pending: true,
      waitingRow: false,
      retryingRow: false,
      keptTabPath: true,
    },
    {
      name: 'queued after a busy answer',
      phase: requeued,
      active: false,
      pending: true,
      waitingRow: true,
      retryingRow: true,
      keptTabPath: true,
    },
    {
      name: 'creating',
      phase: creating,
      active: true,
      pending: true,
      waitingRow: false,
      retryingRow: false,
      keptTabPath: true,
    },
    {
      name: 'creating again after a refusal',
      phase: creatingAgain,
      active: true,
      pending: true,
      waitingRow: true,
      retryingRow: true,
      keptTabPath: true,
    },
    {
      name: 'creating while backing off',
      phase: creatingBackingOff,
      active: true,
      pending: true,
      waitingRow: true,
      retryingRow: true,
      keptTabPath: true,
    },
    {
      name: 'cancelling',
      phase: cancelling,
      active: true,
      pending: false,
      waitingRow: false,
      retryingRow: false,
      keptTabPath: false,
    },
    {
      name: 'uploading',
      phase: uploading,
      active: true,
      pending: true,
      waitingRow: false,
      retryingRow: false,
      keptTabPath: true,
    },
    {
      name: 'uploading while backing off',
      phase: uploadingBackingOff,
      active: true,
      pending: true,
      waitingRow: true,
      retryingRow: true,
      keptTabPath: true,
    },
    {
      name: 'completing',
      phase: completing,
      active: true,
      pending: true,
      waitingRow: false,
      retryingRow: false,
      keptTabPath: true,
    },
    {
      name: 'waiting for the connection after a refusal',
      phase: waitingAfterRefusal,
      active: false,
      pending: true,
      waitingRow: true,
      retryingRow: false,
      keptTabPath: true,
    },
    {
      name: 'waiting',
      phase: waitingAfterCreate,
      active: false,
      pending: true,
      waitingRow: true,
      retryingRow: false,
      keptTabPath: true,
    },
    {
      name: 'done',
      phase: done,
      active: false,
      pending: false,
      waitingRow: false,
      retryingRow: false,
      keptTabPath: true,
    },
    {
      name: 'failed',
      phase: failed,
      active: false,
      pending: false,
      waitingRow: false,
      retryingRow: false,
      keptTabPath: false,
    },
    {
      name: 'cancelled',
      phase: cancelled,
      active: false,
      pending: false,
      waitingRow: false,
      retryingRow: false,
      keptTabPath: false,
    },
    {
      name: 'ended',
      phase: ended,
      active: false,
      pending: false,
      waitingRow: false,
      retryingRow: false,
      keptTabPath: false,
    },
  ])('$name', ({ phase, active, pending, waitingRow, retryingRow, keptTabPath }) => {
    const jobs = jobWith(phase);
    expect({
      active: isActiveUploadPhase(phase),
      pending: isPendingUploadPhase(phase),
      waitingRow: cloudUploadWaitingPaths(jobs).has('docs/a.png'),
      retryingRow: cloudUploadRetryingPaths(jobs).has('docs/a.png'),
      keptTabPath: cloudUploadOwnedPaths(jobs).has('docs/a.png'),
    }).toEqual({ active, pending, waitingRow, retryingRow, keptTabPath });
  });

  test('a finished upload holds the path it finished at, not the name it was sent under', () => {
    const jobs: CloudUploadJobs = new Map([
      ['j', { id: 'j', name: 'a.png', folder: 'docs', phase: { ...done, path: 'docs/a-1.png' } }],
    ]);
    expect([...cloudUploadOwnedPaths(jobs)]).toEqual(['docs/a-1.png']);
  });

  const rowsOf = (jobs: CloudUploadJobs) => ({
    retrying: [...cloudUploadRetryingPaths(jobs)],
    waiting: [...cloudUploadWaitingPaths(jobs)],
  });
  const stillRetrying = { retrying: ['docs/a.png'], waiting: ['docs/a.png'] };
  const noRow = { retrying: [], waiting: [] };

  test('two overlapping retry waits on a create keep the row retrying after the last one ends, until the server accepts the upload', () => {
    let jobs = jobWith(creating);
    jobs = reduceCloudUploads(jobs, events.retryWait);
    jobs = reduceCloudUploads(jobs, events.retryWait);
    jobs = reduceCloudUploads(jobs, events.retryWaitEnded);
    expect(rowsOf(jobs)).toEqual(stillRetrying);

    jobs = reduceCloudUploads(jobs, events.retryWaitEnded);
    expect(rowsOf(jobs)).toEqual(stillRetrying);

    jobs = reduceCloudUploads(jobs, events.created);
    expect(rowsOf(jobs)).toEqual(noRow);
  });

  test('a refused create stays retrying while it is sent again, and stops once its retries run out', () => {
    let jobs = jobWith(creating);
    jobs = reduceCloudUploads(jobs, events.retryWait);
    jobs = reduceCloudUploads(jobs, events.retryWaitEnded);
    expect(rowsOf(jobs)).toEqual(stillRetrying);

    jobs = reduceCloudUploads(
      jobs,
      settledWith({
        kind: 'failed',
        failure: { kind: 'stayed-busy', failure: { kind: 'unexpected', status: 503, body: '' } },
      }),
    );
    expect(rowsOf(jobs)).toEqual(noRow);
  });

  test('cancelling a refused create while it is sent again takes its row out of retrying', () => {
    let jobs = jobWith(creating);
    jobs = reduceCloudUploads(jobs, events.retryWait);
    jobs = reduceCloudUploads(jobs, events.retryWaitEnded);
    expect(rowsOf(jobs)).toEqual(stillRetrying);

    jobs = reduceCloudUploads(jobs, events.cancel);
    expect(rowsOf(jobs)).toEqual(noRow);
  });

  const waitingOnly = { retrying: [], waiting: ['docs/a.png'] };

  test('a refused create that loses the connection reads waiting, then retrying again once it is sent on reconnect, until the server accepts it', () => {
    let jobs = jobWith(creating);
    jobs = reduceCloudUploads(jobs, events.retryWait);
    jobs = reduceCloudUploads(jobs, events.retryWaitEnded);
    expect(rowsOf(jobs)).toEqual(stillRetrying);

    jobs = reduceCloudUploads(jobs, events.unreachable);
    expect(rowsOf(jobs)).toEqual(waitingOnly);

    jobs = reduceCloudUploads(jobs, { type: 'reconnected', at: 2_000 });
    expect(rowsOf(jobs)).toEqual(waitingOnly);

    jobs = reduceCloudUploads(jobs, events.started);
    expect(rowsOf(jobs)).toEqual(stillRetrying);

    jobs = reduceCloudUploads(jobs, events.created);
    expect(rowsOf(jobs)).toEqual(noRow);
  });

  test('a create that was never refused reads only waiting while offline and no row once it is sent on reconnect', () => {
    let jobs = jobWith(creating);
    jobs = reduceCloudUploads(jobs, events.unreachable);
    expect(rowsOf(jobs)).toEqual(waitingOnly);

    jobs = reduceCloudUploads(jobs, events.started);
    expect(rowsOf(jobs)).toEqual(noRow);
  });

  test('two overlapping retry waits after the server accepted the upload keep the row retrying only until the last one ends', () => {
    let jobs: CloudUploadJobs = new Map([
      [
        'j',
        {
          id: 'j',
          name: 'a.png',
          phase: {
            kind: 'uploading',
            uploadId: 'u1',
            path: 'docs/a.png',
            bytesSent: 0,
            totalBytes: 24,
          },
        },
      ],
    ]);
    jobs = reduceCloudUploads(jobs, { type: 'retry-wait', id: 'j' });
    jobs = reduceCloudUploads(jobs, { type: 'retry-wait', id: 'j' });
    jobs = reduceCloudUploads(jobs, { type: 'retry-wait-ended', id: 'j' });
    expect([...cloudUploadRetryingPaths(jobs)]).toEqual(['docs/a.png']);
    expect([...cloudUploadWaitingPaths(jobs)]).toEqual(['docs/a.png']);

    jobs = reduceCloudUploads(jobs, { type: 'retry-wait-ended', id: 'j' });
    expect([...cloudUploadRetryingPaths(jobs)]).toEqual([]);
    expect([...cloudUploadWaitingPaths(jobs)]).toEqual([]);
  });
});
