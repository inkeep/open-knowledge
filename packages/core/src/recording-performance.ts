export const RECORDING_PERFORMANCE_FORMAT = 'ok-recording-performance/1';

export const RECORDING_PERFORMANCE_CAPTURE = {
  sampleIntervalMs: 10,
  maxSamples: 8000,
  maxAnimationFrames: 9000,
  maxLongAnimationFrames: 64,
  maxScriptsPerFrame: 5,
  profilerStopTimeoutMs: 1000,
} as const;

export type RecordingProfilerOutcome =
  | 'recorded'
  | 'unsupported'
  | 'blocked'
  | 'failed'
  | 'too-large';

export interface RecordingFrameRun {
  readonly at: number;
  readonly intervals: readonly number[];
}

export interface RecordingLongAnimationFrameScript {
  readonly at: number;
  readonly duration: number;
  readonly invokerType: string;
  readonly invoker?: string;
  readonly source?: string;
  readonly function?: string;
  readonly position?: number;
  readonly forcedStyleAndLayout: number;
  readonly pause: number;
}

export interface RecordingLongAnimationFrame {
  readonly at: number;
  readonly duration: number;
  readonly blocking: number;
  readonly renderStart?: number;
  readonly styleAndLayoutStart?: number;
  readonly firstInput?: number;
  readonly scripts: readonly RecordingLongAnimationFrameScript[];
}

export type RecordingCallFrame = readonly [
  name: string,
  resource: number,
  line: number,
  column: number,
];

export type RecordingStack = readonly [callFrame: number, parent: number];

export interface RecordingProfile {
  readonly sampleInterval: number;
  readonly resources: readonly string[];
  readonly callFrames: readonly RecordingCallFrame[];
  readonly stacks: readonly RecordingStack[];
  readonly samples: readonly number[];
  readonly timeDeltas: readonly number[];
  readonly omittedSamples: number;
}

export interface RecordingPerformanceTiming {
  readonly format: typeof RECORDING_PERFORMANCE_FORMAT;
  readonly startedAt: number;
  readonly animationFrames: {
    readonly runs: readonly RecordingFrameRun[];
    readonly omitted: number;
  };
  readonly longAnimationFrames: {
    readonly measured: boolean;
    readonly entries: readonly RecordingLongAnimationFrame[];
    readonly omitted: number;
  };
}

export type RecordingPerformance = RecordingPerformanceTiming &
  (
    | { readonly profiler: 'recorded'; readonly profile: RecordingProfile }
    | {
        readonly profiler: Exclude<RecordingProfilerOutcome, 'recorded'>;
        readonly profile: null;
      }
  );

export interface RecordingPerformanceHandle {
  stop(): Promise<RecordingPerformance>;
}

export interface RecordingPerformanceOptions {
  readonly startedAt: number;
  readonly origin: string;
  readonly maxBytes: number;
  readonly sampleIntervalMs: number;
  readonly maxSamples: number;
  readonly maxAnimationFrames: number;
  readonly maxLongAnimationFrames: number;
  readonly maxScriptsPerFrame: number;
  readonly profilerStopTimeoutMs: number;
}

interface ProfilerTraceInput {
  readonly resources: readonly string[];
  readonly frames: readonly {
    readonly name: string;
    readonly resourceId?: number;
    readonly line?: number;
    readonly column?: number;
  }[];
  readonly stacks: readonly { readonly frameId: number; readonly parentId?: number }[];
  readonly samples: readonly { readonly timestamp: number; readonly stackId?: number }[];
}

interface ProfilerSession {
  readonly sampleInterval?: number;
  stop(): Promise<ProfilerTraceInput>;
}

type ProfilerConstructor = new (init: {
  sampleInterval: number;
  maxBufferSize: number;
}) => ProfilerSession;

interface LongAnimationFrameScriptTiming {
  readonly startTime: number;
  readonly duration: number;
  readonly invokerType?: string;
  readonly invoker?: string;
  readonly sourceURL?: string;
  readonly sourceFunctionName?: string;
  readonly sourceCharPosition?: number;
  readonly forcedStyleAndLayoutDuration?: number;
  readonly pauseDuration?: number;
}

interface LongAnimationFrameTiming {
  readonly startTime: number;
  readonly duration: number;
  readonly blockingDuration?: number;
  readonly renderStart?: number;
  readonly styleAndLayoutStart?: number;
  readonly firstUIEventTimestamp?: number;
  readonly scripts?: readonly LongAnimationFrameScriptTiming[];
}

export function startRecordingPerformance(
  options: RecordingPerformanceOptions,
): RecordingPerformanceHandle {
  const clock = { origin: performance.now(), elapsed: Date.now() - options.startedAt };
  const runs: { at: number; intervals: number[] }[] = [];
  const longFrames: RecordingLongAnimationFrame[] = [];
  let intervalCount = 0;
  let omittedFrames = 0;
  let seenLongFrames = 0;
  let lastFrame: number | null = null;
  let frameRequest: number | null = null;
  let stopped = false;
  let observer: PerformanceObserver | null = null;
  let profiler: ProfilerSession | null = null;
  let profilerOutcome: Exclude<RecordingProfilerOutcome, 'recorded' | 'too-large'> = 'unsupported';
  let sampleInterval = options.sampleIntervalMs;
  let result: Promise<RecordingPerformance> | null = null;

  const capture = {
    tenths(value: number): number {
      return Math.round(value * 10) / 10;
    },
    offset(time: number): number {
      return Math.max(0, capture.tenths(time - clock.origin + clock.elapsed));
    },
    frame() {
      frameRequest = null;
      if (stopped) return;
      const time = performance.now();
      if (lastFrame === null) {
        if (intervalCount < options.maxAnimationFrames)
          runs.push({ at: capture.offset(time), intervals: [] });
      } else if (intervalCount < options.maxAnimationFrames) {
        runs[runs.length - 1]?.intervals.push(capture.tenths(time - lastFrame));
        intervalCount += 1;
      } else omittedFrames += 1;
      lastFrame = time;
      frameRequest = requestAnimationFrame(() => capture.frame());
    },
    visibility() {
      if (document.visibilityState === 'hidden') lastFrame = null;
    },
    name(value: string): string {
      return value.replace(/\p{Cc}/gu, '\uFFFD').slice(0, 200);
    },
    url(value: unknown): string | undefined {
      if (typeof value !== 'string' || value === '') return undefined;
      try {
        const url = new URL(value, options.origin);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return url.protocol;
        const kept = url.origin === options.origin ? url.pathname : `${url.origin}${url.pathname}`;
        return kept.slice(0, 300);
      } catch {
        return undefined;
      }
    },
    invoker(script: LongAnimationFrameScriptTiming): string | undefined {
      const value = script.invoker;
      if (typeof value !== 'string' || value === '') return undefined;
      if ((script.invokerType ?? '').endsWith('-script')) return capture.url(value);
      const named =
        script.invokerType === 'event-listener' || /[#[\]"'=/]/.test(value)
          ? value.slice(value.lastIndexOf('.') + 1)
          : value;
      return /^[\w.:$ -]{1,80}$/.test(named) ? named : undefined;
    },
    script(script: LongAnimationFrameScriptTiming): RecordingLongAnimationFrameScript {
      const invoker = capture.invoker(script);
      const source = capture.url(script.sourceURL);
      const name = script.sourceFunctionName;
      const position = script.sourceCharPosition;
      return {
        at: capture.offset(script.startTime),
        duration: capture.tenths(script.duration),
        invokerType: /^[a-z-]{1,40}$/.test(script.invokerType ?? '')
          ? (script.invokerType ?? '')
          : 'other',
        ...(invoker === undefined ? {} : { invoker }),
        ...(source === undefined ? {} : { source }),
        ...(typeof name === 'string' && name !== '' ? { function: capture.name(name) } : {}),
        ...(typeof position === 'number' && position >= 0 ? { position } : {}),
        forcedStyleAndLayout: capture.tenths(script.forcedStyleAndLayoutDuration ?? 0),
        pause: capture.tenths(script.pauseDuration ?? 0),
      };
    },
    longFrame(entry: LongAnimationFrameTiming) {
      seenLongFrames += 1;
      const scripts = [...(entry.scripts ?? [])]
        .sort((a, b) => b.duration - a.duration)
        .slice(0, options.maxScriptsPerFrame)
        .sort((a, b) => a.startTime - b.startTime);
      longFrames.push({
        at: capture.offset(entry.startTime),
        duration: capture.tenths(entry.duration),
        blocking: capture.tenths(entry.blockingDuration ?? 0),
        ...(entry.renderStart ? { renderStart: capture.offset(entry.renderStart) } : {}),
        ...(entry.styleAndLayoutStart
          ? { styleAndLayoutStart: capture.offset(entry.styleAndLayoutStart) }
          : {}),
        ...(entry.firstUIEventTimestamp
          ? { firstInput: capture.offset(entry.firstUIEventTimestamp) }
          : {}),
        scripts: scripts.map((script) => capture.script(script)),
      });
      if (longFrames.length > options.maxLongAnimationFrames * 2) capture.keepLongest();
    },
    keepLongest() {
      const kept = [...longFrames]
        .sort((a, b) => b.duration - a.duration)
        .slice(0, options.maxLongAnimationFrames)
        .sort((a, b) => a.at - b.at);
      longFrames.length = 0;
      longFrames.push(...kept);
    },
    bytes(value: unknown): number {
      return new TextEncoder().encode(JSON.stringify(value)).byteLength;
    },
    shrink(trace: ProfilerTraceInput, keep: number): RecordingProfile {
      const kept = keep > 0 ? trace.samples.slice(-keep) : [];
      const index = {
        resources: new Map<number, number>(),
        callFrames: new Map<number, number>(),
        stacks: new Map<number, number>(),
      };
      const resources: string[] = [];
      const callFrames: RecordingCallFrame[] = [];
      const stacks: RecordingStack[] = [];
      const add = {
        resource(id: number | undefined): number {
          if (id === undefined) return -1;
          const known = index.resources.get(id);
          if (known !== undefined) return known;
          resources.push(capture.url(trace.resources[id]) ?? '');
          index.resources.set(id, resources.length - 1);
          return resources.length - 1;
        },
        callFrame(id: number): number {
          const known = index.callFrames.get(id);
          if (known !== undefined) return known;
          const frame = trace.frames[id];
          callFrames.push([
            capture.name(frame?.name ?? ''),
            add.resource(frame?.resourceId),
            frame?.line ?? 0,
            frame?.column ?? 0,
          ]);
          index.callFrames.set(id, callFrames.length - 1);
          return callFrames.length - 1;
        },
        stack(id: number | undefined): number {
          if (id === undefined) return -1;
          const known = index.stacks.get(id);
          if (known !== undefined) return known;
          const entry = trace.stacks[id];
          if (entry === undefined) return -1;
          const parent = add.stack(entry.parentId);
          stacks.push([add.callFrame(entry.frameId), parent]);
          index.stacks.set(id, stacks.length - 1);
          return stacks.length - 1;
        },
      };
      const samples: number[] = [];
      const timeDeltas: number[] = [];
      let previous = 0;
      for (const sample of kept) {
        const at = capture.offset(sample.timestamp);
        samples.push(add.stack(sample.stackId));
        timeDeltas.push(capture.tenths(Math.max(0, at - previous)));
        previous = Math.max(previous, at);
      }
      return {
        sampleInterval,
        resources,
        callFrames,
        stacks,
        samples,
        timeDeltas,
        omittedSamples: trace.samples.length - kept.length,
      };
    },
    fit(trace: ProfilerTraceInput, room: number): RecordingProfile | null {
      let keep = trace.samples.length;
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const profile = capture.shrink(trace, keep);
        const bytes = capture.bytes(profile);
        if (bytes <= room) return profile;
        if (keep === 0) return null;
        keep = Math.max(0, Math.floor(keep * Math.min(0.9, Math.max(0, room) / bytes)));
      }
      return null;
    },
    async trace(): Promise<ProfilerTraceInput | null> {
      const session = profiler;
      if (session === null) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          session.stop(),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), options.profilerStopTimeoutMs);
          }),
        ]);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
    timing(): RecordingPerformanceTiming {
      return {
        format: 'ok-recording-performance/1',
        startedAt: options.startedAt,
        animationFrames: { runs, omitted: omittedFrames },
        longAnimationFrames: {
          measured: observer !== null,
          entries: longFrames,
          omitted: seenLongFrames - longFrames.length,
        },
      };
    },
    fitTiming(outcome: Exclude<RecordingProfilerOutcome, 'recorded'>): RecordingPerformanceTiming {
      for (;;) {
        const timing = capture.timing();
        if (capture.bytes({ ...timing, profiler: outcome, profile: null }) <= options.maxBytes)
          return timing;
        const shortest = longFrames.reduce(
          (low, entry, at) => (entry.duration < (longFrames[low]?.duration ?? 0) ? at : low),
          0,
        );
        const run = runs.find((entry) => entry.intervals.length > 0);
        if (longFrames.length > 0) longFrames.splice(shortest, 1);
        else if (run === undefined) return timing;
        else {
          const dropped = run.intervals.splice(0, Math.ceil(run.intervals.length / 4));
          run.at = capture.tenths(dropped.reduce((at, interval) => at + interval, run.at));
          omittedFrames += dropped.length;
        }
      }
    },
    async finish(): Promise<RecordingPerformance> {
      const trace = await capture.trace();
      if (longFrames.length > options.maxLongAnimationFrames) capture.keepLongest();
      if (profiler === null)
        return { ...capture.fitTiming(profilerOutcome), profiler: profilerOutcome, profile: null };
      if (trace === null)
        return { ...capture.fitTiming('failed'), profiler: 'failed', profile: null };
      const timing = capture.fitTiming('too-large');
      const room =
        options.maxBytes - capture.bytes({ ...timing, profiler: 'recorded', profile: null });
      const profile = capture.fit(trace, room);
      return profile === null
        ? { ...timing, profiler: 'too-large', profile: null }
        : { ...timing, profiler: 'recorded', profile };
    },
  };

  const Profiler: unknown = Reflect.get(globalThis, 'Profiler');
  if (typeof Profiler === 'function') {
    try {
      const session = new (Profiler as ProfilerConstructor)({
        sampleInterval: options.sampleIntervalMs,
        maxBufferSize: options.maxSamples,
      });
      profiler = session;
      if (typeof session.sampleInterval === 'number') sampleInterval = session.sampleInterval;
    } catch (error) {
      profilerOutcome =
        (error as { name?: unknown } | null)?.name === 'NotAllowedError' ? 'blocked' : 'failed';
    }
  }
  if (PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
    observer = new PerformanceObserver((list) => {
      if (stopped) return;
      for (const entry of list.getEntries()) capture.longFrame(entry);
    });
    observer.observe({ type: 'long-animation-frame' });
  }
  document.addEventListener('visibilitychange', capture.visibility);
  frameRequest = requestAnimationFrame(() => capture.frame());

  return {
    stop() {
      if (result !== null) return result;
      stopped = true;
      if (frameRequest !== null) cancelAnimationFrame(frameRequest);
      frameRequest = null;
      const pending = observer?.takeRecords() ?? [];
      observer?.disconnect();
      for (const entry of pending) capture.longFrame(entry);
      document.removeEventListener('visibilitychange', capture.visibility);
      result = capture.finish();
      return result;
    },
  };
}

export interface RecordingPerformanceSummary {
  readonly frames: number;
  readonly refreshMs: number | null;
  readonly late: number;
  readonly missed: number;
  readonly worstMs: number | null;
  readonly framesNotTimed: number;
  readonly longAnimationFrames: number | null;
  readonly profileSamples: number | null;
}

const FASTEST_DISPLAY_FRAME_MS = 4.2;

export function summarizeRecordingPerformance(
  performance: RecordingPerformance,
): RecordingPerformanceSummary {
  const intervals = performance.animationFrames.runs.flatMap((run) => run.intervals);
  const sorted = [...intervals].sort((a, b) => a - b);
  const typical = sorted[Math.floor((sorted.length - 1) / 10)];
  const refreshMs = typical === undefined ? null : Math.max(FASTEST_DISPLAY_FRAME_MS, typical);
  const lateIntervals =
    refreshMs === null ? [] : intervals.filter((interval) => interval > refreshMs * 1.5);
  const { longAnimationFrames } = performance;
  return {
    frames: performance.animationFrames.runs.length + intervals.length,
    refreshMs,
    late: lateIntervals.length,
    missed:
      refreshMs === null
        ? 0
        : lateIntervals.reduce(
            (total, interval) => total + Math.max(1, Math.round(interval / refreshMs) - 1),
            0,
          ),
    worstMs: sorted.at(-1) ?? null,
    framesNotTimed: performance.animationFrames.omitted,
    longAnimationFrames: longAnimationFrames.measured
      ? longAnimationFrames.entries.length + longAnimationFrames.omitted
      : null,
    profileSamples: performance.profile?.samples.length ?? null,
  };
}

export interface CpuProfileNode {
  readonly id: number;
  readonly callFrame: {
    readonly functionName: string;
    readonly scriptId: string;
    readonly url: string;
    readonly lineNumber: number;
    readonly columnNumber: number;
  };
  readonly hitCount: number;
  readonly children?: readonly number[];
}

export interface CpuProfile {
  readonly nodes: readonly CpuProfileNode[];
  readonly startTime: number;
  readonly endTime: number;
  readonly samples: readonly number[];
  readonly timeDeltas: readonly number[];
}

const CPU_PROFILE_ROOT_ID = 1;
const CPU_PROFILE_NO_SCRIPT_ID = 2;
const CPU_PROFILE_FIRST_STACK_ID = 3;

export function recordingProfileToCpuProfile(
  profile: RecordingProfile,
  startedAt: number,
  maxBytes: number,
): CpuProfile | null {
  const nodeId = (stack: number) =>
    stack < 0 ? CPU_PROFILE_NO_SCRIPT_ID : stack + CPU_PROFILE_FIRST_STACK_ID;
  const hits = new Map<number, number>();
  for (const stack of profile.samples) hits.set(nodeId(stack), (hits.get(nodeId(stack)) ?? 0) + 1);
  const children = new Map<number, number[]>([[CPU_PROFILE_ROOT_ID, [CPU_PROFILE_NO_SCRIPT_ID]]]);
  profile.stacks.forEach(([, parent], index) => {
    const parentId = parent < 0 ? CPU_PROFILE_ROOT_ID : nodeId(parent);
    const siblings = children.get(parentId);
    if (siblings === undefined) children.set(parentId, [nodeId(index)]);
    else siblings.push(nodeId(index));
  });
  const callFrame = (
    functionName: string,
    resource: number,
    line: number,
    column: number,
  ): CpuProfileNode['callFrame'] => ({
    functionName,
    scriptId: String(resource + 1),
    url: profile.resources[resource] ?? '',
    lineNumber: line - 1,
    columnNumber: column - 1,
  });
  const callFrames = profile.callFrames.map(([name, resource, line, column]) =>
    callFrame(name === '' ? '(anonymous)' : name, resource, line, column),
  );
  const unknownFrame = callFrame('(anonymous)', -1, 0, 0);
  const timeDeltas = profile.timeDeltas.map((delta) => Math.round(delta * 1000));
  const startTime = startedAt * 1000;
  const timing = {
    startTime,
    endTime: timeDeltas.reduce((total, delta) => total + delta, startTime),
    samples: profile.samples.map(nodeId),
    timeDeltas,
  };
  const encoder = new TextEncoder();
  const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  const nodes: CpuProfileNode[] = [];
  let bytes = jsonBytes({ nodes, ...timing });
  const add = (id: number, frame: CpuProfileNode['callFrame']): boolean => {
    const kids = children.get(id);
    const node = {
      id,
      callFrame: frame,
      hitCount: hits.get(id) ?? 0,
      ...(kids === undefined ? {} : { children: kids }),
    };
    bytes += jsonBytes(node) + (nodes.length > 0 ? 1 : 0);
    nodes.push(node);
    return bytes <= maxBytes;
  };
  if (!add(CPU_PROFILE_ROOT_ID, callFrame('(root)', -1, 0, 0))) return null;
  if (!add(CPU_PROFILE_NO_SCRIPT_ID, callFrame('(no JavaScript)', -1, 0, 0))) return null;
  for (const [index, [frame]] of profile.stacks.entries())
    if (!add(nodeId(index), callFrames[frame] ?? unknownFrame)) return null;
  return { nodes, ...timing };
}
