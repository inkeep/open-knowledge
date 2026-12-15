import { trace } from '@opentelemetry/api';
import {
  AlwaysOffSampler,
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { THREAD_RECOVERY_MACHINE } from '@/components/acp/thread-recovery-state';
import { TURN_REQUEST_MACHINE } from '@/components/acp/thread-turn-request-state';
import { ThreadMachineRunner, threadChannelRunner } from './thread-machine';
import { threadChannelTelemetry, threadMachineTelemetry } from './thread-machine-telemetry';

let exporter: InMemorySpanExporter;
let provider: BasicTracerProvider;

function useProvider(next: BasicTracerProvider): void {
  trace.disable();
  provider = next;
  trace.setGlobalTracerProvider(provider);
}

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  useProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await provider.shutdown();
  trace.disable();
});

async function finished(): Promise<ReadableSpan[]> {
  await provider.forceFlush();
  return exporter.getFinishedSpans();
}

function clock() {
  let now = 1_000;
  return {
    now: () => now,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

const transitions = (spans: ReadableSpan[]) =>
  spans
    .filter((span) => span.name.endsWith('.transition'))
    .map((span) => ({ name: span.name, attributes: span.attributes }));

describe('agent chat machine runner', () => {
  test('a move is applied at once, told to subscribers and exported as a transition span', async () => {
    const time = clock();
    const machine = new ThreadMachineRunner(
      THREAD_RECOVERY_MACHINE,
      threadMachineTelemetry('thread-a'),
      time.now,
    );
    const heard: string[] = [];
    machine.subscribe(() => heard.push(machine.snapshot().kind));

    time.tick(40);
    const retrying = machine.send({ kind: 'retry-requested' });
    expect(retrying).toEqual({ kind: 'retrying', attempt: 1 });
    expect(machine.snapshot()).toBe(retrying);
    time.tick(250);
    machine.send({ kind: 'retry-failed', attempt: 1, code: 'timeout', detail: 'timed out' });

    expect(heard).toEqual(['retrying', 'retry-failed']);
    expect(transitions(await finished())).toEqual([
      {
        name: 'ok.agent_thread.recovery.transition',
        attributes: { trigger: 'retry-requested', from: 'idle', to: 'retrying', durationMs: 40 },
      },
      {
        name: 'ok.agent_thread.recovery.transition',
        attributes: {
          trigger: 'retry-failed',
          from: 'retrying',
          to: 'retry-failed:timeout',
          durationMs: 250,
        },
      },
    ]);
  });

  test("one thread's machines share one trace that names the thread, apart from another thread's", async () => {
    const recordA = threadMachineTelemetry('thread-a');
    const recordB = threadMachineTelemetry('thread-b');
    new ThreadMachineRunner(THREAD_RECOVERY_MACHINE, recordA).send({ kind: 'retry-requested' });
    new ThreadMachineRunner(TURN_REQUEST_MACHINE, recordA).send({
      kind: 'stop-requested',
      turn: 1,
    });
    new ThreadMachineRunner(THREAD_RECOVERY_MACHINE, recordB).send({ kind: 'retry-requested' });

    const spans = await finished();
    const sessions = spans.filter((span) => span.name === 'ok.agent_thread.session');
    expect(sessions.map((span) => span.attributes['thread.id'])).toEqual(['thread-a', 'thread-b']);
    const traceOf = (name: string) =>
      spans.filter((span) => span.name === name).map((span) => span.spanContext().traceId);
    const [sessionA, sessionB] = sessions.map((span) => span.spanContext().traceId);
    expect(traceOf('ok.agent_thread.recovery.transition')).toEqual([sessionA, sessionB]);
    expect(traceOf('ok.agent_thread.turn_request.transition')).toEqual([sessionA]);
    expect(sessionA).not.toBe(sessionB);
  });

  test('a refused event answers null, leaves state and subscribers alone and is recorded by name', async () => {
    const machine = new ThreadMachineRunner(
      THREAD_RECOVERY_MACHINE,
      threadMachineTelemetry('thread-a'),
    );
    machine.send({ kind: 'retry-requested' });
    const before = machine.snapshot();
    const exported = [...(await finished())];
    const heard = vi.fn();
    machine.subscribe(heard);

    expect(machine.send({ kind: 'resume-requested', prompt: null })).toBeNull();
    expect(machine.send({ kind: 'retry-settled', attempt: 7 })).toBeNull();
    expect(machine.snapshot()).toBe(before);
    expect(heard).not.toHaveBeenCalled();

    const added = (await finished()).slice(exported.length);
    expect(added.map((span) => ({ name: span.name, attributes: span.attributes }))).toEqual([
      {
        name: 'ok.agent_thread.recovery.refusal',
        attributes: {
          trigger: 'resume-requested',
          state: 'retrying',
          refusal: 'recovery-in-flight',
        },
      },
      {
        name: 'ok.agent_thread.recovery.refusal',
        attributes: { trigger: 'retry-settled', state: 'retrying', refusal: 'stale-attempt' },
      },
    ]);
    const sessionTrace = exported.find((span) => span.name === 'ok.agent_thread.session');
    expect(added.map((span) => span.spanContext().traceId)).toEqual([
      sessionTrace?.spanContext().traceId,
      sessionTrace?.spanContext().traceId,
    ]);
  });

  test('an event that leaves the state as it is answers the current state quietly', async () => {
    const machine = new ThreadMachineRunner(
      THREAD_RECOVERY_MACHINE,
      threadMachineTelemetry('thread-a'),
    );
    const heard = vi.fn();
    machine.subscribe(heard);

    expect(machine.send({ kind: 'retry-withdrawn' })).toBe(machine.snapshot());
    expect(heard).not.toHaveBeenCalled();
    expect(await finished()).toEqual([]);
  });

  test('with no recording tracer, transitions still apply and nothing is exported', async () => {
    useProvider(
      new BasicTracerProvider({
        sampler: new AlwaysOffSampler(),
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      }),
    );
    const machine = new ThreadMachineRunner(
      THREAD_RECOVERY_MACHINE,
      threadMachineTelemetry('thread-a'),
    );

    expect(machine.send({ kind: 'retry-requested' })).toEqual({ kind: 'retrying', attempt: 1 });
    expect(await finished()).toEqual([]);
  });

  test('an injected tracer throw does not escape send', () => {
    vi.spyOn(trace, 'getTracer').mockImplementation(() => {
      throw new Error('otel provider fault');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const machine = new ThreadMachineRunner(
      THREAD_RECOVERY_MACHINE,
      threadMachineTelemetry('thread-a'),
    );

    expect(machine.send({ kind: 'retry-requested' })).toEqual({ kind: 'retrying', attempt: 1 });
  });

  test('channel transitions and request endings share one client trace that names no thread', async () => {
    const telemetry = threadChannelTelemetry();
    const channel = threadChannelRunner(telemetry);
    channel.send({ kind: 'socket-created', hurried: true });
    telemetry.requestEnded({ request: 'resume', ending: 'channel-dropped', durationMs: 900 });
    telemetry.requestEnded({
      request: 'retry',
      ending: 'refused',
      durationMs: 40,
      code: 'not-ready',
      reason: 'retrying',
    });

    const spans = await finished();
    const sessions = spans.filter((span) => span.name === 'ok.agent_thread.client_session');
    expect(sessions.map((span) => span.attributes)).toEqual([{}]);
    expect(
      spans
        .filter((span) => span.name !== 'ok.agent_thread.client_session')
        .map((span) => ({
          name: span.name,
          attributes: span.attributes,
          traceId: span.spanContext().traceId,
        })),
    ).toEqual([
      {
        name: 'ok.agent_thread.channel.transition',
        attributes: {
          trigger: 'socket-created',
          from: 'idle',
          to: 'connecting',
          durationMs: expect.any(Number),
        },
        traceId: sessions[0]?.spanContext().traceId,
      },
      {
        name: 'ok.agent_thread.pending_request.transition',
        attributes: { trigger: 'resume', from: 'waiting', to: 'channel-dropped', durationMs: 900 },
        traceId: sessions[0]?.spanContext().traceId,
      },
      {
        name: 'ok.agent_thread.pending_request.transition',
        attributes: {
          trigger: 'retry',
          from: 'waiting',
          to: 'refused:not-ready:retrying',
          durationMs: 40,
        },
        traceId: sessions[0]?.spanContext().traceId,
      },
    ]);
  });
});
