import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCREEN_RECORDING_CAPTURE } from './bug-report-recorder.ts';
import {
  RECORDING_PERFORMANCE_CAPTURE,
  type RecordingPerformance,
  type RecordingPerformanceOptions,
  type RecordingProfile,
  recordingProfileToCpuProfile,
  startRecordingPerformance,
  summarizeRecordingPerformance,
} from './recording-performance.ts';

const ORIGIN = 'https://app.example.test';
const STARTED_AT = Date.UTC(2026, 11, 4, 9, 0, 0);
const CLOCK_ORIGIN = 50_000;

interface Trace {
  resources: string[];
  frames: { name: string; resourceId?: number; line?: number; column?: number }[];
  stacks: { frameId: number; parentId?: number }[];
  samples: { timestamp: number; stackId?: number }[];
}

class FakeDocument {
  visibilityState: 'visible' | 'hidden' = 'visible';
  readonly listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }
  setVisibility(state: 'visible' | 'hidden') {
    this.visibilityState = state;
    for (const listener of this.listeners.get('visibilitychange') ?? []) listener();
  }
}

class FakePerformanceObserver {
  static supportedEntryTypes: readonly string[] = ['long-animation-frame'];
  static readonly instances: FakePerformanceObserver[] = [];
  observing = false;
  queued: unknown[] = [];
  constructor(readonly callback: (list: { getEntries(): unknown[] }) => void) {
    FakePerformanceObserver.instances.push(this);
  }
  queue(entries: unknown[]) {
    if (this.observing) this.queued.push(...entries);
  }
  takeRecords() {
    const records = this.queued;
    this.queued = [];
    return records;
  }
  observe(init: { type: string }) {
    this.observing = init.type === 'long-animation-frame';
  }
  disconnect() {
    this.observing = false;
    this.queued = [];
  }
  emit(entries: unknown[]) {
    if (this.observing) this.callback({ getEntries: () => entries });
  }
}

const profiling: {
  mode: 'allowed' | 'blocked' | 'missing';
  trace: Trace;
  stop: () => Promise<Trace>;
  inits: { sampleInterval: number; maxBufferSize: number }[];
} = {
  mode: 'allowed',
  trace: { resources: [], frames: [], stacks: [], samples: [] },
  stop: () => Promise.resolve(profiling.trace),
  inits: [],
};

class FakeProfiler {
  readonly sampleInterval: number;
  constructor(init: { sampleInterval: number; maxBufferSize: number }) {
    if (profiling.mode === 'blocked')
      throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' });
    profiling.inits.push(init);
    this.sampleInterval = 16;
  }
  stop() {
    return profiling.stop();
  }
}

const screen = {
  now: CLOCK_ORIGIN,
  next: 1,
  pending: new Map<number, (time: number) => void>(),
  paint(time: number) {
    screen.now = time;
    const callbacks = [...screen.pending.values()];
    screen.pending.clear();
    for (const callback of callbacks) callback(time);
  },
};

let page: FakeDocument;

function options(
  overrides: Partial<RecordingPerformanceOptions> = {},
): RecordingPerformanceOptions {
  return {
    ...RECORDING_PERFORMANCE_CAPTURE,
    startedAt: STARTED_AT,
    origin: ORIGIN,
    maxBytes: 256 * 1024,
    ...overrides,
  };
}

function browserGlobals() {
  return {
    performance: { now: () => screen.now },
    requestAnimationFrame: (callback: (time: number) => void) => {
      const id = screen.next++;
      screen.pending.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      screen.pending.delete(id);
    },
    document: page,
    PerformanceObserver: FakePerformanceObserver,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(STARTED_AT);
  screen.now = CLOCK_ORIGIN;
  screen.next = 1;
  screen.pending.clear();
  page = new FakeDocument();
  FakePerformanceObserver.supportedEntryTypes = ['long-animation-frame'];
  FakePerformanceObserver.instances.length = 0;
  profiling.mode = 'allowed';
  profiling.trace = { resources: [], frames: [], stacks: [], samples: [] };
  profiling.stop = () => Promise.resolve(profiling.trace);
  profiling.inits = [];
  for (const [name, value] of Object.entries(browserGlobals())) vi.stubGlobal(name, value);
  vi.stubGlobal('Profiler', FakeProfiler);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function paintEvery(intervals: readonly number[]) {
  let time = screen.now;
  for (const interval of intervals) {
    time += interval;
    screen.paint(time);
  }
}

function longFrame(startTime: number, duration: number, scripts: unknown[] = []) {
  return {
    entryType: 'long-animation-frame',
    startTime: CLOCK_ORIGIN + startTime,
    duration,
    blockingDuration: Math.max(0, duration - 50),
    renderStart: CLOCK_ORIGIN + startTime + duration - 5,
    styleAndLayoutStart: CLOCK_ORIGIN + startTime + duration - 3,
    firstUIEventTimestamp: 0,
    scripts,
  };
}

describe('startRecordingPerformance', () => {
  it('times every animation frame from the recording start', async () => {
    const capture = startRecordingPerformance(options());
    paintEvery([16.7, 16.6, 50.1, 16.7]);

    const result = await capture.stop();

    expect(result.format).toBe('ok-recording-performance/1');
    expect(result.startedAt).toBe(STARTED_AT);
    expect(result.animationFrames).toEqual({
      runs: [{ at: 16.7, intervals: [16.6, 50.1, 16.7] }],
      omitted: 0,
    });
  });

  it('starts a new run after the page was hidden, so no interval spans hidden time', async () => {
    const capture = startRecordingPerformance(options());
    paintEvery([16, 16]);
    page.setVisibility('hidden');
    screen.now += 5000;
    page.setVisibility('visible');
    paintEvery([0, 16]);

    const result = await capture.stop();

    expect(result.animationFrames.runs).toEqual([
      { at: 16, intervals: [16] },
      { at: 5032, intervals: [16] },
    ]);
  });

  it('counts frames past the cap as omitted', async () => {
    const capture = startRecordingPerformance(options({ maxAnimationFrames: 2 }));
    paintEvery([16, 16, 16, 16, 16]);

    const result = await capture.stop();

    expect(result.animationFrames).toEqual({ runs: [{ at: 16, intervals: [16, 16] }], omitted: 2 });
  });

  it('stops timing frames and observing once stopped, and returns the same result again', async () => {
    const capture = startRecordingPerformance(options());
    paintEvery([16]);

    const first = capture.stop();
    paintEvery([16, 16]);
    FakePerformanceObserver.instances[0]?.emit([longFrame(40, 120)]);

    expect(capture.stop()).toBe(first);
    expect(screen.pending.size).toBe(0);
    expect(page.listeners.get('visibilitychange')?.size).toBe(0);
    const result = await first;
    expect(result.animationFrames.runs).toEqual([{ at: 16, intervals: [] }]);
    expect(result.longAnimationFrames.entries).toEqual([]);
  });

  it('keeps long animation frames with their script timings, without element ids, page text or query strings', async () => {
    const capture = startRecordingPerformance(options());
    FakePerformanceObserver.instances[0]?.emit([
      longFrame(100, 180, [
        {
          startTime: CLOCK_ORIGIN + 101,
          duration: 120.04,
          invokerType: 'event-listener',
          invoker: 'DIV#heading-quarterly-plan.onscroll',
          sourceURL: `${ORIGIN}/assets/index-abc.js?v=1#frag`,
          sourceFunctionName: 'update',
          sourceCharPosition: 4567,
          forcedStyleAndLayoutDuration: 31.26,
          pauseDuration: 0,
        },
        {
          startTime: CLOCK_ORIGIN + 230,
          duration: 40,
          invokerType: 'classic-script',
          invoker: 'https://cdn.example.com/lib.js?token=secret',
          sourceURL: 'https://cdn.example.com/lib.js?token=secret',
          sourceFunctionName: '',
          sourceCharPosition: -1,
        },
        {
          startTime: CLOCK_ORIGIN + 250,
          duration: 10,
          invokerType: 'user-callback',
          invoker: 'Window.requestAnimationFrame',
          sourceURL: 'data:text/javascript,alert("draft title")',
        },
        {
          startTime: CLOCK_ORIGIN + 262,
          duration: 4,
          invokerType: 'event-listener',
          invoker: 'BUTTON.onclick',
        },
      ]),
    ]);

    const result = await capture.stop();

    expect(result.longAnimationFrames).toEqual({
      entries: [
        {
          at: 100,
          duration: 180,
          blocking: 130,
          renderStart: 275,
          styleAndLayoutStart: 277,
          scripts: [
            {
              at: 101,
              duration: 120,
              invokerType: 'event-listener',
              invoker: 'onscroll',
              source: '/assets/index-abc.js',
              function: 'update',
              position: 4567,
              forcedStyleAndLayout: 31.3,
              pause: 0,
            },
            {
              at: 230,
              duration: 40,
              invokerType: 'classic-script',
              invoker: 'https://cdn.example.com/lib.js',
              source: 'https://cdn.example.com/lib.js',
              forcedStyleAndLayout: 0,
              pause: 0,
            },
            {
              at: 250,
              duration: 10,
              invokerType: 'user-callback',
              invoker: 'Window.requestAnimationFrame',
              source: 'data:',
              forcedStyleAndLayout: 0,
              pause: 0,
            },
            {
              at: 262,
              duration: 4,
              invokerType: 'event-listener',
              invoker: 'onclick',
              forcedStyleAndLayout: 0,
              pause: 0,
            },
          ],
        },
      ],
      omitted: 0,
      measured: true,
    });
  });

  it('keeps the longest frames, and the longest scripts in each, when there are too many', async () => {
    const capture = startRecordingPerformance(
      options({ maxLongAnimationFrames: 2, maxScriptsPerFrame: 1 }),
    );
    const script = (startTime: number, duration: number) => ({
      startTime: CLOCK_ORIGIN + startTime,
      duration,
      invokerType: 'user-callback',
    });
    FakePerformanceObserver.instances[0]?.emit([
      longFrame(0, 60),
      longFrame(100, 300, [script(100, 20), script(150, 200)]),
      longFrame(500, 55),
      longFrame(700, 90),
      longFrame(900, 51),
      longFrame(1000, 52),
    ]);

    const result = await capture.stop();

    expect(result.longAnimationFrames.omitted).toBe(4);
    expect(
      result.longAnimationFrames.entries.map(({ at, duration, scripts }) => ({
        at,
        duration,
        scripts: scripts.map((entry) => entry.duration),
      })),
    ).toEqual([
      { at: 100, duration: 300, scripts: [200] },
      { at: 700, duration: 90, scripts: [] },
    ]);
  });

  it('keeps a long frame the browser had queued but not yet delivered when stopped', async () => {
    const capture = startRecordingPerformance(options());
    FakePerformanceObserver.instances[0]?.queue([longFrame(900, 140)]);

    const result = await capture.stop();

    expect(
      result.longAnimationFrames.entries.map(({ at, duration }) => ({ at, duration })),
    ).toEqual([{ at: 900, duration: 140 }]);
  });

  it('trims long frames, then the oldest frame timing, to fit the byte budget', async () => {
    vi.stubGlobal('Profiler', undefined);
    const capture = startRecordingPerformance(options({ maxBytes: 900 }));
    paintEvery(Array.from({ length: 200 }, () => 16.7));
    FakePerformanceObserver.instances[0]?.emit([longFrame(100, 60), longFrame(400, 300)]);

    const result = await capture.stop();

    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(900);
    expect(result.longAnimationFrames.omitted).toBe(2);
    const run = result.animationFrames.runs[0];
    expect(result.animationFrames.omitted).toBeGreaterThan(0);
    expect(run?.intervals.length).toBe(199 - result.animationFrames.omitted);
    expect(run?.at).toBeCloseTo(16.7 * (1 + result.animationFrames.omitted), 0);
  });

  it('drops the shortest long frames first when the byte budget has room for only some', async () => {
    vi.stubGlobal('Profiler', undefined);
    const frames = [longFrame(100, 60), longFrame(400, 300), longFrame(900, 120)];
    const full = startRecordingPerformance(options());
    FakePerformanceObserver.instances.at(-1)?.emit(frames);
    const everything = await full.stop();
    const [, longest] = everything.longAnimationFrames.entries;
    const onlyLongest = {
      ...everything,
      longAnimationFrames: { measured: true, entries: [longest], omitted: 2 },
    };
    const maxBytes = new TextEncoder().encode(JSON.stringify(onlyLongest)).byteLength;

    const capture = startRecordingPerformance(options({ maxBytes }));
    FakePerformanceObserver.instances.at(-1)?.emit(frames);
    const result = await capture.stop();

    expect(longest?.duration).toBe(300);
    expect(result.longAnimationFrames).toEqual(onlyLongest.longAnimationFrames);
  });

  it('stays within the byte budget whatever profiler outcome it reports', async () => {
    vi.stubGlobal('Profiler', undefined);
    const over: number[] = [];
    for (let maxBytes = 300; maxBytes <= 1200; maxBytes += 1) {
      const capture = startRecordingPerformance(options({ maxBytes }));
      paintEvery(Array.from({ length: 40 }, () => 16.7));
      FakePerformanceObserver.instances.at(-1)?.emit([longFrame(100, 60), longFrame(400, 300)]);
      const result = await capture.stop();
      expect(result.profiler).toBe('unsupported');
      if (new TextEncoder().encode(JSON.stringify(result)).byteLength > maxBytes)
        over.push(maxBytes);
    }

    expect(over).toEqual([]);
  });

  it('records a sampled profile of the page code, timed from the recording start', async () => {
    profiling.trace = {
      resources: [`${ORIGIN}/assets/index-abc.js?v=1`, 'https://cdn.example.com/lib.js'],
      frames: [
        { name: 'scroll', resourceId: 0, line: 1, column: 100 },
        { name: 'layout', resourceId: 0, line: 1, column: 900 },
        { name: 'unused', resourceId: 1, line: 3, column: 4 },
        { name: 'now' },
      ],
      stacks: [
        { frameId: 0 },
        { frameId: 1, parentId: 0 },
        { frameId: 2 },
        { frameId: 3, parentId: 1 },
      ],
      samples: [
        { timestamp: CLOCK_ORIGIN + 10, stackId: 1 },
        { timestamp: CLOCK_ORIGIN + 26.04 },
        { timestamp: CLOCK_ORIGIN + 42, stackId: 3 },
      ],
    };
    const capture = startRecordingPerformance(options());

    const result = await capture.stop();

    expect(profiling.inits).toEqual([
      {
        sampleInterval: RECORDING_PERFORMANCE_CAPTURE.sampleIntervalMs,
        maxBufferSize: RECORDING_PERFORMANCE_CAPTURE.maxSamples,
      },
    ]);
    expect(result.profiler).toBe('recorded');
    expect(result.profile).toEqual({
      sampleInterval: 16,
      resources: ['/assets/index-abc.js'],
      callFrames: [
        ['scroll', 0, 1, 100],
        ['layout', 0, 1, 900],
        ['now', -1, 0, 0],
      ],
      stacks: [
        [0, -1],
        [1, 0],
        [2, 1],
      ],
      samples: [1, -1, 2],
      timeDeltas: [10, 16, 16],
      omittedSamples: 0,
    });
  });

  it('drops the oldest samples to fit the byte budget and counts them', async () => {
    profiling.trace = {
      resources: [`${ORIGIN}/assets/index.js`],
      frames: Array.from({ length: 200 }, (_, index) => ({
        name: `function${index}`,
        resourceId: 0,
        line: 1,
        column: index,
      })),
      stacks: Array.from({ length: 200 }, (_, index) => ({ frameId: index })),
      samples: Array.from({ length: 200 }, (_, index) => ({
        timestamp: CLOCK_ORIGIN + index * 10,
        stackId: index,
      })),
    };
    const maxBytes = 3000;
    const capture = startRecordingPerformance(options({ maxBytes }));

    const result = await capture.stop();

    expect(result.profiler).toBe('recorded');
    const profile = result.profile as RecordingProfile;
    expect(profile.omittedSamples).toBeGreaterThan(0);
    expect(profile.samples.length + profile.omittedSamples).toBe(200);
    expect(profile.callFrames.at(-1)?.[0]).toBe('function199');
    expect(profile.callFrames).toHaveLength(profile.samples.length);
    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(
      maxBytes,
    );
  });

  it('sends no profile, and says so, when not even an empty one fits', async () => {
    profiling.trace.samples = [{ timestamp: CLOCK_ORIGIN }];
    const capture = startRecordingPerformance(options({ maxBytes: 10 }));

    const result = await capture.stop();

    expect(result.profiler).toBe('too-large');
    expect(result.profile).toBeNull();
  });

  it.each([
    ['blocked', 'the page does not allow profiling'],
    ['missing', 'the browser has no profiler'],
  ] as const)('records frames without a profile when %s: %s', async (mode) => {
    profiling.mode = mode;
    if (mode === 'missing') vi.stubGlobal('Profiler', undefined);
    const capture = startRecordingPerformance(options());
    paintEvery([16, 16]);

    const result = await capture.stop();

    expect(result.profiler).toBe(mode === 'blocked' ? 'blocked' : 'unsupported');
    expect(result.profile).toBeNull();
    expect(result.animationFrames.runs).toEqual([{ at: 16, intervals: [16] }]);
  });

  it('gives up on its profiler before the recorder stops waiting for the frame timing', () => {
    expect(RECORDING_PERFORMANCE_CAPTURE.profilerStopTimeoutMs).toBeLessThan(
      SCREEN_RECORDING_CAPTURE.finalizeTimeoutMs,
    );
  });

  it('gives up on a profiler that never stops, and still returns the frame timing', async () => {
    profiling.stop = () => new Promise(() => {});
    const capture = startRecordingPerformance(options());
    paintEvery([16, 16]);

    const stopping = capture.stop();
    await vi.advanceTimersByTimeAsync(RECORDING_PERFORMANCE_CAPTURE.profilerStopTimeoutMs);
    const result = await stopping;

    expect(result.profiler).toBe('failed');
    expect(result.profile).toBeNull();
    expect(result.animationFrames.runs).toEqual([{ at: 16, intervals: [16] }]);
  });

  it('records frames only in a browser without long animation frame timing', async () => {
    FakePerformanceObserver.supportedEntryTypes = [];
    const capture = startRecordingPerformance(options());
    paintEvery([16, 16]);

    const result = await capture.stop();

    expect(FakePerformanceObserver.instances).toHaveLength(0);
    expect(result.longAnimationFrames).toEqual({ measured: false, entries: [], omitted: 0 });
    expect(result.animationFrames.runs).toEqual([{ at: 16, intervals: [16] }]);
  });
});

function performanceWith(
  intervals: readonly number[],
  overrides: Partial<RecordingPerformance> = {},
): RecordingPerformance {
  return {
    format: 'ok-recording-performance/1',
    startedAt: STARTED_AT,
    animationFrames: { runs: [{ at: 0, intervals }], omitted: 0 },
    longAnimationFrames: { measured: true, entries: [], omitted: 0 },
    profiler: 'unsupported',
    profile: null,
    ...overrides,
  };
}

describe('summarizeRecordingPerformance', () => {
  it('estimates the refresh interval and counts late frames and the frames they missed', () => {
    const intervals = [...Array.from({ length: 18 }, () => 16.7), 33.4, 183.2];

    expect(summarizeRecordingPerformance(performanceWith(intervals))).toEqual({
      frames: 21,
      refreshMs: 16.7,
      late: 2,
      missed: 11,
      worstMs: 183.2,
      framesNotTimed: 0,
      longAnimationFrames: 0,
      profileSamples: null,
    });
  });

  it('takes the refresh interval from the fastest frames, so a mostly stuttering recording reads as late', () => {
    const intervals = [
      ...Array.from({ length: 8 }, () => 16.7),
      ...Array.from({ length: 12 }, () => 50),
    ];

    expect(summarizeRecordingPerformance(performanceWith(intervals))).toMatchObject({
      refreshMs: 16.7,
      late: 12,
    });
  });

  it('never takes a frame interval faster than a 240 Hz display, as an unpaced headless page paints', () => {
    const intervals = [...Array.from({ length: 30 }, () => 2.1), 30.4];

    expect(summarizeRecordingPerformance(performanceWith(intervals))).toMatchObject({
      refreshMs: 4.2,
      late: 1,
      worstMs: 30.4,
    });
  });

  it('reports no timing when no frame was painted', () => {
    const summary = summarizeRecordingPerformance({
      ...performanceWith([]),
      animationFrames: { runs: [], omitted: 0 },
      longAnimationFrames: { measured: true, entries: [], omitted: 3 },
    });

    expect(summary).toEqual({
      frames: 0,
      refreshMs: null,
      late: 0,
      missed: 0,
      worstMs: null,
      framesNotTimed: 0,
      longAnimationFrames: 3,
      profileSamples: null,
    });
  });

  it('tells a browser that cannot time long frames apart from one that saw none', () => {
    const summary = summarizeRecordingPerformance({
      ...performanceWith([16.7]),
      animationFrames: { runs: [{ at: 0, intervals: [16.7] }], omitted: 40 },
      longAnimationFrames: { measured: false, entries: [], omitted: 0 },
    });

    expect(summary).toMatchObject({ framesNotTimed: 40, longAnimationFrames: null });
  });
});

describe('recordingProfileToCpuProfile', () => {
  const profile: RecordingProfile = {
    sampleInterval: 10,
    resources: ['/assets/index.js'],
    callFrames: [
      ['scroll', 0, 12, 5],
      ['', -1, 0, 0],
    ],
    stacks: [
      [0, -1],
      [1, 0],
    ],
    samples: [1, -1, 0, 1],
    timeDeltas: [10.5, 10, 9.9, 10],
    omittedSamples: 0,
  };

  it('builds no profile whose JSON would be larger than the bytes it is given', () => {
    const written = new TextEncoder().encode(
      JSON.stringify(recordingProfileToCpuProfile(profile, 1_000, Number.POSITIVE_INFINITY)),
    ).byteLength;

    expect(recordingProfileToCpuProfile(profile, 1_000, written)).not.toBeNull();
    expect(recordingProfileToCpuProfile(profile, 1_000, written - 1)).toBeNull();
  });

  it('builds the call tree Chrome DevTools loads, timed in microseconds from the recording start', () => {
    expect(recordingProfileToCpuProfile(profile, 1_000, Number.POSITIVE_INFINITY)).toEqual({
      nodes: [
        {
          id: 1,
          callFrame: {
            functionName: '(root)',
            scriptId: '0',
            url: '',
            lineNumber: -1,
            columnNumber: -1,
          },
          hitCount: 0,
          children: [2, 3],
        },
        {
          id: 2,
          callFrame: {
            functionName: '(no JavaScript)',
            scriptId: '0',
            url: '',
            lineNumber: -1,
            columnNumber: -1,
          },
          hitCount: 1,
        },
        {
          id: 3,
          callFrame: {
            functionName: 'scroll',
            scriptId: '1',
            url: '/assets/index.js',
            lineNumber: 11,
            columnNumber: 4,
          },
          hitCount: 1,
          children: [4],
        },
        {
          id: 4,
          callFrame: {
            functionName: '(anonymous)',
            scriptId: '0',
            url: '',
            lineNumber: -1,
            columnNumber: -1,
          },
          hitCount: 2,
        },
      ],
      startTime: 1_000_000,
      endTime: 1_040_400,
      samples: [4, 2, 3, 4],
      timeDeltas: [10_500, 10_000, 9_900, 10_000],
    });
  });
});
