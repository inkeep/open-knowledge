import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  ACCOUNT_DELETION_TRANSITION_SPAN,
  CLOSED_TRACKED_ACCOUNT_DELETION,
  trackAccountDeletionTransitions,
  transitionTrackedAccountDeletion,
} from './account-deletion-telemetry';

let exporter: InMemorySpanExporter;
let provider: BasicTracerProvider;

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.disable();
  trace.setGlobalTracerProvider(provider);
});

afterEach(async () => {
  await provider.shutdown();
  trace.disable();
});

async function transitionSpans(): Promise<ReadableSpan[]> {
  await provider.forceFlush();
  return exporter
    .getFinishedSpans()
    .filter((span) => span.name === ACCOUNT_DELETION_TRANSITION_SPAN);
}

async function transitions(): Promise<ReadableSpan['attributes'][]> {
  return (await transitionSpans()).map((span) => span.attributes);
}

function clock(...times: number[]) {
  let index = 0;
  return () => times[Math.min(index++, times.length - 1)] ?? 0;
}

test('each change of state emits one span naming the trigger, both states and the time spent', async () => {
  const tracker = trackAccountDeletionTransitions(clock(0, 40, 1_240));

  tracker.enter('reviewing', { kind: 'opened', at: 1 });
  tracker.enter('reviewing:sending-code', { kind: 'code-requested' });

  expect(await transitions()).toEqual([
    { trigger: 'opened', from: 'closed', to: 'reviewing', durationMs: 40 },
    {
      trigger: 'code-requested',
      from: 'reviewing',
      to: 'reviewing:sending-code',
      durationMs: 1_200,
    },
  ]);
});

test('an answer names its outcome kind and nothing it carries', async () => {
  const tracker = trackAccountDeletionTransitions(clock(0, 1, 2));
  tracker.enter('entering:deleting', { kind: 'deletion-requested' });

  tracker.enter('reviewing', {
    kind: 'deletion-answered',
    outcome: {
      kind: 'changed',
      preview: {
        digest: 'digest',
        email: 'jane@example.com',
        deleteAfter: '2026-12-14T12:00:00.000Z',
        blockers: [],
        personalWorkspaces: [],
        deletedBrains: [],
        leavingWorkspaces: [],
        billingContactWorkspaces: [],
      },
    },
  });

  const [, answered] = await transitions();
  expect(answered).toEqual({
    trigger: 'deletion-answered',
    outcome: 'changed',
    from: 'entering:deleting',
    to: 'reviewing',
    durationMs: 1,
  });
  expect(JSON.stringify(answered)).not.toContain('jane@example.com');
});

test('an event that leaves the state where it was emits nothing', async () => {
  const tracker = trackAccountDeletionTransitions(clock(0, 1, 2, 3));
  tracker.enter('entering', { kind: 'continued', reviewed: { email: 'a', digest: 'b' } });

  tracker.enter('entering', { kind: 'code-typed', value: '1' });

  expect((await transitions()).map(({ trigger }) => trigger)).toEqual(['continued']);
});

test('one opening of the dialog is one trace, and the next opening starts another', async () => {
  const tracker = trackAccountDeletionTransitions(clock(0, 1, 2, 3, 4));
  tracker.enter('reviewing', { kind: 'opened', at: 1 });
  tracker.enter('closed', { kind: 'dismissed' });
  tracker.enter('reviewing', { kind: 'opened', at: 2 });

  const traces = (await transitionSpans()).map((span) => span.spanContext().traceId);
  expect(traces[0]).toBe(traces[1]);
  expect(traces[2]).not.toBe(traces[0]);
});

test('leaving the page with the dialog open closes it as unmounted', async () => {
  const tracker = trackAccountDeletionTransitions(clock(0, 10, 25));
  tracker.enter('entering', { kind: 'continued', reviewed: { email: 'a', digest: 'b' } });

  tracker.unmounted();
  tracker.unmounted();

  expect((await transitions()).at(-1)).toEqual({
    trigger: 'unmounted',
    from: 'entering',
    to: 'closed',
    durationMs: 15,
  });
  expect(await transitions()).toHaveLength(2);
});

test('the tracked reducer names the event that changed the label and keeps it until the next change', () => {
  const opened = { kind: 'opened', at: 1 } as const;
  const reviewing = transitionTrackedAccountDeletion(CLOSED_TRACKED_ACCOUNT_DELETION, opened);
  expect(reviewing).toMatchObject({ label: 'reviewing', cause: opened });

  const requested = { kind: 'code-requested' } as const;
  const sending = transitionTrackedAccountDeletion(reviewing, requested);
  expect(sending).toMatchObject({ label: 'reviewing:sending-code', cause: requested });

  expect(transitionTrackedAccountDeletion(sending, { kind: 'code-requested' })).toBe(sending);
  const typed = transitionTrackedAccountDeletion(reviewing, { kind: 'code-typed', value: '1' });
  expect(typed.cause).toBe(opened);
  expect(typed.state).not.toBe(reviewing.state);
});
