import { CLOUD_COMMENTS_TRACE_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { type Span, type Tracer, trace } from '@opentelemetry/api';
import {
  AlwaysOffSampler,
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SamplingDecision,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

type Telemetry = typeof import('./transition-telemetry');

let exporter: InMemorySpanExporter;
let provider: BasicTracerProvider;
let announced: string[];
let observers: FakeObserver[];

class FakeObserver {
  static supportedEntryTypes: readonly string[] = ['long-animation-frame', 'longtask'];
  observed: string | null = null;
  constructor(readonly callback: (list: { getEntries(): PerformanceEntry[] }) => void) {
    observers.push(this);
  }
  observe({ type }: { type: string }): void {
    this.observed = type;
  }
  disconnect(): void {
    this.observed = null;
  }
  deliver(...entries: object[]): void {
    this.callback({ getEntries: () => entries as PerformanceEntry[] });
  }
}

function frame(startTime: number, duration: number, extra: Record<string, unknown> = {}) {
  return { entryType: 'long-animation-frame', name: 'frame', startTime, duration, ...extra };
}

function useProvider(next: BasicTracerProvider): void {
  trace.disable();
  provider = next;
  trace.setGlobalTracerProvider(provider);
}

async function load(): Promise<Telemetry> {
  vi.resetModules();
  return import('./transition-telemetry');
}

async function finished(): Promise<ReadableSpan[]> {
  await provider.forceFlush();
  return exporter.getFinishedSpans();
}

const named = (spans: ReadableSpan[], name: string) => spans.filter((span) => span.name === name);
const step = { trigger: 'derived', from: 'opened', to: 'ready', durationMs: 5 } as const;

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  announced = [];
  observers = [];
  useProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
  const page = new EventTarget();
  page.addEventListener(CLOUD_COMMENTS_TRACE_EVENT, (event) => {
    announced.push((event as CustomEvent<{ traceId: string }>).detail.traceId);
  });
  vi.stubGlobal('window', page);
  vi.stubGlobal('PerformanceObserver', FakeObserver);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await provider.shutdown();
  trace.disable();
});

test('each change of state emits one span naming the machine, the trigger, both states and the time spent', async () => {
  const { trackCommentsTransitions } = await load();
  let now = 100;
  const tracker = trackCommentsTransitions<'waiting' | 'ready', 'derived'>(
    'panel_readiness',
    'opened',
    () => now,
  );
  now = 130;
  tracker.enter('waiting', 'derived');
  now = 1_130;
  tracker.enter('ready', 'derived');

  const transitions = named(await finished(), 'ok.comments.panel_readiness.transition');
  expect(transitions.map((span) => span.attributes)).toEqual([
    { from: 'opened', to: 'waiting', trigger: 'derived', durationMs: 30 },
    { from: 'waiting', to: 'ready', trigger: 'derived', durationMs: 1_000 },
  ]);
});

test('re-entering the current state emits nothing', async () => {
  const { trackCommentsTransitions } = await load();
  const tracker = trackCommentsTransitions<'waiting', 'derived'>(
    'panel_readiness',
    'waiting',
    () => 0,
  );
  tracker.enter('waiting', 'derived');
  expect(await finished()).toEqual([]);
  expect(announced).toEqual([]);
});

test("every comments span of a page lands in one trace, and the page's bug report is told its id", async () => {
  const { recordCommentsTransition } = await load();
  recordCommentsTransition('principal', step);
  recordCommentsTransition('thread_list', step);
  recordCommentsTransition('panel_readiness', step);

  const spans = await finished();
  const sessions = named(spans, 'ok.comments.session');
  expect(sessions).toHaveLength(1);
  const traceId = sessions[0]?.spanContext().traceId;
  const transitions = spans.filter((span) => span.name.endsWith('.transition'));
  expect(transitions.map((span) => span.name)).toEqual([
    'ok.comments.principal.transition',
    'ok.comments.thread_list.transition',
    'ok.comments.panel_readiness.transition',
  ]);
  for (const span of transitions) {
    expect(span.spanContext().traceId).toBe(traceId);
    expect(span.parentSpanContext?.spanId).toBe(sessions[0]?.spanContext().spanId);
  }
  expect(announced).toEqual([traceId, traceId, traceId]);
});

test('a page that records nothing yet announces no trace, and its first recorded span opens one', async () => {
  const { recordCommentsTransition } = await load();
  useProvider(
    new BasicTracerProvider({
      sampler: new AlwaysOffSampler(),
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    }),
  );
  recordCommentsTransition('principal', step);
  expect(await finished()).toEqual([]);
  expect(announced).toEqual([]);
  expect(observers).toEqual([]);

  useProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
  recordCommentsTransition('thread_list', step);
  const spans = await finished();
  const [session] = named(spans, 'ok.comments.session');
  expect(session).toBeDefined();
  expect(named(spans, 'ok.comments.thread_list.transition')[0]?.spanContext().traceId).toBe(
    session?.spanContext().traceId,
  );
  expect(announced).toEqual([session?.spanContext().traceId]);
});

test('long frames in the ten seconds after a transition are recorded in the comments trace with what blocked them', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  const { recordCommentsTransition } = await load();
  recordCommentsTransition('thread_list', {
    trigger: 'settled',
    from: 'loading',
    to: 'ready',
    durationMs: 900,
  });
  const [observer] = observers;
  expect(observer?.observed).toBe('long-animation-frame');
  observer?.deliver(
    frame(1_200, 420.4, {
      blockingDuration: 370,
      scripts: [
        {
          duration: 80,
          invokerType: 'event-listener',
          sourceFunctionName: 'a',
          forcedStyleAndLayoutDuration: 10,
        },
        {
          duration: 300,
          invokerType: 'resolve-promise',
          sourceFunctionName: 'refresh',
          forcedStyleAndLayoutDuration: 120,
        },
      ],
    }),
  );

  const spans = await finished();
  const [session] = named(spans, 'ok.comments.session');
  const [longFrame] = named(spans, 'ok.comments.long_frame');
  expect(longFrame?.spanContext().traceId).toBe(session?.spanContext().traceId);
  expect(longFrame?.attributes).toEqual({
    armedBy: 'thread_list',
    entryType: 'long-animation-frame',
    durationMs: 420,
    blockingMs: 370,
    layoutMs: 130,
    'script.durationMs': 300,
    'script.invokerType': 'resolve-promise',
    'script.function': 'refresh',
  });
});

test('a long task, where long animation frames are not supported, is recorded with its blocking time', async () => {
  FakeObserver.supportedEntryTypes = ['longtask'];
  try {
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const { recordCommentsTransition } = await load();
    recordCommentsTransition('principal', step);
    expect(observers[0]?.observed).toBe('longtask');
    observers[0]?.deliver({ entryType: 'longtask', name: 'self', startTime: 1_500, duration: 230 });
    const [longFrame] = named(await finished(), 'ok.comments.long_frame');
    expect(longFrame?.attributes).toEqual({
      armedBy: 'principal',
      entryType: 'longtask',
      durationMs: 230,
      blockingMs: 180,
      layoutMs: 0,
    });
  } finally {
    FakeObserver.supportedEntryTypes = ['long-animation-frame', 'longtask'];
  }
});

test('the long-frame watch ends at the first frame past its window, and a later transition starts a new one', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
  const { recordCommentsTransition } = await load();
  recordCommentsTransition('principal', step);
  recordCommentsTransition('principal', step);
  expect(observers).toHaveLength(1);
  observers[0]?.deliver(frame(11_001, 90));
  expect(observers[0]?.observed).toBeNull();
  expect(named(await finished(), 'ok.comments.long_frame')).toEqual([]);

  now.mockReturnValue(20_000);
  recordCommentsTransition('principal', step);
  expect(observers).toHaveLength(2);
  expect(observers[1]?.observed).toBe('long-animation-frame');
});

test('when the page stops recording, it stops announcing and watching, and its next recorded span opens a new trace', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  let recording = true;
  useProvider(
    new BasicTracerProvider({
      sampler: {
        shouldSample: () => ({
          decision: recording ? SamplingDecision.RECORD_AND_SAMPLED : SamplingDecision.NOT_RECORD,
        }),
        toString: () => 'SignedInSampler',
      },
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    }),
  );
  const { recordCommentsTransition } = await load();
  recordCommentsTransition('principal', step);
  const [first] = announced;
  expect(observers[0]?.observed).toBe('long-animation-frame');

  recording = false;
  recordCommentsTransition('principal', step);
  expect(announced).toEqual([first]);
  expect(observers[0]?.observed).toBeNull();
  expect(observers).toHaveLength(1);

  recording = true;
  recordCommentsTransition('thread_list', step);
  expect(announced).toHaveLength(2);
  expect(announced[1]).not.toBe(first);
  const sessions = named(await finished(), 'ok.comments.session');
  expect(sessions.map((span) => span.spanContext().traceId)).toEqual([first, announced[1]]);
});

test('a transition inside the watch window extends it and names its machine, and one after it ends opens a fresh watch', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
  const { recordCommentsTransition } = await load();
  recordCommentsTransition('principal', step);
  observers[0]?.deliver(...Array.from({ length: 29 }, (_, index) => frame(1_100 + index, 60)));
  now.mockReturnValue(9_000);
  recordCommentsTransition('thread_list', step);
  expect(observers).toHaveLength(1);
  observers[0]?.deliver(frame(15_000, 80));
  const frames = named(await finished(), 'ok.comments.long_frame');
  expect(frames).toHaveLength(30);
  expect(frames.at(-1)?.attributes.armedBy).toBe('thread_list');
  expect(observers[0]?.observed).toBeNull();

  now.mockReturnValue(30_000);
  recordCommentsTransition('principal', step);
  expect(observers).toHaveLength(2);
  observers[1]?.deliver(...Array.from({ length: 30 }, (_, index) => frame(30_100 + index, 60)));
  expect(named(await finished(), 'ok.comments.long_frame')).toHaveLength(60);
});

test('a watch whose window passed with no long frame does not carry its spent budget into the next one', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
  const { recordCommentsTransition } = await load();
  recordCommentsTransition('principal', step);
  observers[0]?.deliver(...Array.from({ length: 29 }, (_, index) => frame(1_100 + index, 60)));
  now.mockReturnValue(60_000);
  recordCommentsTransition('thread_list', step);
  expect(observers[0]?.observed).toBeNull();
  expect(observers).toHaveLength(2);
  observers[1]?.deliver(...Array.from({ length: 30 }, (_, index) => frame(60_100 + index, 60)));
  const frames = named(await finished(), 'ok.comments.long_frame');
  expect(frames.filter((span) => span.attributes.armedBy === 'thread_list')).toHaveLength(30);
});

test('a comments trace holds at most two thousand spans, then the page announces a new one', async () => {
  FakeObserver.supportedEntryTypes = ['mark'];
  try {
    const { recordCommentsTransition } = await load();
    for (let index = 0; index < 2_000; index++) recordCommentsTransition('principal', step);
    const spans = await finished();
    const sessions = named(spans, 'ok.comments.session');
    expect(sessions).toHaveLength(2);
    const [first, second] = sessions.map((span) => span.spanContext().traceId);
    expect(spans.filter((span) => span.spanContext().traceId === first)).toHaveLength(2_000);
    expect(new Set(announced)).toEqual(new Set([first, second]));
    expect(announced.at(-1)).toBe(second);
  } finally {
    FakeObserver.supportedEntryTypes = ['long-animation-frame', 'longtask'];
  }
});

test('a burst of long frames records at most thirty, and the spent watch does not restart until its window ends', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
  const { recordCommentsTransition } = await load();
  recordCommentsTransition('thread_list', step);
  observers[0]?.deliver(...Array.from({ length: 40 }, (_, index) => frame(1_100 + index, 60)));
  expect(named(await finished(), 'ok.comments.long_frame')).toHaveLength(30);
  expect(observers[0]?.observed).toBeNull();

  recordCommentsTransition('thread_list', step);
  expect(observers).toHaveLength(1);
  now.mockReturnValue(11_001);
  recordCommentsTransition('thread_list', step);
  expect(observers).toHaveLength(2);
});

test('a browser with neither long-frame entry type records transitions without a watch', async () => {
  FakeObserver.supportedEntryTypes = ['mark'];
  try {
    const { recordCommentsTransition } = await load();
    recordCommentsTransition('principal', step);
    expect(observers).toEqual([]);
    expect(named(await finished(), 'ok.comments.principal.transition')).toHaveLength(1);
  } finally {
    FakeObserver.supportedEntryTypes = ['long-animation-frame', 'longtask'];
  }
});

test('a tracer fault does not escape the machine that reports through it', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(trace, 'getTracer').mockReturnValue({
    startSpan: (): Span => {
      throw new Error('otel provider fault');
    },
  } as unknown as Tracer);
  const { trackCommentsTransitions } = await load();
  const tracker = trackCommentsTransitions<'ready', 'derived'>(
    'panel_readiness',
    'opened',
    () => 0,
  );
  expect(() => tracker.enter('ready', 'derived')).not.toThrow();
});
